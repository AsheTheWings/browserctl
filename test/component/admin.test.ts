import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { main } from '../../src/cli.ts';
import { socketPath } from '../../src/admin/socket.ts';
import { TokenStore } from '../../src/auth/tokens.ts';
import { BrowserctlServer } from '../../src/server/server.ts';
import { adminEnvironment, runDirectory, testConfig } from '../support/server.ts';
import { assertCataloged, keepTelemetry, memoryTelemetry } from '../support/telemetry.ts';

function capture() {
  const lines = { out: [] as string[], err: [] as string[] };
  return { lines, output: { out: (line: string) => lines.out.push(line), err: (line: string) => lines.err.push(line) } };
}

describe('admin CLI and token store', () => {
  let run: Awaited<ReturnType<typeof runDirectory>>;
  let server: BrowserctlServer;
  let environment: Record<string, string>;

  before(async () => {
    run = await runDirectory();
    server = new BrowserctlServer(testConfig(run.path));
    await server.start();
    environment = adminEnvironment(server.config.stateDirectory);
  });

  after(async () => {
    await server.stop();
    await run.remove();
  });

  it('creates a token shown once and stores only its hash', async () => {
    const { lines, output } = capture();
    assert.equal(await main(['admin', 'tokens', 'create', 'agent-a'], environment, output), 0);
    const token = lines.out[0]!;
    assert.match(token, /^bctl_[A-Za-z0-9_-]{43}$/);
    const stored = await readFile(join(server.config.stateDirectory, 'tokens.json'), 'utf8');
    assert.ok(!stored.includes(token) && !stored.includes(token.slice(5)));
    assert.equal(server.tokens.authenticate(token), 'agent-a');
    assert.equal(server.tokens.authenticate(`${token}x`), undefined);
    assert.equal(server.tokens.authenticate(undefined), undefined);
  });

  it('refuses a duplicate or malformed name', async () => {
    const { lines, output } = capture();
    assert.equal(await main(['admin', 'tokens', 'create', 'agent-a'], environment, output), 1);
    assert.match(lines.err[0]!, /client agent-a exists/);
    assert.equal(await main(['admin', 'tokens', 'create', 'Bad Name'], environment, output), 2);
  });

  it('lists names and creation times without hashes', async () => {
    const { lines, output } = capture();
    assert.equal(await main(['admin', 'tokens', 'list'], environment, output), 0);
    assert.equal(lines.out.length, 1);
    assert.match(lines.out[0]!, /^agent-a\t\d{4}-\d\d-\d\dT/);
  });

  it('revokes a token at once and tells listeners', async () => {
    const { lines, output } = capture();
    assert.equal(await main(['admin', 'tokens', 'create', 'agent-b'], environment, output), 0);
    const token = lines.out[0]!;
    const revoked: string[] = [];
    server.tokens.onRevoked((name) => revoked.push(name));
    assert.equal(await main(['admin', 'tokens', 'revoke', 'agent-b'], environment, output), 0);
    assert.equal(server.tokens.authenticate(token), undefined);
    assert.deepEqual(revoked, ['agent-b']);
    const actions = (await server.audit.read()).map((record) => `${record.client} ${record.action} ${record.subject}`);
    assert.deepEqual(actions, ['admin token.create agent-a', 'admin token.create agent-b', 'admin token.revoke agent-b']);
  });

  it('keeps the state directory and admin socket private to the server user', async () => {
    assert.equal((await stat(server.config.stateDirectory)).mode & 0o777, 0o700);
    assert.equal((await stat(socketPath(server.config.stateDirectory))).mode & 0o777, 0o600);
  });

  it('allows and denies profile note writes without rotating the client token', async () => {
    const { output } = capture();
    assert.equal(await main(['admin', 'tokens', 'notes', 'agent-a', 'invalid'], environment, output), 2);
    assert.equal(await main(['admin', 'tokens', 'notes', 'missing', 'allow'], environment, output), 1);
    assert.equal(await main(['admin', 'tokens', 'notes', 'agent-a', 'allow'], environment, output), 0);
    const persisted = new TokenStore(server.config.stateDirectory);
    await persisted.load();
    assert.equal(persisted.canWriteProfileNotes('agent-a'), true);
    assert.equal(await main(['admin', 'tokens', 'notes', 'agent-a', 'deny'], environment, output), 0);
    await persisted.load();
    assert.equal(persisted.canWriteProfileNotes('agent-a'), false);
  });

  it('allows and denies session management without rotating the client token', async () => {
    const { output } = capture();
    assert.equal(await main(['admin', 'tokens', 'sessions', 'agent-a', 'invalid'], environment, output), 2);
    assert.equal(await main(['admin', 'tokens', 'sessions', 'missing', 'allow'], environment, output), 1);
    assert.equal(await main(['admin', 'tokens', 'sessions', 'agent-a', 'allow'], environment, output), 0);
    const persisted = new TokenStore(server.config.stateDirectory);
    await persisted.load();
    assert.equal(persisted.canManageSessions('agent-a'), true);
    assert.equal(await main(['admin', 'tokens', 'sessions', 'agent-a', 'deny'], environment, output), 0);
    await persisted.load();
    assert.equal(persisted.canManageSessions('agent-a'), false);
  });

  it('allows and denies stateless mode without rotating the client token', async () => {
    const { lines, output } = capture();
    assert.equal(await main(['admin', 'tokens', 'stateless', 'agent-a', 'invalid'], environment, output), 2);
    assert.equal(await main(['admin', 'tokens', 'stateless', 'missing', 'allow'], environment, output), 1);
    assert.equal(await main(['admin', 'tokens', 'stateless', 'agent-a', 'allow'], environment, output), 0);
    assert.equal(lines.out.at(-1), 'agent-a: stateless mode allowed');
    const persisted = new TokenStore(server.config.stateDirectory);
    await persisted.load();
    assert.equal(persisted.isStateless('agent-a'), true);
    assert.equal(await main(['admin', 'tokens', 'stateless', 'agent-a', 'deny'], environment, output), 0);
    assert.equal(lines.out.at(-1), 'agent-a: stateless mode denied');
    await persisted.load();
    assert.equal(persisted.isStateless('agent-a'), false);
  });

  it('allows and denies cdp access without rotating the client token', async () => {
    const { lines, output } = capture();
    assert.equal(await main(['admin', 'tokens', 'cdp', 'agent-a', 'invalid'], environment, output), 2);
    assert.equal(await main(['admin', 'tokens', 'cdp', 'missing', 'allow'], environment, output), 1);
    assert.equal(await main(['admin', 'tokens', 'cdp', 'agent-a', 'allow'], environment, output), 0);
    assert.equal(lines.out.at(-1), 'agent-a: cdp access allowed');
    const persisted = new TokenStore(server.config.stateDirectory);
    await persisted.load();
    assert.equal(persisted.canAccessCdp('agent-a'), true);
    assert.equal(await main(['admin', 'tokens', 'cdp', 'agent-a', 'deny'], environment, output), 0);
    assert.equal(lines.out.at(-1), 'agent-a: cdp access denied');
    await persisted.load();
    assert.equal(persisted.canAccessCdp('agent-a'), false);
  });

  it('allows and denies skip-recording without rotating the client token and records audit events', async () => {
    const { lines, output } = capture();
    assert.equal(await main(['admin', 'tokens', 'skip-recording', 'agent-a', 'invalid'], environment, output), 2);
    assert.equal(await main(['admin', 'tokens', 'skip-recording', 'missing', 'allow'], environment, output), 1);
    assert.equal(await main(['admin', 'tokens', 'skip-recording', 'agent-a', 'allow'], environment, output), 0);
    assert.equal(lines.out.at(-1), 'agent-a: skip recording allowed');
    const persisted = new TokenStore(server.config.stateDirectory);
    await persisted.load();
    assert.equal(persisted.canSkipRecording('agent-a'), true);
    assert.equal(await main(['admin', 'tokens', 'skip-recording', 'agent-a', 'deny'], environment, output), 0);
    assert.equal(lines.out.at(-1), 'agent-a: skip recording denied');
    await persisted.load();
    assert.equal(persisted.canSkipRecording('agent-a'), false);
    const records = (await server.audit.read()).filter((r) => r.action === 'token.skip_recording' && r.subject === 'agent-a');
    assert.deepEqual(records.map((r) => r.detail?.allowed), [true, false]);

    // Real SessionManager.open() refuses record: false on local managed sessions.
    await assert.rejects(
      () => server.sessions.open('agent-a', { kind: 'ephemeral' }, 'agent', undefined, { record: false }),
      /managed sessions cannot skip recording/,
    );

    // End-to-end BrowserctlServer wiring: external session with record: false records audit detail, skips recording,
    // and admin tokens skip-recording deny closes the active unrecorded API session immediately.
    const apiToken = await server.tokens.create('agent-ext');
    await server.tokens.setCdp('agent-ext', true);
    await server.tokens.setSkipRecording('agent-ext', true);
    const { fakeBrowser } = await import('../support/fake-cdp.ts');
    const { ManagedTarget } = await import('../../src/browser/relay.ts');
    const { mkdir } = await import('node:fs/promises');
    const { workspacePaths } = await import('../../src/sessions/workspace.ts');
    const origOpener = server.sessions.externalOpener;
    const origWorkspaceCreator = server.sessions.workspaceCreator;
    const fakedBrowsers: Array<ReturnType<typeof fakeBrowser>> = [];
    server.sessions.workspaceCreator = async (workDir, id) => {
      const paths = workspacePaths(workDir, id);
      await mkdir(paths.root, { recursive: true });
      return paths;
    };
    server.sessions.externalOpener = async () => {
      const fb = fakeBrowser();
      fakedBrowsers.push(fb);
      return {
        browser: { cdp: fb.cdp, pid: undefined, exit: async () => true, stop: async () => fb.close() },
        target: new ManagedTarget(fb.cdp),
      };
    };
    try {
      const auth = { authorization: `Bearer ${apiToken}`, 'content-type': 'application/json' };
      const res = await fetch(`http://127.0.0.1:${server.port}/v1/sessions`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ provider: 'cloud', record: false }),
      });
      assert.equal(res.status, 201);
      const opened = (await res.json()) as { id: string; record: boolean };
      assert.equal(opened.record, false);
      const openAudit = (await server.audit.read()).find((r) => r.action === 'session.open' && r.subject === opened.id);
      assert.equal(openAudit?.detail?.record, false);
      assert.equal(server.sessions.get(opened.id)?.record, false);

      assert.equal(await main(['admin', 'tokens', 'skip-recording', 'agent-ext', 'deny'], environment, output), 0);
      assert.equal(server.sessions.get(opened.id), undefined, 'admin deny closes active unrecorded API session');
    } finally {
      server.sessions.externalOpener = origOpener;
      server.sessions.workspaceCreator = origWorkspaceCreator;
      for (const fb of fakedBrowsers) fb.close();
      await server.tokens.revoke('agent-ext');
    }

    // Malformed skipRecording value in tokens.json fails closed on load.
    const badRun = await runDirectory();
    try {
      const { writeFile } = await import('node:fs/promises');
      await writeFile(
        join(badRun.path, 'tokens.json'),
        JSON.stringify({ version: 1, clients: [{ name: 'agent-bad', sha256: '0'.repeat(64), createdAt: new Date().toISOString(), skipRecording: false }] }),
      );
      const badStore = new TokenStore(badRun.path);
      await assert.rejects(() => badStore.load(), /malformed/);
    } finally {
      await badRun.remove();
    }
  });

  it('lists sessions and refuses invalid or unknown session close via admin CLI', async () => {
    const { lines, output } = capture();
    assert.equal(await main(['admin', 'sessions', 'list'], environment, output), 0);
    assert.deepEqual(lines.out, []);
    assert.equal(await main(['admin', 'sessions', 'close', 'bad-id'], environment, output), 2);
    assert.match(lines.err.at(-1)!, /valid session id/);
    assert.equal(await main(['admin', 'sessions', 'close', 's-123456789012'], environment, output), 1);
    assert.match(lines.err.at(-1)!, /no session s-123456789012/);
  });

  it('creates opt-in --live-view tokens, toggles live-view access, and closes live views on deny/revoke', async () => {
    const { lines, output } = capture();
    assert.equal(await main(['admin', 'tokens', 'create', 'agent-live-bad', '--bogus'], environment, output), 2);
    assert.equal(await main(['admin', 'tokens', 'create', 'agent-live', '--live-view'], environment, output), 0);
    assert.match(lines.out.at(-1)!, /^bctl_/);

    const persisted = new TokenStore(server.config.stateDirectory);
    await persisted.load();
    assert.equal(persisted.canViewLive('agent-live'), true);

    assert.equal(await main(['admin', 'tokens', 'live-view', 'agent-a', 'invalid'], environment, output), 2);
    assert.equal(await main(['admin', 'tokens', 'live-view', 'missing', 'allow'], environment, output), 1);
    assert.equal(await main(['admin', 'tokens', 'live-view', 'agent-a', 'allow'], environment, output), 0);
    assert.equal(lines.out.at(-1), 'agent-a: live view allowed');
    await persisted.load();
    assert.equal(persisted.canViewLive('agent-a'), true);

    const closedLiveViews: Array<{ client: string; reason: string | undefined }> = [];
    const origCloseLiveView = server.api.closeClientLiveView.bind(server.api);
    server.api.closeClientLiveView = (client, reason) => {
      closedLiveViews.push({ client, reason });
      return origCloseLiveView(client, reason);
    };
    try {
      assert.equal(await main(['admin', 'tokens', 'live-view', 'agent-a', 'deny'], environment, output), 0);
      assert.equal(lines.out.at(-1), 'agent-a: live view denied');
      await persisted.load();
      assert.equal(persisted.canViewLive('agent-a'), false);
      assert.deepEqual(closedLiveViews, [{ client: 'agent-a', reason: 'revoked' }]);

      assert.equal(await main(['admin', 'tokens', 'revoke', 'agent-live'], environment, output), 0);
      assert.deepEqual(closedLiveViews, [
        { client: 'agent-a', reason: 'revoked' },
        { client: 'agent-live', reason: 'revoked' },
      ]);
    } finally {
      server.api.closeClientLiveView = origCloseLiveView;
    }

    const records = (await server.audit.read()).filter((r) => r.action === 'token.live_view' && r.subject === 'agent-a');
    assert.deepEqual(records.map((r) => r.detail?.allowed), [true, false]);
  });

  it('toggles takeover access and closes client takeovers on deny/revoke', async () => {
    const { lines, output } = capture();
    assert.equal(await main(['admin', 'tokens', 'create', 'agent-takeover'], environment, output), 0);

    const persisted = new TokenStore(server.config.stateDirectory);
    await persisted.load();
    assert.equal(persisted.canTakeover('agent-takeover'), false);

    assert.equal(await main(['admin', 'tokens', 'takeover', 'agent-takeover', 'invalid'], environment, output), 2);
    assert.equal(await main(['admin', 'tokens', 'takeover', 'missing', 'allow'], environment, output), 1);
    assert.equal(await main(['admin', 'tokens', 'takeover', 'agent-takeover', 'allow'], environment, output), 0);
    assert.equal(lines.out.at(-1), 'agent-takeover: takeover allowed');
    await persisted.load();
    assert.equal(persisted.canTakeover('agent-takeover'), true);

    const closedTakeovers: Array<{ client: string; reason: string | undefined }> = [];
    const origCloseTakeover = server.api.closeClientTakeover.bind(server.api);
    server.api.closeClientTakeover = async (client, reason) => {
      closedTakeovers.push({ client, reason });
      return origCloseTakeover(client, reason);
    };
    try {
      assert.equal(await main(['admin', 'tokens', 'takeover', 'agent-takeover', 'deny'], environment, output), 0);
      assert.equal(lines.out.at(-1), 'agent-takeover: takeover denied');
      await persisted.load();
      assert.equal(persisted.canTakeover('agent-takeover'), false);
      assert.deepEqual(closedTakeovers, [{ client: 'agent-takeover', reason: undefined }]);

      assert.equal(await main(['admin', 'tokens', 'revoke', 'agent-takeover'], environment, output), 0);
      assert.deepEqual(closedTakeovers, [
        { client: 'agent-takeover', reason: undefined },
        { client: 'agent-takeover', reason: undefined },
      ]);
    } finally {
      server.api.closeClientTakeover = origCloseTakeover;
    }

    const records = (await server.audit.read()).filter((r) => r.action === 'token.takeover' && r.subject === 'agent-takeover');
    assert.deepEqual(records.map((r) => r.detail?.allowed), [true, false]);
  });

  it('reports a server that is not running', async () => {
    const { lines, output } = capture();
    assert.equal(await main(['admin', 'tokens', 'list'], adminEnvironment(join(run.path, 'elsewhere')), output), 1);
    assert.match(lines.err[0]!, /the server is not running/);
  });

  it('emits only cataloged signals for admin commands and the probe', async () => {
    const telemetry = memoryTelemetry();
    try {
      const { output } = capture();
      assert.equal(await main(['admin', 'tokens', 'list'], environment, output, { startTelemetry: keepTelemetry }), 0);
      assert.equal(await main(['admin', 'telemetry-probe'], environment, output, { startTelemetry: keepTelemetry }), 0);
      const recorded = await telemetry.collect();
      assert.deepEqual(recorded.spans.map((span) => span.name), ['browserctl.admin.command', 'browserctl.qualification']);
      assert.deepEqual(recorded.metrics.map((metric) => metric.name), ['browserctl.qualification']);
      assert.deepEqual(recorded.logs.map((record) => record.body), ['browserctl.qualification']);
      assertCataloged(recorded);
    } finally {
      await telemetry.restore();
    }
  });
});
