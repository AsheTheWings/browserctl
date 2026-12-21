import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { it } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { isDisplayBrowser, isRecordingBrowser, isWindowBrowser } from '../../src/browser/display.ts';
import { main } from '../../src/cli.ts';
import { COOKIE } from '../../src/dashboard/auth.ts';
import { bridgeRemoteVnc } from '../../src/dashboard/vnc.ts';
import { packRevision, unpackRevision } from '../../src/profiles/archive.ts';
import { Recorder } from '../../src/recordings/recorder.ts';
import { BrowserctlServer } from '../../src/server/server.ts';
import { resolveSessionSource } from '../../src/sessions/source.ts';
import { workspacePaths } from '../../src/sessions/workspace.ts';
import type { Session } from '../../src/sessions/manager.ts';
import { OWNER_ID } from '../support/github.ts';
import { eventually } from '../support/processes.ts';
import { adminEnvironment, runDirectory, testConfig } from '../support/server.ts';
import { assertCataloged, memoryTelemetry } from '../support/telemetry.ts';

function localChromeMajor(): number {
  try {
    const out = execFileSync('chrome', ['--version'], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] });
    const match = /\b(\d+)\.\d+\.\d+\.\d+\b/.exec(out);
    if (match) return Number(match[1]);
  } catch {
    // Chrome is absent in minimal test environments; server leaves chromeMajor undefined so any integer matches.
  }
  return 158;
}

