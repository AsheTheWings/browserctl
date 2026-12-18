import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { renderEnvFile, schema } from '../../src/config/schema.ts';
import { CONTAINER_CAPABILITIES } from '../../scripts/container.ts';

const ROOT = new URL('../../', import.meta.url).pathname;
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

describe('input schema', () => {
  it('matches the tracked .env', () => {
    assert.equal(read('.env'), renderEnvFile(), 'regenerate with: node scripts/env.ts > .env');
  });

  it('declares each input once with a known class, process, and profile', () => {
    const names = schema.inputs.map((input) => input.name);
    assert.equal(new Set(names).size, names.length);
    for (const input of schema.inputs) {
      assert.ok(['configuration', 'protected'].includes(input.class), input.name);
      assert.ok(input.processes.length > 0 && input.processes.every((process) => ['server', 'admin'].includes(process)), input.name);
      for (const profile of Object.keys(input.defaults)) assert.ok(schema.profiles.includes(profile as never), input.name);
      assert.ok(input.description.length > 0, input.name);
    }
  });

  it('gives the model inputs no production default', () => {
    for (const name of ['BROWSERCTL_MODEL_BASE_URL', 'BROWSERCTL_MODEL_NAME', 'BROWSERCTL_MODEL_KEY_FILE']) {
      assert.equal(schema.inputs.find((input) => input.name === name)?.defaults.production, undefined, name);
    }
    assert.equal(schema.inputs.find((input) => input.name === 'BROWSERCTL_MODEL_KEY_FILE')?.class, 'protected');
  });

  it('reads process inputs only through the schema loader', () => {
    const offenders: string[] = [];
    const walk = (directory: string) => {
      for (const entry of readdirSync(join(ROOT, directory), { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (path.endsWith('.ts') && /process\.env\b/.test(read(path))) offenders.push(path);
      }
    };
    walk('src');
    assert.deepEqual(offenders, [], 'only bin/ passes process.env to the entry points');
  });
});

describe('test classes', () => {
  const UNIT_FORBIDDEN = /from 'node:(fs|fs\/promises|net|http|https|child_process|dgram|worker_threads)'/;

  it('keeps every test file in a class directory and unit tests pure', () => {
    const classes = ['unit', 'component', 'conformance', 'integration', 'qualification', 'support'];
    for (const entry of readdirSync(join(ROOT, 'test'), { withFileTypes: true })) {
      assert.ok(entry.isDirectory() && classes.includes(entry.name), `test/${entry.name} is not a test class`);
    }
    for (const name of readdirSync(join(ROOT, 'test', 'unit'))) {
      const text = read(join('test', 'unit', name));
      assert.doesNotMatch(text, UNIT_FORBIDDEN, `test/unit/${name} uses the filesystem, network, or processes`);
      assert.doesNotMatch(text, /support\/(server|telemetry)/, `test/unit/${name} uses component support`);
    }
  });
});

describe('image pins', () => {
  it('pins the Chrome Stable Debian package and its digest', () => {
    const containerfile = read('Containerfile');
    const version = /^ARG CHROME_VERSION=(\S+)$/m.exec(containerfile)?.[1];
    const digest = /^ARG CHROME_SHA256=([0-9a-f]{64})$/m.exec(containerfile)?.[1];
    assert.match(version ?? '', /^\d+\.\d+\.\d+\.\d+-\d+$/, 'the Chrome Stable package version is pinned');
    assert.ok(digest, 'the Chrome Stable package digest is pinned');
    assert.ok(containerfile.includes('google-chrome-stable_${CHROME_VERSION}_amd64.deb'));
    assert.ok(containerfile.includes('echo "${CHROME_SHA256}  /tmp/google-chrome.deb" | sha256sum -c -'));
  });

  it('installs the Chrome managed policy disabling password prompts', () => {
    const containerfile = read('Containerfile');
    assert.ok(containerfile.includes('/etc/opt/chrome/policies/managed/browserctl.json'));
    assert.ok(containerfile.includes('"PasswordManagerEnabled":false'));
    assert.ok(containerfile.includes('"PasswordLeakDetectionEnabled":false'));
  });

  it('pins Node.js, its archive digest, and the base image digest', () => {
    const containerfile = read('Containerfile');
    assert.match(containerfile, /^ARG NODE_VERSION=\d+\.\d+\.\d+$/m);
    assert.match(containerfile, /^ARG NODE_SHA256=[0-9a-f]{64}$/m);
    assert.match(containerfile, /^ARG DEBIAN_IMAGE=\S+@sha256:[0-9a-f]{64}$/m);
    assert.equal((containerfile.match(/^FROM \$\{DEBIAN_IMAGE\} AS /gm) ?? []).length, 2, 'both stages build from the pinned base image');
    assert.ok(containerfile.includes('node-v${NODE_VERSION}-linux-x64.tar.xz'));
    assert.ok(containerfile.includes('echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c -'));
  });

  it('pins every workflow action and the ORAS release', () => {
    const external: string[] = [];
    for (const path of ['.github/workflows/image.yml', '.github/actions/qualify/action.yml']) {
      for (const action of read(path).matchAll(/^\s*-\s+uses:\s*(\S+)(?:\s+#.*)?$/gm)) {
        const reference = action[1]!;
        if (reference.startsWith('./')) continue;
        assert.match(reference, /@[0-9a-f]{40}$/, `${path}: ${reference} is not pinned to a commit`);
        external.push(reference);
      }
    }
    assert.ok(external.some((reference) => reference.startsWith('actions/checkout@')), 'the checkout action was found');
    assert.ok(external.some((reference) => reference.startsWith('actions/setup-node@')), 'the setup-node action was found');
    const workflow = read('.github/workflows/image.yml');
    assert.match(workflow, /ORAS_URL: https:\/\/github\.com\/oras-project\/oras\/releases\/download\/v\d+\.\d+\.\d+\/oras_\d+\.\d+\.\d+_linux_amd64\.tar\.gz/);
    assert.match(workflow, /^  ORAS_ARCHIVE_SHA256: [0-9a-f]{64}$/m);
    assert.match(workflow, /^  ORAS_SHA256: [0-9a-f]{64}$/m);
    assert.ok(read('.github/actions/qualify/action.yml').includes('echo "$ORAS_ARCHIVE_SHA256  oras.tar.gz" | sha256sum -c -'));
    assert.ok(read('.github/actions/qualify/action.yml').includes('echo "$ORAS_SHA256  oras" | sha256sum -c -'));
  });

  it('keeps draft pull request runs out of the active pull request concurrency group', () => {
    const workflow = read('.github/workflows/image.yml');
    const concurrency = workflow.slice(workflow.indexOf('concurrency:'), workflow.indexOf('\nenv:'));
    assert.match(concurrency, /group:.*!github\.event\.pull_request\.draft/);
    assert.match(concurrency, /cancel-in-progress:.*!github\.event\.pull_request\.draft/);
  });

  it('gives the reference compose file host networking and exactly the server capabilities', () => {
    const compose = read('compose.yaml');
    assert.match(compose, /^    network_mode: host$/m);
    assert.match(compose, /^    cap_drop:\n      - ALL$/m);
    const block = compose.slice(compose.indexOf('    cap_add:'), compose.indexOf('    security_opt:'));
    const capabilities = [...block.matchAll(/^      - ([A-Z_]+)$/gm)].map((match) => match[1]!);
    assert.deepEqual(new Set(capabilities), new Set(CONTAINER_CAPABILITIES));
    assert.match(compose, /^      - no-new-privileges:true$/m);
  });

  it('gives the reference compose file its inputs and four mounted directories', () => {
    const compose = read('compose.yaml');
    for (const text of [
      'env_file:',
      'BROWSERCTL_ENV_FILE',
      'BROWSERCTL_STATE_DIRECTORY: /var/lib/browserctl/state',
      'BROWSERCTL_WORK_DIRECTORY: /var/lib/browserctl/work',
      'BROWSERCTL_RECORDINGS_DIRECTORY: /var/lib/browserctl/recordings',
      'BROWSERCTL_STATE_PATH',
      'BROWSERCTL_WORK_PATH',
      'BROWSERCTL_RECORDINGS_PATH',
      'BROWSERCTL_PROTECTED_PATH',
      ':/run/browserctl:ro',
    ]) {
      assert.ok(compose.includes(text), `compose.yaml is missing ${text}`);
    }
  });
});

describe('provider neutrality', () => {
  // Providers are configuration: no source names an operating system or a network address beyond loopback and
  // the documentation ranges.
  const ADDRESS = /\b(?!127\.|0\.0\.0\.0\b|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/;
  const SYSTEM = /\bwindows\b/i;

  it('keeps every source and doc free of a specific provider', () => {
    const offenders: string[] = [];
    const check = (path: string) => {
      const text = read(path);
      if (ADDRESS.test(text) || SYSTEM.test(text)) offenders.push(path);
    };
    const walk = (directory: string) => {
      for (const entry of readdirSync(join(ROOT, directory), { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (path === 'src/dashboard/static/assets' || path === 'dashboard/public') continue;
        if (entry.isDirectory()) walk(path);
        else check(path);
      }
    };
    for (const directory of ['src', 'dashboard', 'bin', 'scripts', 'config', 'docs']) walk(directory);
    for (const file of ['README.md', 'Containerfile']) check(file);
    assert.deepEqual(offenders, []);
  });
});
