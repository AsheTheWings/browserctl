import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadAdminConfig, loadServerConfig, parseOAuthRedirectUris } from '../../src/config/config.ts';
import { ConfigError, check, parseLines, parseProviders, resolve, type LayerFile } from '../../src/config/schema.ts';

const HOME = { HOME: '/home/someone' };
const SERVER = { ...HOME, BROWSERCTL_DASHBOARD_PASSWORD_FILE: '/run/dashboard-password' };
const GITHUB = {
  BROWSERCTL_GITHUB_CLIENT_ID: 'synthetic-client',
  BROWSERCTL_GITHUB_OWNER_ID: '42',
  BROWSERCTL_GITHUB_CLIENT_SECRET_FILE: '/run/github-secret',
};
const files = (entries: Record<string, LayerFile>) => (path: string) => entries[path];
const none = () => undefined;

it('requires a private attach origin and refuses lease or profile inputs', () => {
  const attach = { name: 'operator-browser', attachUrl: 'http://127.0.0.1:12345', tokenFile: '/run/operator-browser' };
  assert.deepEqual(parseProviders(JSON.stringify([attach])), [attach]);
  for (const attachUrl of ['https://operator.example:9443', 'http://[::1]:12345']) {
    assert.deepEqual(parseProviders(JSON.stringify([{ ...attach, attachUrl }])), [{ ...attach, attachUrl }]);
  }
  for (const invalid of [
    { attachUrl: 'http://localhost:12345' }, { attachUrl: 'http://192.0.2.10:12345' },
    { attachUrl: 'http://127.0.0.1:12345/v1' }, { attachUrl: 'http://127.0.0.1:12345/?browser=local' },
    { attachUrl: 'http://name:secret@127.0.0.1:12345' }, { leaseUrl: 'http://127.0.0.1:12345' },
    { cdpHost: '127.0.0.1' }, { managedRuntime: true },
  ]) assert.throws(() => parseProviders(JSON.stringify([{ ...attach, ...invalid }])), /entry 0: .*attach/);
});

function problems(work: () => unknown): string[] {
  try {
    work();
  } catch (error) {
    assert.ok(error instanceof ConfigError, String(error));
    return error.problems;
  }
  assert.fail('expected a ConfigError');
}