it('manages profiles, noVNC sign-in, live window video, and recordings on a managed-runtime provider', { timeout: 20_000 }, async () => {
  const run = await runDirectory();
  const token = Buffer.alloc(32, 7).toString('base64url');
  const tokenFile = join(run.path, 'runtime-token');
  await writeFile(tokenFile, token, { mode: 0o600 });

  // Prepare a synthetic saved profile archive returned when a sign-in session saves.
  const savedDir = join(run.path, 'saved-profile');
  await mkdir(savedDir, { recursive: true });
  await writeFile(join(savedDir, 'Cookies'), 'signed-in-cookie-data');
  await writeFile(join(savedDir, 'SingletonLock'), 'volatile-should-be-stripped');
  const savedArchive = (await packRevision(savedDir))!;

  const cache = new Map<string, Buffer>();
  const leases = new Map<string, { slot: number; mode: string; source: { type: string; sha256?: string } }>();
  let nextLease = 0;
  const vncReceived: Buffer[] = [];
  const cdpSockets = new WebSocketServer({ noServer: true });
  const vncSockets = new WebSocketServer({ noServer: true });

  cdpSockets.on('connection', (ws) => {
    ws.on('message', (raw, isBinary) => ws.send(raw, { binary: isBinary }));
  });
  vncSockets.on('connection', (ws) => {
    ws.send(Buffer.from('RFB 003.008\n'), { binary: true });
    ws.on('message', (raw) => {
      vncReceived.push(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
      ws.send(Buffer.from([0xaa, 0xbb]), { binary: true });
    });
  });

  const provider = createServer(async (request, response) => {
    const path = request.url ?? '';
    const send = (status: number, body: unknown) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (request.headers.authorization !== `Bearer ${token}`) return send(401, { error: 'unauthorized' });

    if (request.method === 'GET' && path === '/status') {
      return send(200, {
        slots: [],
        capabilities: {
          cdp: 'lease',
          sources: ['ephemeral', 'profile'],
          profiles: [],
          managedRuntime: {
            version: 1,
            platform: `${process.platform}-${process.arch}`,
            chromeMajor: localChromeMajor(),
            views: ['screencast', 'window'],
            signIn: 'vnc',
            recording: 'mp4',
          },
        },
      });
    }

    const revMatch = /^\/revisions\/([0-9a-f]{64})$/.exec(path);
    if (revMatch) {
      const sha = revMatch[1]!;
      if (request.method === 'HEAD') {
        response.writeHead(cache.has(sha) ? 200 : 404).end();
        return;
      }
      if (request.method === 'PUT') {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        cache.set(sha, Buffer.concat(chunks));
        return send(200, { sha256: sha });
      }
    }

    if (request.method === 'POST' && path === '/leases') {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const id = `mlease-${++nextLease}`;
      leases.set(id, { slot: nextLease, mode: body.mode, source: body.source });
      return send(201, { lease: id, slot: nextLease, cdp: 'lease', source: body.source });
    }

    const leaseMatch = /^\/leases\/([^/]+)(\/ensure|\/heartbeat|\/cdp\/json\/version|\/window|\/recording|\/save)?$/.exec(path);
    const id = leaseMatch?.[1];
    const sub = leaseMatch?.[2] ?? '';
    const lease = id ? leases.get(id) : undefined;
    if (!leaseMatch || !lease) return send(404, { error: 'unknown lease' });

    if (request.method === 'POST' && sub === '/ensure') {
      return send(200, lease.mode === 'sign_in' ? { vnc: 'lease' } : { cdp: 'lease' });
    }
    if (request.method === 'POST' && sub === '/heartbeat') return send(200, { slot: lease.slot });
    if (request.method === 'DELETE' && sub === '') {
      leases.delete(id!);
      return send(200, { slot: lease.slot });
    }
    if (request.method === 'GET' && sub === '/cdp/json/version') {
      return send(200, { Browser: 'Chrome/158.0.0.0' });
    }
    if (request.method === 'GET' && sub === '/window') {
      response.writeHead(200, { 'content-type': 'video/mp4' });
      response.write(Buffer.from('fake-window-mp4-chunk'));
      return;
    }
    if (request.method === 'GET' && sub === '/recording') {
      response.writeHead(200, { 'content-type': 'video/mp4' });
      response.write(Buffer.from('fake-recording-mp4-data'));
      response.end();
      return;
    }
    if (request.method === 'POST' && sub === '/save') {
      leases.delete(id!);
      response.writeHead(200, {
        'content-type': 'application/gzip',
        'x-revision-sha256': savedArchive.sha256,
      }).end(savedArchive.archive);
      return;
    }
    send(404, { error: 'not found' });
  });

  provider.on('upgrade', (request, socket, head) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    const cdp = /^\/leases\/([^/]+)\/cdp\/devtools\/browser$/.exec(request.url ?? '');
    if (cdp && leases.has(cdp[1]!)) {
      cdpSockets.handleUpgrade(request, socket, head, (ws) => cdpSockets.emit('connection', ws));
      return;
    }
    const vnc = /^\/leases\/([^/]+)\/vnc$/.exec(request.url ?? '');
    if (vnc && leases.get(vnc[1]!)?.mode === 'sign_in') {
      vncSockets.handleUpgrade(request, socket, head, (ws) => vncSockets.emit('connection', ws));
      return;
    }
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
  });

  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  const providerPort = (provider.address() as AddressInfo).port;

  let server: BrowserctlServer | undefined;
  let vncFront: WebSocketServer | undefined;
  try {
    server = new BrowserctlServer(testConfig(run.path, {
      providers: [{
        name: 'pool',
        leaseUrl: `http://127.0.0.1:${providerPort}`,
        tokenFile,
        managedRuntime: true,
        description: 'Compatible remote Chrome pool.',
      }],
    }));
    await server.start();
    const base = `http://127.0.0.1:${server.port}`;
    await server.providers.poll();

    const cookie = await server.dashboardAuth.issue(OWNER_ID);
    const headers = {
      cookie: `${COOKIE}=${cookie}`,
      origin: server.config.publicBaseUrl,
      'content-type': 'application/json',
    };
    const api = async (path: string, body?: unknown) => {
      const res = await fetch(`${base}/dashboard/api${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: await res.json() as any };
    };

    // 1. State lists managed first and advertises managedRuntime: 'ready' on the external runtime.
    const initial = await api('/state');
    assert.equal(initial.status, 200);
    assert.equal(initial.body.providers[0].name, 'managed');
    assert.equal(initial.body.providers.find((entry: { name: string }) => entry.name === 'pool')?.managedRuntime, 'ready');

    // 2. Create a profile assigned to the managed-runtime provider, and refuse unknown providers.
    const badProvider = await api('/profiles', { name: 'bad', provider: 'unknown' });
    assert.equal(badProvider.status, 400);
    const created = await api('/profiles', { name: 'cloud-work', provider: 'pool' });
    assert.equal(created.status, 201);
    assert.deepEqual(created.body, { name: 'cloud-work', provider: 'pool' });

    // Notes work identically on host-managed profiles assigned to a remote runtime.
    const note = await api('/profiles/cloud-work/notes', { text: 'Team portal login' });
    assert.equal(note.status, 200);
    assert.equal(note.body.note.text, 'Team portal login');

    // 3. Open a sign-in session via Providers.opener, bridge remote VNC, and save archive into ProfileStore.
    const signInSession = {
      id: 's-signin123456',
      client: `github:${OWNER_ID}`,
      purpose: 'sign_in',
      source: { kind: 'profile', profile: 'cloud-work', runtime: 'pool' },
      revision: undefined,
    } as unknown as Session;
    const signInOpened = await server.providers.opener(signInSession);
    assert.equal(signInOpened.target, undefined);
    assert.ok(isDisplayBrowser(signInOpened.browser) && signInOpened.browser.vncRemote);
    const remoteVnc = signInOpened.browser.vncRemote;

    let inputCount = 0;
    vncFront = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(vncFront, 'listening');
    vncFront.on('connection', (ws) => {
      const { url, headers: remoteHeaders } = remoteVnc();
      bridgeRemoteVnc(ws, url, remoteHeaders, () => { inputCount++; });
    });
    const vncWs = new WebSocket(`ws://127.0.0.1:${(vncFront.address() as AddressInfo).port}`);
    const greeting = await new Promise<Buffer>((resolve, reject) => {
      vncWs.once('message', (data) => resolve(Buffer.from(data as Buffer)));
      vncWs.once('error', reject);
    });
    assert.equal(greeting.toString('utf8'), 'RFB 003.008\n');
    const handshakeAndKey = Buffer.concat([Buffer.from('RFB 003.008\n\x01\x01'), Buffer.from([4, 1, 0, 0, 0, 0, 0, 65])]);
    const echo = once(vncWs, 'message');
    vncWs.send(handshakeAndKey);
    const [reply] = await echo;
    assert.deepEqual(Buffer.from(reply as Buffer), Buffer.from([0xaa, 0xbb]));
    assert.equal(inputCount, 1);
    assert.ok(vncReceived.length > 0);
    vncWs.close();

    // Save archive from remote sign-in and unpack into ProfileStore as revision 2.
    const saved = await signInOpened.browser.saveArchive!(5_000);
    const unpacked = join(run.path, 'unpacked');
    await mkdir(unpacked, { mode: 0o700 });
    await unpackRevision(saved.archive, saved.sha256, unpacked);
    const rev = await server.profiles.addRevision('cloud-work', unpacked, `github:${OWNER_ID}`);
    assert.equal(rev.id, '2');
    assert.equal(await readFile(join(server.profiles.revisionPath('cloud-work', '2'), 'Cookies'), 'utf8'), 'signed-in-cookie-data');
    assert.equal(leases.size, 0, 'remote save released the sign-in lease');

    // 4. Open an agent session on the managed-runtime provider: uploads archive once, exposes window + recording streams.
    let resolveClosed!: () => void;
    const agentSession = {
      id: 's-agent1234567',
      client: 'agent-a',
      purpose: 'agent',
      source: { kind: 'profile', profile: 'cloud-work', runtime: 'pool' },
      createdAt: Date.now(),
      state: 'ready',
      revision: undefined,
      browser: undefined,
      closed: new Promise<void>((resolve) => { resolveClosed = resolve; }),
    } as unknown as Session;
    const opened = await server.providers.opener(agentSession);
    agentSession.browser = opened.browser;
    assert.equal(agentSession.revision, '2');
    assert.equal(cache.size, 1, 'revision archive was uploaded to provider cache');
    assert.ok(opened.target);
    assert.equal((await opened.target!.version()).Browser, 'Chrome/158.0.0.0');
    assert.ok(isWindowBrowser(opened.browser));
    assert.ok(isRecordingBrowser(opened.browser));

    // Window stream delivers MP4 bytes and stops cleanly.
    const winCapture = opened.browser.captureWindow();
    const [winChunk] = await once(winCapture.stream, 'data');
    assert.equal(Buffer.from(winChunk as Buffer).toString('utf8'), 'fake-window-mp4-chunk');
    winCapture.stop();

    // Recorder persists the remote MP4 stream directly to RecordingStore.
    const listeners: Array<(session: Session) => void> = [];
    const recorder = new Recorder({
      sessions: { onOpen: (listener) => listeners.push(listener) },
      screencasts: { forSession: () => undefined },
      store: server.recordings,
      path: server.config.path,
    });
    await recorder.start();
    for (const listener of listeners) listener(agentSession);
    await eventually(() => server!.recordings.list().some((r) => r.session === agentSession.id && !r.active));
    const recording = server.recordings.list().find((r) => r.session === agentSession.id)!;
    assert.equal(recording.source, 'profile');
    assert.equal(recording.profile, 'cloud-work');
    assert.equal(recording.provider, 'pool');
    assert.equal(await readFile(server.recordings.videoPath(agentSession.id)!, 'utf8'), 'fake-recording-mp4-data');

    resolveClosed();
    await opened.browser.stop();
    await recorder.stop();
    assert.equal(leases.size, 0);
  } finally {
    vncFront?.close();
    await server?.stop();
    provider.closeAllConnections();
    await new Promise<void>((resolve) => provider.close(() => resolve()));
    cdpSockets.close();
    vncSockets.close();
    await run.remove();
  }
});

it('suppresses lease heartbeats while a remote sign-in saveArchive is in flight', { timeout: 20_000 }, async () => {
  const run = await runDirectory();
  const token = Buffer.alloc(32, 9).toString('base64url');
  const tokenFile = join(run.path, 'runtime-token');
  await writeFile(tokenFile, token, { mode: 0o600 });

  const savedDir = join(run.path, 'saved-profile');
  await mkdir(savedDir, { recursive: true });
  await writeFile(join(savedDir, 'Cookies'), 'saved-without-lease-lost');
  const savedArchive = (await packRevision(savedDir))!;

  const leases = new Map<string, { slot: number; mode: string; source: { type: string; sha256?: string } }>();
  let nextLease = 0;
  let saveStarted!: () => void;
  const saveEntered = new Promise<void>((resolve) => { saveStarted = resolve; });
  let releaseSave!: () => void;
  const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
  let heartbeatsDuringSave = 0;
  let otherHeartbeats = 0;
  let savingLeaseId: string | undefined;
  let inSave = false;

  const provider = createServer(async (request, response) => {
    const path = request.url ?? '';
    const send = (status: number, body: unknown) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (request.headers.authorization !== `Bearer ${token}`) return send(401, { error: 'unauthorized' });

    if (request.method === 'GET' && path === '/status') {
      return send(200, {
        slots: [],
        capabilities: {
          cdp: 'lease',
          sources: ['ephemeral', 'profile'],
          profiles: [],
          managedRuntime: {
            version: 1,
            platform: `${process.platform}-${process.arch}`,
            chromeMajor: localChromeMajor(),
            views: ['screencast', 'window'],
            signIn: 'vnc',
            recording: 'mp4',
          },
        },
      });
    }

    if (request.method === 'POST' && path === '/leases') {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const id = `mlease-${++nextLease}`;
      leases.set(id, { slot: nextLease, mode: body.mode, source: body.source });
      return send(201, { lease: id, slot: nextLease, cdp: 'lease', source: body.source });
    }

    const leaseMatch = /^\/leases\/([^/]+)(\/ensure|\/heartbeat|\/save)?$/.exec(path);
    const id = leaseMatch?.[1];
    const sub = leaseMatch?.[2] ?? '';
    const lease = id ? leases.get(id) : undefined;
    if (!leaseMatch || !lease) return send(404, { error: 'unknown lease' });

    if (request.method === 'POST' && sub === '/ensure') return send(200, { vnc: 'lease' });
    if (request.method === 'POST' && sub === '/heartbeat') {
      if (inSave && id === savingLeaseId) {
        heartbeatsDuringSave += 1;
        return send(404, { error: 'unknown lease' });
      }
      if (inSave && id !== savingLeaseId) otherHeartbeats += 1;
      return send(200, { slot: lease.slot });
    }
    if (request.method === 'DELETE' && sub === '') {
      leases.delete(id!);
      return send(200, { slot: lease.slot });
    }
    if (request.method === 'POST' && sub === '/save') {
      inSave = true;
      savingLeaseId = id;
      saveStarted();
      await saveGate;
      inSave = false;
      savingLeaseId = undefined;
      leases.delete(id!);
      response.writeHead(200, {
        'content-type': 'application/gzip',
        'x-revision-sha256': savedArchive.sha256,
      }).end(savedArchive.archive);
      return;
    }
    send(404, { error: 'not found' });
  });

  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  const providerPort = (provider.address() as AddressInfo).port;

  let server: BrowserctlServer | undefined;
  const telemetry = memoryTelemetry();
  try {
    server = new BrowserctlServer(testConfig(run.path, {
      providers: [{
        name: 'pool',
        leaseUrl: `http://127.0.0.1:${providerPort}`,
        tokenFile,
        managedRuntime: true,
      }],
    }));
    await server.profiles.create('save-hb', 'operator', 'pool');
    await server.profiles.create('clock-hb', 'operator', 'pool');

    const leaseLost: string[] = [];
    const { Providers } = await import('../../src/providers/external.ts');
    const providers = new Providers(server.config.providers, {
      heartbeatMs: 40,
      profiles: server.profiles,
      runtime: { platform: `${process.platform}-${process.arch}`, chromeMajor: localChromeMajor() },
      onLeaseLost: (session) => { leaseLost.push(session.id); },
    });
    await providers.poll();

    const makeSession = (id: string, profile: string) => ({
      id,
      client: `github:${OWNER_ID}`,
      purpose: 'sign_in',
      source: { kind: 'profile', profile, runtime: 'pool' },
      revision: undefined,
    } as unknown as Session);

    const clockOpened = await providers.opener(makeSession('s-clockhb12345', 'clock-hb'));
    const saveOpened = await providers.opener(makeSession('s-savehb123456', 'save-hb'));

    const saving = saveOpened.browser.saveArchive!(5_000);
    await saveEntered;
    await eventually(() => otherHeartbeats >= 3);
    releaseSave();

    const saved = await saving;
    assert.equal(saved.sha256, savedArchive.sha256);
    assert.equal(heartbeatsDuringSave, 0, 'heartbeats must stop while saveArchive is running');
    assert.deepEqual(leaseLost, [], 'onLeaseLost must not fire during saveArchive');

    const recorded = await telemetry.collect();
    assertCataloged(recorded);
    const saveSpan = recorded.spans.find((span) => span.name === 'browserctl.lease.request' && span.attributes['browserctl.lease.operation'] === 'save');
    assert.ok(saveSpan, 'saveArchive emits a browserctl.lease.request span with operation=save');
    assert.equal(saveSpan.attributes['browserctl.provider'], 'pool');
    assert.equal(recorded.logs.some((record) => record.body === 'browserctl.lease.failed'), false, 'no lease failure event emitted during save');

    await clockOpened.browser.stop();
    assert.equal(leases.size, 0);
    providers.stop();
  } finally {
    await telemetry.restore();
    await server?.stop();
    provider.closeAllConnections();
    await new Promise<void>((resolve) => provider.close(() => resolve()));
    await run.remove();
  }
});

it('moves profiles between compatible providers and enforces compatibility, auth, and sign-in guards', { timeout: 20_000 }, async () => {
  const run = await runDirectory();
  const token = Buffer.alloc(32, 11).toString('base64url');
  const tokenFile = join(run.path, 'runtime-token');
  await writeFile(tokenFile, token, { mode: 0o600 });

  const makeMockProvider = (handler: (path: string) => { status: number; body: unknown }) =>
    createServer((request, response) => {
      const send = (status: number, body: unknown) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      if (request.headers.authorization !== `Bearer ${token}`) return send(401, { error: 'unauthorized' });
      const result = handler(request.url ?? '');
      send(result.status, result.body);
    });

  let readyReachable = true;
  const readyProvider = makeMockProvider((path) => {
    if (!readyReachable) return { status: 500, body: { error: 'down' } };
    if (path === '/status') {
      return {
        status: 200,
        body: {
          slots: [],
          capabilities: {
            cdp: 'lease',
            sources: ['ephemeral', 'profile'],
            profiles: [],
            managedRuntime: {
              version: 1,
              platform: `${process.platform}-${process.arch}`,
              chromeMajor: localChromeMajor(),
              views: ['screencast', 'window'],
              signIn: 'vnc',
              recording: 'mp4',
            },
          },
        },
      };
    }
    return { status: 404, body: { error: 'not found' } };
  });

  const incompatibleProvider = makeMockProvider((path) => {
    if (path === '/status') {
      return {
        status: 200,
        body: {
          slots: [],
          capabilities: {
            cdp: 'lease',
            sources: ['ephemeral', 'profile'],
            profiles: [],
            managedRuntime: {
              version: 1,
              platform: 'darwin-arm64',
              chromeMajor: localChromeMajor(),
              views: ['screencast', 'window'],
              signIn: 'vnc',
              recording: 'mp4',
            },
          },
        },
      };
    }
    return { status: 404, body: { error: 'not found' } };
  });

  const attachProvider = makeMockProvider((path) =>
    path === '/status' ? { status: 200, body: {} } : { status: 404, body: { error: 'not found' } },
  );

  await Promise.all([
    new Promise<void>((resolve) => readyProvider.listen(0, '127.0.0.1', resolve)),
    new Promise<void>((resolve) => incompatibleProvider.listen(0, '127.0.0.1', resolve)),
    new Promise<void>((resolve) => attachProvider.listen(0, '127.0.0.1', resolve)),
  ]);
  const readyPort = (readyProvider.address() as AddressInfo).port;
  const incompatiblePort = (incompatibleProvider.address() as AddressInfo).port;
  const attachPort = (attachProvider.address() as AddressInfo).port;

  let server: BrowserctlServer | undefined;
  try {
    server = new BrowserctlServer(testConfig(run.path, {
      providers: [
        { name: 'pool', leaseUrl: `http://127.0.0.1:${readyPort}`, tokenFile, managedRuntime: true },
        { name: 'wrong-os', leaseUrl: `http://127.0.0.1:${incompatiblePort}`, tokenFile, managedRuntime: true },
        { name: 'workstation', attachUrl: `http://127.0.0.1:${attachPort}`, tokenFile },
      ],
    }));
    server.sessions.workspaceCreator = async (workDirectory, sessionId) => {
      const paths = workspacePaths(workDirectory, sessionId);
      await mkdir(paths.root, { recursive: true });
      return paths;
    };
    server.sessions.externalOpener = async () => ({
      browser: {
        cdp: undefined,
        pid: undefined,
        exit: async () => true,
        stop: async () => undefined,
      },
      target: undefined,
    });
    await server.start();
    const base = `http://127.0.0.1:${server.port}`;
    await server.providers.poll();

    const cookie = await server.dashboardAuth.issue(OWNER_ID);
    const origin = server.config.publicBaseUrl;
    const call = async (path: string, body?: unknown, options?: { cookie?: string; origin?: string }) => {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      const resolvedCookie = options && 'cookie' in options ? options.cookie : `${COOKIE}=${cookie}`;
      const resolvedOrigin = options && 'origin' in options ? options.origin : origin;
      if (resolvedCookie) headers.cookie = resolvedCookie;
      if (resolvedOrigin) headers.origin = resolvedOrigin;
      const res = await fetch(`${base}/dashboard/api${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: await res.json() as any };
    };

    await server.profiles.create('portable', 'operator');
    const sourceDir = join(run.path, 'rev-2');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(join(sourceDir, 'Cookies'), 'cookie-bytes');
    await server.profiles.addRevision('portable', sourceDir, 'operator');
    await server.profiles.setNote('portable', 'operator', 'Move me cleanly', `github:${OWNER_ID}`);
    await server.profiles.addService('portable', 'x', 'check-x');

    // Authorization and origin checks.
    assert.equal((await call('/profiles/portable/provider', { provider: 'pool' }, { cookie: undefined })).status, 401);
    assert.equal((await call('/profiles/portable/provider', { provider: 'pool' }, { origin: 'https://untrusted.example' })).status, 403);

    // Input and compatibility rejections.
    assert.equal((await call('/profiles/portable/provider', {})).status, 400);
    assert.equal((await call('/profiles/portable/provider', { provider: 42 })).status, 400);
    assert.equal((await call('/profiles/portable/provider', { provider: 'pool', extra: true })).status, 400);
    assert.equal((await call('/profiles/portable/provider', { provider: 'unknown' })).status, 400);
    assert.equal((await call('/profiles/portable/provider', { provider: 'workstation' })).status, 400);
    const incompatible = await call('/profiles/portable/provider', { provider: 'wrong-os' });
    assert.equal(incompatible.status, 500);
    assert.equal(incompatible.body.errorClass, 'provider_error');
    assert.equal((await call('/profiles/missing/provider', { provider: 'pool' })).status, 404);

    // Active agent session does not block moving a profile.
    const agentSession = await server.sessions.open('agent-a', { kind: 'profile', profile: 'portable', runtime: 'pool' }, 'agent');
    const moved = await call('/profiles/portable/provider', { provider: 'pool' });
    assert.equal(moved.status, 200);
    assert.deepEqual(moved.body, { name: 'portable', provider: 'pool' });
    assert.equal(server.sessions.get(agentSession.id)?.state, 'ready');
    await server.sessions.close(agentSession, 'closed');

    // Revisions, notes, services, state, default source resolution, and audit record are preserved/updated.
    const saved = await server.profiles.get('portable');
    assert.equal(saved.provider, 'pool');
    assert.equal(saved.current, '2');
    assert.equal(saved.notes?.operator?.text, 'Move me cleanly');
    assert.deepEqual(saved.services, [{ name: 'x', task: 'check-x' }]);
    assert.equal(await readFile(join(server.profiles.revisionPath('portable', '2'), 'Cookies'), 'utf8'), 'cookie-bytes');
    const resolved = await resolveSessionSource({ profile: 'portable' }, server.providers, server.profiles);
    assert.deepEqual(resolved.source, { kind: 'profile', profile: 'portable', runtime: 'pool' });
    const state = await call('/state');
    assert.equal(state.body.profiles.find((entry: { name: string }) => entry.name === 'portable')?.provider, 'pool');

    // Moving to the current provider is a no-op with no extra audit record, including under concurrent requests.
    const moveAuditsBefore = (await server.audit.read()).filter((entry) => entry.action === 'profile.move');
    assert.equal(moveAuditsBefore.length, 1);
    assert.deepEqual(moveAuditsBefore[0]?.detail, { from: 'managed', to: 'pool' });
    const noop = await call('/profiles/portable/provider', { provider: 'pool' });
    assert.equal(noop.status, 200);
    assert.deepEqual(noop.body, { name: 'portable', provider: 'pool' });
    assert.equal((await server.audit.read()).filter((entry) => entry.action === 'profile.move').length, 1);

    // Concurrent moves to the same target serialize without duplicate audit entries; alternating targets keep accurate from/to.
    const concurrentSame = await Promise.all([
      call('/profiles/portable/provider', { provider: 'managed' }),
      call('/profiles/portable/provider', { provider: 'managed' }),
    ]);
    assert.deepEqual(concurrentSame.map((res) => res.status), [200, 200]);
    const sameAudits = (await server.audit.read()).filter((entry) => entry.action === 'profile.move');
    assert.equal(sameAudits.length, 2);
    assert.deepEqual(sameAudits[1]?.detail, { from: 'pool', to: 'managed' });

    const concurrentAlt = await Promise.all([
      call('/profiles/portable/provider', { provider: 'pool' }),
      call('/profiles/portable/provider', { provider: 'managed' }),
    ]);
    assert.deepEqual(concurrentAlt.map((res) => res.status), [200, 200]);
    const altAudits = (await server.audit.read()).filter((entry) => entry.action === 'profile.move').slice(2);
    assert.ok(altAudits.length >= 1);
    let expectedFrom = 'managed';
    for (const entry of altAudits) {
      assert.equal(entry.detail?.from, expectedFrom);
      assert.notEqual(entry.detail?.to, expectedFrom);
      expectedFrom = String(entry.detail?.to);
    }
    assert.equal(expectedFrom, (await server.profiles.get('portable')).provider ?? 'managed');
    assert.equal((await call('/profiles/portable/provider', { provider: 'pool' })).status, 200);

    // In-flight dashboard sign-in populates Dashboard.#openingSignIns and blocks both HTTP and admin CLI moves.
    const out: string[] = [];
    const err: string[] = [];
    const output = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
    const env = adminEnvironment(server.config.stateDirectory);
    let signalSignInEntered!: () => void;
    const entered = new Promise<void>((resolve) => { signalSignInEntered = resolve; });
    let finishOpen!: () => void;
    const openingGate = new Promise<void>((resolve) => { finishOpen = resolve; });
    const originalOpener = server.sessions.externalOpener;
    server.sessions.externalOpener = async (session) => {
      if (session.purpose === 'sign_in') {
        signalSignInEntered();
        await openingGate;
      }
      return {
        browser: { cdp: undefined, pid: undefined, exit: async () => true, stop: async () => undefined },
        target: undefined,
      };
    };
    const openingSignIn = call('/profiles/portable/sign-in', {});
    await entered;
    const blockedOpeningHttp = await call('/profiles/portable/provider', { provider: 'managed' });
    assert.equal(blockedOpeningHttp.status, 409);
    assert.equal(await main(['admin', 'profiles', 'move', 'portable', 'managed'], env, output), 1);
    assert.match(err.at(-1)!, /sign-in session/);
    assert.equal((await server.profiles.get('portable')).provider, 'pool');
    finishOpen();
    const openedSignIn = await openingSignIn;
    assert.equal(openedSignIn.status, 201);
    server.sessions.externalOpener = originalOpener;

    // Ready sign-in session also blocks moving via both HTTP and admin CLI until closed.
    const blocked = await call('/profiles/portable/provider', { provider: 'managed' });
    assert.equal(blocked.status, 409);
    assert.equal(await main(['admin', 'profiles', 'move', 'portable', 'managed'], env, output), 1);
    assert.equal((await server.profiles.get('portable')).provider, 'pool');
    await server.sessions.close(server.sessions.get(openedSignIn.body.session)!, 'closed');

    // When the current provider becomes unavailable, moving to unavailable fails, while rescuing to managed succeeds.
    readyReachable = false;
    await server.providers.poll();
    await server.profiles.create('stranded', 'operator', 'retired-pool');
    const unavailable = await call('/profiles/stranded/provider', { provider: 'pool' });
    assert.equal(unavailable.status, 500);
    assert.equal(unavailable.body.errorClass, 'provider_unreachable');
    assert.equal(await main(['admin', 'profiles', 'move', 'stranded', 'pool'], env, output), 1);
    assert.equal(await main(['admin', 'profiles', 'move', 'missing', 'managed'], env, output), 1);
    const rescued = await call('/profiles/stranded/provider', { provider: 'managed' });
    assert.equal(rescued.status, 200);
    assert.deepEqual(rescued.body, { name: 'stranded', provider: 'managed' });
    assert.equal((await server.profiles.get('stranded')).provider, undefined);

    // Admin CLI moves a profile through the same validation and audit path.
    readyReachable = true;
    await server.providers.poll();
    assert.equal(await main(['admin', 'profiles', 'move', 'Bad_Name', 'pool'], env, output), 2);
    assert.equal(await main(['admin', 'profiles', 'move', 'stranded', 'unknown'], env, output), 2);
    assert.equal(await main(['admin', 'profiles', 'move', 'stranded', 'pool'], env, output), 0);
    assert.equal(out.at(-1), 'moved stranded to pool');
    assert.equal((await server.profiles.get('stranded')).provider, 'pool');
    assert.equal(await main(['admin', 'profiles', 'move', 'stranded', 'managed'], env, output), 0);
    assert.equal(out.at(-1), 'moved stranded to managed');
    assert.equal((await server.profiles.get('stranded')).provider, undefined);

    const movedBack = await call('/profiles/portable/provider', { provider: 'managed' });
    assert.equal(movedBack.status, 200);
    assert.deepEqual(movedBack.body, { name: 'portable', provider: 'managed' });
    assert.equal((await server.profiles.get('portable')).provider, undefined);
  } finally {
    await server?.stop();
    readyProvider.closeAllConnections();
    incompatibleProvider.closeAllConnections();
    attachProvider.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => readyProvider.close(() => resolve())),
      new Promise<void>((resolve) => incompatibleProvider.close(() => resolve())),
      new Promise<void>((resolve) => attachProvider.close(() => resolve())),
    ]);
    await run.remove();
  }
});