describe('server configuration defaults', () => {
  it('defaults directories under XDG and the state directory', () => {
    const config = loadServerConfig(SERVER, none);
    assert.equal(config.stateDirectory, '/home/someone/.local/state/browserctl');
    assert.equal(config.workDirectory, '/home/someone/.cache/browserctl');
    assert.equal(config.recordingsDirectory, '/home/someone/.local/state/browserctl/recordings');
  });

  it('follows XDG variables and treats empty ones as unset', () => {
    const config = loadServerConfig({ ...SERVER, XDG_STATE_HOME: '/state', XDG_CACHE_HOME: '' }, none);
    assert.equal(config.stateDirectory, '/state/browserctl');
    assert.equal(config.recordingsDirectory, '/state/browserctl/recordings');
    assert.equal(config.workDirectory, '/home/someone/.cache/browserctl');
  });

  it('refuses a work directory too long for Chrome\'s singleton socket', () => {
    const work = `/${'w'.repeat(42)}`;
    assert.equal(loadServerConfig({ ...SERVER, BROWSERCTL_WORK_DIRECTORY: work }, none).workDirectory, work);
    assert.deepEqual(problems(() => loadServerConfig({ ...SERVER, BROWSERCTL_WORK_DIRECTORY: `${work}w` }, none)), [
      'BROWSERCTL_WORK_DIRECTORY: 44 bytes long; Chrome needs at most 43',
    ]);
  });

  it('defaults to loopback and the settled limits', () => {
    for (const profile of ['development', 'production']) {
      const environment =
        profile === 'production'
          ? { ...HOME, ...GITHUB, BROWSERCTL_PROFILE: profile, BROWSERCTL_PORT: '9000', BROWSERCTL_PUBLIC_BASE_URL: 'https://browserctl.example:9000',
              BROWSERCTL_MODEL_BASE_URL: 'http://127.0.0.1:1/v1', BROWSERCTL_MODEL_NAME: 'm', BROWSERCTL_MODEL_KEY_FILE: '/run/key',
              BROWSERCTL_DEPLOYMENT_ENVIRONMENT: 'production', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' }
          : SERVER;
      const config = loadServerConfig(environment, none);
      assert.equal(config.listenAddress, '127.0.0.1');
      assert.equal(config.sessionLimit, 4);
      assert.equal(config.idleSeconds, 60 * 60);
      assert.equal(config.lifetimeSeconds, 8 * 60 * 60);
      assert.equal(config.taskTimeoutSeconds, 10 * 60);
      assert.equal(config.serviceCheckIntervalSeconds, 12 * 60 * 60);
      assert.equal(config.recordingsCapBytes, 40 * 1024 ** 3);
      assert.deepEqual([config.telemetry.traces, config.telemetry.metrics, config.telemetry.logs], ['otlp', 'otlp', 'otlp']);
    }
  });

  it('requires the model, port, public URL, endpoint, and environment name in production', () => {
    const found = problems(() => loadServerConfig({ ...SERVER, BROWSERCTL_PROFILE: 'production' }, none));
    for (const name of ['BROWSERCTL_MODEL_BASE_URL', 'BROWSERCTL_MODEL_NAME', 'BROWSERCTL_MODEL_KEY_FILE', 'BROWSERCTL_PORT',
      'BROWSERCTL_PUBLIC_BASE_URL', 'OTEL_EXPORTER_OTLP_ENDPOINT', 'BROWSERCTL_DEPLOYMENT_ENVIRONMENT']) {
      assert.ok(found.includes(`${name}: required in the production profile`), name);
    }
  });

  it('uses a password in development and GitHub OAuth in production', () => {
    assert.deepEqual(loadServerConfig(SERVER, none).dashboard, { type: 'password', passwordFile: '/run/dashboard-password' });
    assert.match(problems(() => loadServerConfig(HOME, none))[0]!, /^BROWSERCTL_DASHBOARD_PASSWORD_FILE:/);
    assert.match(problems(() => loadServerConfig({ ...SERVER, ...GITHUB }, none))[0]!, /only apply to production/);

    const production = {
      ...HOME, ...GITHUB, BROWSERCTL_PROFILE: 'production', BROWSERCTL_PORT: '9000',
      BROWSERCTL_PUBLIC_BASE_URL: 'https://browserctl.example:9000',
      BROWSERCTL_MODEL_BASE_URL: 'http://127.0.0.1:1/v1', BROWSERCTL_MODEL_NAME: 'm', BROWSERCTL_MODEL_KEY_FILE: '/run/key',
      BROWSERCTL_DEPLOYMENT_ENVIRONMENT: 'production', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
    };
    const { BROWSERCTL_GITHUB_CLIENT_ID: _client, ...withoutClient } = production;
    assert.match(problems(() => loadServerConfig(withoutClient, none))[0]!, /^BROWSERCTL_GITHUB_CLIENT_ID:/);
    assert.deepEqual(loadServerConfig(production, none).dashboard, {
      type: 'github', clientId: 'synthetic-client', ownerId: 42, clientSecretFile: '/run/github-secret',
    });
    for (const value of ['0', '-1', 'someone', '9007199254740992']) {
      const found = problems(() => loadServerConfig({ ...production, BROWSERCTL_GITHUB_OWNER_ID: value }, none));
      assert.match(found[0]!, /^BROWSERCTL_GITHUB_OWNER_ID:/);
    }
    assert.match(problems(() => loadServerConfig({ ...production, BROWSERCTL_PUBLIC_BASE_URL: 'http://example.test' }, none))[0]!, /requires an HTTPS origin/);
    assert.match(problems(() => loadServerConfig({ ...production, BROWSERCTL_DASHBOARD_PASSWORD_FILE: '/run/unexpected' }, none))[0]!, /only applies to development/);
  });

  it('requires an origin for the GitHub callback and dashboard', () => {
    assert.equal(loadServerConfig({ ...SERVER, BROWSERCTL_PUBLIC_BASE_URL: 'https://example.test/' }, none).publicBaseUrl, 'https://example.test');
    const found = problems(() => loadServerConfig({ ...SERVER, BROWSERCTL_PUBLIC_BASE_URL: 'https://example.test/path' }, none));
    assert.match(found[0]!, /^BROWSERCTL_PUBLIC_BASE_URL: want an origin/);
  });

  it('leaves the model unset in development and refuses a partial model', () => {
    assert.equal(loadServerConfig(SERVER, none).model, undefined);
    const found = problems(() => loadServerConfig({ ...SERVER, BROWSERCTL_MODEL_NAME: 'm' }, none));
    assert.match(found[0]!, /set all three or none/);
  });

  it('requires HOME only when a default refers to it', () => {
    assert.ok(problems(() => loadServerConfig({}, none)).includes('HOME: required in the development profile'));
    const config = loadAdminConfig({ BROWSERCTL_STATE_DIRECTORY: '/s' }, none);
    assert.equal(config.stateDirectory, '/s');
  });

  it('loads optional BROWSERCTL_EXTRA_CA_CERT_FILE as an absolute path', () => {
    assert.equal(loadServerConfig(SERVER, none).extraCaCertFile, undefined);
    assert.equal(loadServerConfig({ ...SERVER, BROWSERCTL_EXTRA_CA_CERT_FILE: '/etc/ca.crt' }, none).extraCaCertFile, '/etc/ca.crt');
    assert.deepEqual(problems(() => loadServerConfig({ ...SERVER, BROWSERCTL_EXTRA_CA_CERT_FILE: 'relative.crt' }, none)), [
      'BROWSERCTL_EXTRA_CA_CERT_FILE: want an absolute path',
    ]);
  });
});

describe('layers', () => {
  it('applies defaults, overlays in order, the protected file, then process inputs', () => {
    const read = files({
      '/o1': { text: 'BROWSERCTL_PORT=9001\nBROWSERCTL_SESSION_LIMIT=2\n', ownerOnly: false },
      '/o2': { text: '# comment\n\nBROWSERCTL_PORT=9002\n', ownerOnly: false },
      '/p': { text: 'BROWSERCTL_MODEL_KEY_FILE=/run/key\n', ownerOnly: true },
    });
    const { values } = resolve('server', { ...SERVER, BROWSERCTL_OVERLAY_FILES: '/o1:/missing:/o2', BROWSERCTL_PROTECTED_FILE: '/p',
      BROWSERCTL_SESSION_LIMIT: '3' }, read);
    assert.equal(values.get('BROWSERCTL_PORT'), '9002');
    assert.equal(values.get('BROWSERCTL_SESSION_LIMIT'), '3');
    assert.equal(values.get('BROWSERCTL_MODEL_KEY_FILE'), '/run/key');
  });

  it('refuses protected inputs in overlays and configuration in the protected file', () => {
    const read = files({
      '/o': { text: 'BROWSERCTL_MODEL_KEY_FILE=/run/key\n', ownerOnly: false },
      '/p': { text: 'BROWSERCTL_PORT=1\n', ownerOnly: true },
    });
    const found = problems(() => resolve('server', { ...SERVER, BROWSERCTL_OVERLAY_FILES: '/o', BROWSERCTL_PROTECTED_FILE: '/p' }, read));
    assert.ok(found.some((problem) => problem.includes('BROWSERCTL_MODEL_KEY_FILE is protected')));
    assert.ok(found.some((problem) => problem.includes('BROWSERCTL_PORT is not protected')));
  });

  it('fails closed on a malformed, unreadable, or unprotected layer and on unknown names', () => {
    const read = (path: string): LayerFile | undefined => {
      if (path === '/bad') return { text: 'not a line\n', ownerOnly: false };
      if (path === '/unknown') return { text: 'BROWSERCTL_NOPE=1\n', ownerOnly: false };
      if (path === '/open') return { text: '', ownerOnly: false };
      if (path === '/twice') return { text: 'BROWSERCTL_PORT=1\nBROWSERCTL_PORT=2\n', ownerOnly: false };
      if (path === '/process') return { text: 'BROWSERCTL_PROFILE=production\n', ownerOnly: false };
      throw new Error('EACCES');
    };
    const found = problems(() =>
      resolve('server', { ...SERVER, BROWSERCTL_OVERLAY_FILES: '/bad:/unknown:/locked:/twice:/process', BROWSERCTL_PROTECTED_FILE: '/open',
        OTEL_EXPORTER_OTLP_HEADERS: 'a=b' }, read),
    );
    assert.deepEqual(found.sort(), [
      '/bad:1: want NAME=value',
      '/locked: unreadable',
      '/open: a protected file must be readable by its owner alone',
      '/process: BROWSERCTL_PROFILE is only a process input',
      '/twice:2: BROWSERCTL_PORT is set twice',
      '/unknown: BROWSERCTL_NOPE is not an input of browserctl',
      'OTEL_EXPORTER_OTLP_HEADERS: not an input of browserctl',
    ]);
  });

  it('reports a shape problem without the value', () => {
    const found = problems(() => resolve('server', { ...SERVER, BROWSERCTL_SESSION_LIMIT: 'secret-ish' }, none));
    assert.deepEqual(found, ['BROWSERCTL_SESSION_LIMIT: want a whole number']);
  });
});

describe('shapes', () => {
  it('checks each shape', () => {
    assert.equal(check({ type: 'integer', min: 1, max: 16 }, '16'), undefined);
    assert.ok(check({ type: 'integer', min: 1, max: 16 }, '17'));
    assert.ok(check({ type: 'integer', min: 1, max: 16 }, '01'));
    assert.equal(check({ type: 'ip' }, '::1'), undefined);
    assert.ok(check({ type: 'ip' }, 'localhost'));
    assert.ok(check({ type: 'port' }, '65536'));
    assert.ok(check({ type: 'path' }, 'relative'));
    assert.ok(check({ type: 'path' }, '/a/../b'));
    assert.equal(check({ type: 'path', empty: true }, ''), undefined);
    assert.ok(check({ type: 'url' }, 'http://user:pw@host/'));
    assert.ok(check({ type: 'url' }, 'ftp://host/'));
    assert.equal(check({ type: 'url' }, 'https://host:1/v1'), undefined);
  });

  it('parses NAME=value lines literally', () => {
    assert.deepEqual([...parseLines("A='x'\nB=a=b\n", 'f')], [['A', "'x'"], ['B', 'a=b']]);
  });
});

describe('external providers', () => {
  const entry = { name: 'example', leaseUrl: 'http://192.0.2.10:8000/', cdpHost: '192.0.2.10', tokenFile: '/run/token' };

  it('accepts a valid list', () => {
    assert.deepEqual(parseProviders(JSON.stringify([entry])), [{ ...entry, leaseUrl: 'http://192.0.2.10:8000' }]);
    const privateProvider = { name: 'example', leaseUrl: 'https://example.test', tokenFile: '/run/token' };
    assert.deepEqual(parseProviders(JSON.stringify([privateProvider])), [privateProvider]);
    const managedRuntime = { ...privateProvider, managedRuntime: true };
    assert.deepEqual(parseProviders(JSON.stringify([managedRuntime])), [managedRuntime]);
    const loopbackManaged = { name: 'pool', leaseUrl: 'http://127.0.0.1:8795', tokenFile: '/run/token', managedRuntime: true };
    assert.deepEqual(parseProviders(JSON.stringify([loopbackManaged])), [loopbackManaged]);
  });

  it('refuses malformed entries', () => {
    const cases: Array<[unknown, RegExp]> = [
      [{}, /JSON list/],
      [[{ ...entry, cdpHost: 'example.test' }], /cdpHost must be an IP address/],
      [[entry, entry], /appears twice/],
      [[{ ...entry, tokenFile: 'token' }], /tokenFile/],
      [[{ ...entry, extra: 1 }], /unknown key/],
      [[{ ...entry, leaseUrl: 'nope' }], /leaseUrl/],
      [[{ ...entry, name: 7 }], /name must be a string/],
      [[{ ...entry, name: 'managed' }], /reserved/],
      [[{ ...entry, managedRuntime: 'yes' }], /managedRuntime must be a boolean/],
      [[{ ...entry, managedRuntime: true }], /managedRuntime cannot be combined with cdpHost/],
      [[{ name: 'remote', leaseUrl: 'http://192.0.2.10:8000', tokenFile: '/run/token', managedRuntime: true }], /managedRuntime requires HTTPS or numeric loopback/],
    ];
    for (const [value, pattern] of cases) assert.throws(() => parseProviders(JSON.stringify(value)), pattern);
  });

  it('validates descriptions for both provider kinds', () => {
    const base = { name: 'example', tokenFile: '/run/example-token' };
    for (const endpoint of [{ leaseUrl: 'https://example.test' }, { attachUrl: 'https://example.test' }]) {
      const entry = { ...base, ...endpoint };
      assert.equal(parseProviders(JSON.stringify([entry]))[0]!.description, undefined);
      assert.equal(parseProviders(JSON.stringify([{ ...entry, description: ' Example browser ' }]))[0]!.description, 'Example browser');
      const limit = '🙂'.repeat(240);
      assert.equal(parseProviders(JSON.stringify([{ ...entry, description: limit }]))[0]!.description, limit);
      for (const description of [null, 1, '', ' ', 'a\nb', 'a\u2028b', limit + '!']) {
        assert.throws(() => parseProviders(JSON.stringify([{ ...entry, description }])), /entry 0: description/);
      }
    }
  });

  it('makes the server refuse to start on a malformed entry', () => {
    const found = problems(() => loadServerConfig({ ...SERVER, BROWSERCTL_PROVIDERS: '[{"name":"x"}]' }, none));
    assert.match(found[0]!, /^BROWSERCTL_PROVIDERS: entry 0/);
  });
});

describe('MCP OAuth redirect URIs', () => {
  it('parses valid HTTPS callback lists and refuses malformed or development entries', () => {
    assert.deepEqual(parseOAuthRedirectUris(''), []);
    assert.deepEqual(
      parseOAuthRedirectUris('https://client.example/callback, https://second.example/r/cb'),
      ['https://client.example/callback', 'https://second.example/r/cb'],
    );
    for (const bad of [
      'http://client.example/callback',
      'https://client.example/',
      'https://client.example/cb?a=1',
      'https://client.example/cb#frag',
      'https://user:pass@client.example/cb',
      'https://client.example/cb,',
      'https://client.example/cb,https://client.example/cb',
    ]) {
      assert.throws(() => parseOAuthRedirectUris(bad));
    }
    const devProblems = problems(() =>
      loadServerConfig({ ...SERVER, BROWSERCTL_MCP_OAUTH_REDIRECT_URIS: 'https://client.example/callback' }, none),
    );
    assert.ok(devProblems.some((p) => p.includes('BROWSERCTL_MCP_OAUTH_REDIRECT_URIS: only applies to production')));
  });
});
