import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer as createNetServer, type Server as NetServer } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PassThrough } from 'node:stream';
import { WebSocket } from 'ws';
import { SessionApiEndpoint } from '../../src/api/sessions.ts';
import { AuditLog } from '../../src/audit.ts';
import { hashToken, TokenStore } from '../../src/auth/tokens.ts';
import { ManagedTarget, Relay } from '../../src/browser/relay.ts';
import type { Screencasts, Viewer } from '../../src/dashboard/screencast.ts';
import { BrowserctlError } from '../../src/errors.ts';
import { ProfileStore } from '../../src/profiles/store.ts';
import { Providers } from '../../src/providers/external.ts';
import { HttpRouter } from '../../src/server/http.ts';
import type { CloseReason, Session, SessionManager, Source } from '../../src/sessions/manager.ts';
import type { TakeoverEndReason } from '../../src/sessions/manager.ts';
import { fakeBrowser, type FakeBrowser } from '../support/fake-cdp.ts';
import { runDirectory } from '../support/server.ts';
import { assertCataloged, memoryTelemetry, type MemoryTelemetry } from '../support/telemetry.ts';

interface WsClient {
  socket: WebSocket;
  call(message: Record<string, unknown>): Promise<Record<string, unknown>>;
  closed: Promise<number>;
}

async function connectWs(url: string): Promise<WsClient> {
  const socket = new WebSocket(url);
  const waiters = new Map<number, (reply: Record<string, unknown>) => void>();
  socket.on('message', (raw) => {
    const message = JSON.parse(raw.toString()) as Record<string, unknown>;
    if (typeof message.id === 'number') {
      const resolve = waiters.get(message.id);
      if (resolve) {
        waiters.delete(message.id);
        resolve(message);
      }
    }
  });
  const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)));
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  return {
    socket,
    closed,
    call: (message) =>
      new Promise((resolve) => {
        waiters.set(message.id as number, resolve);
        socket.send(JSON.stringify(message));
      }),
  };
}

describe('session CDP HTTP API (/v1/sessions)', () => {
  let run: Awaited<ReturnType<typeof runDirectory>>;
  let telemetry: MemoryTelemetry;
  let router: HttpRouter;
  let relay: Relay;
  let tokens: TokenStore;
  let audit: AuditLog;
  let profiles: ProfileStore;
  let providers: Providers;
  let screencasts: Screencasts;
  let api: SessionApiEndpoint;
  let port: number;
  let base: string;

  const liveSessions = new Map<string, Session>();
  const browsers = new Map<string, FakeBrowser>();
  const closeListeners: Array<(session: Session, reason: CloseReason) => void> = [];
  const fakeScreencasts = new Map<string, { viewers: Set<Viewer>; lastStream: string | undefined; unwatched: number; closed: boolean; closeListeners: Array<() => void> }>();
  let maxSlots = 4;
  let onOpenHook: ((client: string, session: Session) => Promise<void> | void) | undefined;

  function makeFakeSessions(targetRelay: Relay = relay): SessionManager {
    const close = async (session: Session, reason: CloseReason) => {
      if (session.state === 'closed') return;
      session.state = 'closed';
      session.registration?.revoke();
      liveSessions.delete(session.id);
      browsers.get(session.id)?.close();
      browsers.delete(session.id);
      for (const listener of closeListeners) listener(session, reason);
    };
    return {
      list: () => [...liveSessions.values()],
      get: (id: string) => liveSessions.get(id),
      managedCapacity: () => ({
        total: maxSlots,
        used: liveSessions.size,
        available: Math.max(0, maxSlots - liveSessions.size),
        queued: 0,
      }),
      touch: (session: Session) => {
        session.lastActivity = Date.now();
      },
      onClose: (listener: (session: Session, reason: CloseReason) => void) => {
        closeListeners.push(listener);
      },
      open: async (client: string, source: Source, _purpose = 'agent', _signal?: AbortSignal, options?: { queueTimeoutMs?: number; record?: boolean }) => {
        const record = options?.record ?? true;
        if (source.kind === 'profile') await profiles.get(source.profile);
        if (liveSessions.size >= maxSlots) {
          throw new BrowserctlError('capacity', 'no managed browser slot is free');
        }
        const id = `s-${randomBytes(9).toString('base64url')}`;
        const browser = fakeBrowser();
        browsers.set(id, browser);
        const allowedPorts = new Set<number>();
        const session: Session = {
          id,
          client,
          purpose: 'agent',
          source,
          record,
          createdAt: Date.now(),
          lastActivity: Date.now(),
          state: 'ready',
          users: { index: 0, browserUid: 1000, sessionUid: 1001, gid: 1000 },
          workspace: { root: run.path, profile: run.path, browserHome: run.path, browserTemp: run.path, sessionHome: run.path, files: run.path, uploads: run.path, downloads: run.path },
          revision: source.kind === 'profile' ? '1' : undefined,
          browser: { cdp: browser.cdp, pid: 123, exit: async () => true, stop: async () => browser.close() },
          registration: undefined,
          loopbackProxy: {
            hosts: ['localhost'],
            allow: (p: number) => {
              allowedPorts.add(p);
              return [...allowedPorts];
            },
            list: () => [...allowedPorts],
            revoke: () => [],
            close: async () => undefined,
          } as any,
          closers: [],
          closed: Promise.resolve(),
        };
        session.registration = targetRelay.register(new ManagedTarget(browser.cdp), () => {
          session.lastActivity = Date.now();
        });
        liveSessions.set(id, session);
        if (onOpenHook) await onOpenHook(client, session);
        return session;
      },
      close,
      closeClient: async (client: string, reason: CloseReason) => {
        await Promise.all([...liveSessions.values()].filter((s) => s.client === client).map((s) => close(s, reason)));
      },
    } as unknown as SessionManager;
  }

  let tokenA: string;
  let tokenB: string;
  let tokenNoCdp: string;
  let tokenLiveOnly: string;

  before(async () => {
    telemetry = memoryTelemetry();
    run = await runDirectory();
    await mkdir(join(run.path, 'state'), { recursive: true });
    tokens = new TokenStore(join(run.path, 'state'));
    await tokens.load();
    audit = new AuditLog(join(run.path, 'state'));
    profiles = new ProfileStore(join(run.path, 'state'));
    await profiles.create('x-reader', 'test');
    providers = new Providers([], { onLeaseLost: () => undefined });
    screencasts = {
      forSession: (session: Session) => {
        const entry = fakeScreencasts.get(session.id);
        if (!entry) return undefined;
        return {
          get closed() {
            return entry.closed;
          },
          watch: (viewer: Viewer) => {
            if (entry.closed) return () => undefined;
            entry.viewers.add(viewer);
            entry.lastStream = viewer.stream;
            return () => {
              if (entry.viewers.delete(viewer)) entry.unwatched++;
            };
          },
          onClose: (listener: () => void) => {
            if (entry.closed) {
              listener();
              return () => undefined;
            }
            entry.closeListeners.push(listener);
            return () => {
              const index = entry.closeListeners.indexOf(listener);
              if (index >= 0) entry.closeListeners.splice(index, 1);
            };
          },
        };
      },
    } as unknown as Screencasts;
    relay = new Relay('http://127.0.0.1:8790');
    router = new HttpRouter();
    const sessions = makeFakeSessions();
    api = new SessionApiEndpoint({
      tokens,
      sessions,
      profiles,
      providers,
      screencasts,
      audit,
      publicBaseUrl: 'http://127.0.0.1:8790',
    });
    tokens.onRevoked((client) => void sessions.closeClient(client, 'revoked'));
    relay.mount(router);
    api.mount(router);
    port = await router.listen('127.0.0.1', 0);
    base = `http://127.0.0.1:${port}`;

    tokenA = await tokens.create('svc-a');
    await tokens.setCdp('svc-a', true);
    tokenB = await tokens.create('svc-b');
    await tokens.setCdp('svc-b', true);
    tokenNoCdp = await tokens.create('mcp-only');
    tokenLiveOnly = await tokens.create('live-only', undefined, { liveView: true });
  });

  after(async () => {
    await router.close();
    await run.remove();
    await telemetry.restore();
  });

  it('rejects missing/invalid tokens with 401 and valid tokens without cdp permission with 403', async () => {
    for (const headers of [{}, { authorization: 'Bearer bctl_wrong' }, { authorization: `Basic ${tokenA}` }] as Array<Record<string, string>>) {
      const res = await fetch(`${base}/v1/sessions`, { headers });
      assert.equal(res.status, 401);
      assert.match(res.headers.get('www-authenticate') ?? '', /Bearer/);
      assert.equal(((await res.json()) as { errorClass: string }).errorClass, 'unauthorized');
    }

    for (const [method, path, body] of [
      ['GET', '/v1/sessions', undefined],
      ['POST', '/v1/sessions', JSON.stringify({ ephemeral: true })],
      ['GET', '/v1/sessions/s-123456789012', undefined],
      ['DELETE', '/v1/sessions/s-123456789012', undefined],
    ] as const) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${tokenNoCdp}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body } : {}),
      });
      assert.equal(res.status, 403, `${method} ${path}`);
      assert.equal(((await res.json()) as { errorClass: string }).errorClass, 'unauthorized');
    }
  });

  it('validates malformed bodies, parameters, paths, and methods', async () => {
    const auth = { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' };

    for (const badBody of ['not-json', '[]', 'null', '"str"', JSON.stringify({}), JSON.stringify({ profile: 'x-reader', ephemeral: true }), JSON.stringify({ ephemeral: true, wait_seconds: 61 }), JSON.stringify({ ephemeral: true, extra: 1 })]) {
      const res = await fetch(`${base}/v1/sessions`, { method: 'POST', headers: auth, body: badBody });
      assert.equal(res.status, 400, badBody);
    }

    const oversized = await fetch(`${base}/v1/sessions`, { method: 'POST', headers: auth, body: JSON.stringify({ profile: 'a'.repeat(20_000) }) });
    assert.equal(oversized.status, 400);

    const missingProfile = await fetch(`${base}/v1/sessions`, { method: 'POST', headers: auth, body: JSON.stringify({ profile: 'missing' }) });
    assert.equal(missingProfile.status, 404);

    assert.equal((await fetch(`${base}/v1/sessions/not-a-session-id`, { headers: auth })).status, 400);
    assert.equal((await fetch(`${base}/v1/sessions/not-a-session-id`, { method: 'DELETE', headers: auth })).status, 400);
    assert.equal((await fetch(`${base}/v1/sessions/s-123456789012/extra`, { headers: auth })).status, 404);

    const badCollectionMethod = await fetch(`${base}/v1/sessions`, { method: 'PUT', headers: auth });
    assert.equal(badCollectionMethod.status, 405);
    assert.equal(badCollectionMethod.headers.get('allow'), 'GET, POST');

    const badItemMethod = await fetch(`${base}/v1/sessions/s-123456789012`, { method: 'POST', headers: auth });
    assert.equal(badItemMethod.status, 405);
    assert.equal(badItemMethod.headers.get('allow'), 'GET, DELETE');
  });

  it('enforces loopback permission on loopback_ports and returns 503 with capacity metadata when full', async () => {
    const auth = { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' };
    const denied = await fetch(`${base}/v1/sessions`, { method: 'POST', headers: auth, body: JSON.stringify({ ephemeral: true, loopback_ports: [443] }) });
    assert.equal(denied.status, 403);
    assert.equal(liveSessions.size, 0);

    await tokens.setLoopback('svc-a', true);
    const allowed = await fetch(`${base}/v1/sessions`, { method: 'POST', headers: auth, body: JSON.stringify({ ephemeral: true, loopback_ports: [443, 7430] }) });
    assert.equal(allowed.status, 201);
    const created = (await allowed.json()) as { id: string; loopback_allowed: number[] };
    assert.deepEqual(created.loopback_allowed, [443, 7430]);

    maxSlots = 1;
    const full = await fetch(`${base}/v1/sessions`, { method: 'POST', headers: auth, body: JSON.stringify({ ephemeral: true }) });
    assert.equal(full.status, 503);
    const fullBody = (await full.json()) as { error: string; errorClass: string; provider: string; capacity: { available: number } };
    assert.equal(fullBody.error, 'capacity');
    assert.equal(fullBody.errorClass, 'capacity');
    assert.equal(fullBody.provider, 'managed');
    assert.equal(fullBody.capacity.available, 0);
    maxSlots = 4;

    assert.equal((await fetch(`${base}/v1/sessions/${created.id}`, { method: 'DELETE', headers: auth })).status, 200);
  });

  it('opens a profile session, serves takeover-gated CDP, isolates clients, and revokes capability on close', async () => {
    const authA = { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' };
    const authB = { authorization: `Bearer ${tokenB}`, 'content-type': 'application/json' };

    const openRes = await fetch(`${base}/v1/sessions`, { method: 'POST', headers: authA, body: JSON.stringify({ profile: 'x-reader' }) });
    assert.equal(openRes.status, 201);
    const lease = (await openRes.json()) as {
      id: string;
      source: string;
      profile: string;
      revision: string;
      provider: string;
      takeover: boolean;
      dashboard_url: string;
      cdp_path: string;
      cdp_url: string;
      cdp_ws_url: string;
    };
    assert.match(lease.id, /^s-[A-Za-z0-9_-]{12}$/);
    assert.equal(lease.source, 'profile');
    assert.equal(lease.profile, 'x-reader');
    assert.equal(lease.revision, '1');
    assert.equal(lease.provider, 'managed');
    assert.equal(lease.takeover, false);
    assert.equal(lease.dashboard_url, 'http://127.0.0.1:8790/dashboard/');
    assert.match(lease.cdp_path, /^\/cdp\/[A-Za-z0-9_-]{43}$/);
    assert.equal(lease.cdp_url, `${base}${lease.cdp_path}`);
    assert.equal(lease.cdp_ws_url, `ws://127.0.0.1:${port}${lease.cdp_path}/devtools/browser`);

    // CDP /json/version and WebSocket work directly.
    const ver = await fetch(`${lease.cdp_url}/json/version`);
    assert.equal(ver.status, 200);
    assert.equal(((await ver.json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl, lease.cdp_ws_url);
    const ws = await connectWs(lease.cdp_ws_url);
    const okReply = await ws.call({ id: 1, method: 'Test.hello' });
    assert.equal((okReply.result as { echo: string }).echo, 'Test.hello');

    // Client A lists and inspects its session; Client B cannot see, inspect, or delete it.
    const listA = (await (await fetch(`${base}/v1/sessions`, { headers: authA })).json()) as { sessions: Array<{ id: string }> };
    assert.deepEqual(listA.sessions.map((s) => s.id), [lease.id]);
    const listB = (await (await fetch(`${base}/v1/sessions`, { headers: authB })).json()) as { sessions: Array<{ id: string }> };
    assert.deepEqual(listB.sessions, []);
    assert.equal((await fetch(`${base}/v1/sessions/${lease.id}`, { headers: authB })).status, 404);
    assert.equal((await fetch(`${base}/v1/sessions/${lease.id}`, { method: 'DELETE', headers: authB })).status, 404);

    // Operator takeover blocks CDP while GET /v1/sessions/:id reports takeover: true.
    const session = liveSessions.get(lease.id)!;
    session.takeover = { by: 'operator', credential: 'c', startedAt: Date.now(), vncSocket: '/tmp/v' };
    const duringTakeover = (await (await fetch(`${base}/v1/sessions/${lease.id}`, { headers: authA })).json()) as { takeover: boolean };
    assert.equal(duringTakeover.takeover, true);
    assert.equal((await fetch(`${lease.cdp_url}/json/version`)).status, 409);
    const blockedReply = await ws.call({ id: 2, method: 'Test.duringTakeover' });
    assert.equal((blockedReply.error as { code: number }).code, -32000);

    // Releasing takeover lets the open CDP socket resume cleanly.
    session.takeover = undefined;
    const afterTakeover = await ws.call({ id: 3, method: 'Test.afterTakeover' });
    assert.equal((afterTakeover.result as { echo: string }).echo, 'Test.afterTakeover');

    // Closing the session closes the CDP socket and revokes the capability URL.
    const delRes = await fetch(`${base}/v1/sessions/${lease.id}`, { method: 'DELETE', headers: authA });
    assert.equal(delRes.status, 200);
    assert.deepEqual(await delRes.json(), { closed: lease.id });
    assert.equal(await ws.closed, 1001);
    assert.equal((await fetch(`${lease.cdp_url}/json/version`)).status, 404);
    assert.equal((await fetch(`${base}/v1/sessions/${lease.id}`, { headers: authA })).status, 404);

    // Audit records and telemetry carry no token or CDP capability.
    const capability = lease.cdp_path.slice('/cdp/'.length);
    const auditText = JSON.stringify(await audit.read());
    assert.equal(auditText.includes(capability), false);
    assert.equal(auditText.includes(tokenA), false);

    const recorded = await telemetry.collect();
    assert.ok(recorded.spans.some((span) => span.name === 'browserctl.api.request' && span.attributes['browserctl.api.operation'] === 'sessions.create'));
    assertCataloged(recorded);
    const telemetryText = JSON.stringify(recorded);
    assert.equal(telemetryText.includes(capability), false);
    assert.equal(telemetryText.includes(tokenA), false);
  });

  it('closes active API sessions when cdp permission is denied or the token is revoked', async () => {
    const ephemeralToken = await tokens.create('svc-temp');
    await tokens.setCdp('svc-temp', true);
    const headers = { authorization: `Bearer ${ephemeralToken}`, 'content-type': 'application/json' };

    const first = (await (await fetch(`${base}/v1/sessions`, { method: 'POST', headers, body: JSON.stringify({ ephemeral: true }) })).json()) as { id: string; cdp_url: string; cdp_ws_url: string };
    const ws1 = await connectWs(first.cdp_ws_url);
    await tokens.setCdp('svc-temp', false);
    await api.closeClient('svc-temp');
    assert.equal(await ws1.closed, 1001);
    assert.equal((await fetch(`${first.cdp_url}/json/version`)).status, 404);
    assert.equal((await fetch(`${base}/v1/sessions`, { headers })).status, 403);

    await tokens.setCdp('svc-temp', true);
    const second = (await (await fetch(`${base}/v1/sessions`, { method: 'POST', headers, body: JSON.stringify({ ephemeral: true }) })).json()) as { id: string; cdp_url: string; cdp_ws_url: string };
    const ws2 = await connectWs(second.cdp_ws_url);
    await tokens.revoke('svc-temp');
    assert.equal(await ws2.closed, 1001);
    assert.equal((await fetch(`${second.cdp_url}/json/version`)).status, 404);
    assert.equal((await fetch(`${base}/v1/sessions`, { headers })).status, 401);
  });

  it('excludes same-client non-API sessions from /v1/sessions and blocks CDP when a session starts closing', async () => {
    const authA = { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' };
    // Insert a non-API session (e.g., an MCP session) owned by the same client svc-a.
    const nonApiId = 's-nonapi000001';
    const nonApiBrowser = fakeBrowser();
    const nonApiSession: Session = {
      id: nonApiId,
      client: 'svc-a',
      purpose: 'agent',
      source: { kind: 'ephemeral' },
      record: true,
      createdAt: Date.now(),
      lastActivity: Date.now(),
      state: 'ready',
      users: { index: 1, browserUid: 1002, sessionUid: 1003, gid: 1000 },
      workspace: { root: run.path, profile: run.path, browserHome: run.path, browserTemp: run.path, sessionHome: run.path, files: run.path, uploads: run.path, downloads: run.path },
      revision: undefined,
      browser: { cdp: nonApiBrowser.cdp, pid: 124, exit: async () => true, stop: async () => nonApiBrowser.close() },
      registration: relay.register(new ManagedTarget(nonApiBrowser.cdp), () => undefined),
      closers: [],
      closed: Promise.resolve(),
    };
    liveSessions.set(nonApiId, nonApiSession);
    try {
      const list = (await (await fetch(`${base}/v1/sessions`, { headers: authA })).json()) as { sessions: Array<{ id: string }> };
      assert.equal(list.sessions.some((s) => s.id === nonApiId), false);
      assert.equal((await fetch(`${base}/v1/sessions/${nonApiId}`, { headers: authA })).status, 404);
      assert.equal((await fetch(`${base}/v1/sessions/${nonApiId}`, { method: 'DELETE', headers: authA })).status, 404);
      assert.equal(liveSessions.has(nonApiId), true);

      // Opening an API session and transitioning it to closing (even after takeover clears) blocks CDP immediately.
      const created = (await (await fetch(`${base}/v1/sessions`, { method: 'POST', headers: authA, body: JSON.stringify({ ephemeral: true }) })).json()) as { id: string; cdp_url: string; cdp_ws_url: string };
      const ws = await connectWs(created.cdp_ws_url);
      const session = liveSessions.get(created.id)!;
      session.state = 'closing';
      session.takeover = undefined;
      assert.equal((await fetch(`${created.cdp_url}/json/version`)).status, 409);
      const duringClose = await ws.call({ id: 50, method: 'Test.duringClose' });
      assert.equal((duringClose.error as { code: number }).code, -32000);
      session.state = 'ready';
      assert.equal((await fetch(`${base}/v1/sessions/${created.id}`, { method: 'DELETE', headers: authA })).status, 200);
      assert.equal(await ws.closed, 1001);
    } finally {
      nonApiSession.registration?.revoke();
      nonApiBrowser.close();
      liveSessions.delete(nonApiId);
    }
  });

  it('closes sessions cleanly when permissions are revoked during open or audit fails', async () => {
    const raceToken = await tokens.create('svc-race');
    await tokens.setCdp('svc-race', true);
    await tokens.setLoopback('svc-race', true);
    const headers = { authorization: `Bearer ${raceToken}`, 'content-type': 'application/json' };

    // Loopback permission denied while sessions.open is in flight.
    onOpenHook = async (client) => {
      if (client === 'svc-race') await tokens.setLoopback('svc-race', false);
    };
    const loopbackRace = await fetch(`${base}/v1/sessions`, { method: 'POST', headers, body: JSON.stringify({ ephemeral: true, loopback_ports: [443] }) });
    onOpenHook = undefined;
    assert.equal(loopbackRace.status, 403);
    assert.equal(liveSessions.size, 0);

    // CDP permission denied while sessions.open is in flight.
    onOpenHook = async (client) => {
      if (client === 'svc-race') await tokens.setCdp('svc-race', false);
    };
    const cdpRace = await fetch(`${base}/v1/sessions`, { method: 'POST', headers, body: JSON.stringify({ ephemeral: true }) });
    onOpenHook = undefined;
    assert.equal(cdpRace.status, 403);
    assert.equal(liveSessions.size, 0);

    // Audit failure during session.cdp_lease closes the opened session instead of leaking it.
    await tokens.setCdp('svc-race', true);
    const originalRecord = audit.record.bind(audit);
    audit.record = async (...args) => {
      if (args[1] === 'session.cdp_lease') throw new Error('disk full');
      return originalRecord(...args);
    };
    try {
      const auditFail = await fetch(`${base}/v1/sessions`, { method: 'POST', headers, body: JSON.stringify({ ephemeral: true }) });
      assert.equal(auditFail.status, 500);
      assert.equal(liveSessions.size, 0);
    } finally {
      audit.record = originalRecord;
      await tokens.revoke('svc-race');
    }
  });

  it('enforces skip-recording authorization, cross-principal isolation, managed refusal, and GET descriptions', async () => {
    const authA = { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' };
    const authB = { authorization: `Bearer ${tokenB}`, 'content-type': 'application/json' };

    // Non-boolean record fails with 400.
    const badType = await fetch(`${base}/v1/sessions`, { method: 'POST', headers: authA, body: JSON.stringify({ provider: 'cloud', record: 'no' }) });
    assert.equal(badType.status, 400);

    // Without skip-recording grant, record: false returns 403.
    const denied = await fetch(`${base}/v1/sessions`, { method: 'POST', headers: authA, body: JSON.stringify({ provider: 'cloud', record: false }) });
    assert.equal(denied.status, 403);
    assert.equal(((await denied.json()) as { errorClass: string }).errorClass, 'unauthorized');

    // Grant skip-recording to svc-a only: svc-b still gets 403 (cross-principal isolation).
    await tokens.setSkipRecording('svc-a', true);
    const deniedB = await fetch(`${base}/v1/sessions`, { method: 'POST', headers: authB, body: JSON.stringify({ provider: 'cloud', record: false }) });
    assert.equal(deniedB.status, 403);
    assert.equal(((await deniedB.json()) as { errorClass: string }).errorClass, 'unauthorized');

    // Local managed sessions (ephemeral, profile, and explicit provider: 'managed') all refuse record: false with 400.
    for (const payload of [
      { ephemeral: true, record: false },
      { profile: 'x-reader', record: false },
      { source: { type: 'ephemeral' }, provider: 'managed', record: false },
    ]) {
      const managedRefused = await fetch(`${base}/v1/sessions`, { method: 'POST', headers: authA, body: JSON.stringify(payload) });
      assert.equal(managedRefused.status, 400, JSON.stringify(payload));
      assert.equal(((await managedRefused.json()) as { errorClass: string }).errorClass, 'invalid_request');
    }

    // External provider defaults to record: true; record: false succeeds with 201 and reports record on GET list/get.
    const recordedRes = await fetch(`${base}/v1/sessions`, { method: 'POST', headers: authA, body: JSON.stringify({ provider: 'cloud' }) });
    assert.equal(recordedRes.status, 201);
    const recordedBody = (await recordedRes.json()) as { id: string; record: boolean };
    assert.equal(recordedBody.record, true);

    const unrecordedRes = await fetch(`${base}/v1/sessions`, { method: 'POST', headers: authA, body: JSON.stringify({ provider: 'cloud', record: false }) });
    assert.equal(unrecordedRes.status, 201);
    const unrecordedBody = (await unrecordedRes.json()) as { id: string; record: boolean };
    assert.equal(unrecordedBody.record, false);

    const getOne = (await (await fetch(`${base}/v1/sessions/${unrecordedBody.id}`, { headers: authA })).json()) as { id: string; record: boolean };
    assert.equal(getOne.record, false);
    const listA = (await (await fetch(`${base}/v1/sessions`, { headers: authA })).json()) as { sessions: Array<{ id: string; record: boolean }> };
    assert.equal(listA.sessions.find((s) => s.id === recordedBody.id)?.record, true);
    assert.equal(listA.sessions.find((s) => s.id === unrecordedBody.id)?.record, false);

    // Grant svc-b and open its own unrecorded session; revoking svc-a closes only svc-a's unrecorded session.
    await tokens.setSkipRecording('svc-b', true);
    const unrecordedBRes = await fetch(`${base}/v1/sessions`, { method: 'POST', headers: authB, body: JSON.stringify({ provider: 'cloud', record: false }) });
    assert.equal(unrecordedBRes.status, 201);
    const unrecordedB = (await unrecordedBRes.json()) as { id: string; record: boolean };
    assert.equal(unrecordedB.record, false);

    await tokens.setSkipRecording('svc-a', false);
    await api.closeClientUnrecorded('svc-a');
    assert.equal((await fetch(`${base}/v1/sessions/${unrecordedBody.id}`, { headers: authA })).status, 404);
    assert.equal((await fetch(`${base}/v1/sessions/${recordedBody.id}`, { headers: authA })).status, 200);
    assert.equal((await fetch(`${base}/v1/sessions/${unrecordedB.id}`, { headers: authB })).status, 200);
    assert.equal((await fetch(`${base}/v1/sessions/${recordedBody.id}`, { method: 'DELETE', headers: authA })).status, 200);
    assert.equal((await fetch(`${base}/v1/sessions/${unrecordedB.id}`, { method: 'DELETE', headers: authB })).status, 200);
    await tokens.setSkipRecording('svc-b', false);

    // Concurrent revocation during sessions.open returns 403 and closes the session.
    await tokens.setSkipRecording('svc-a', true);
    onOpenHook = async (client) => {
      if (client === 'svc-a') await tokens.setSkipRecording('svc-a', false);
    };
    const raceRes = await fetch(`${base}/v1/sessions`, { method: 'POST', headers: authA, body: JSON.stringify({ provider: 'cloud', record: false }) });
    onOpenHook = undefined;
    assert.equal(raceRes.status, 403);
    assert.equal(liveSessions.size, 0);

    // Concurrent revocation during audit.record returns 403 and closes the session.
    await tokens.setSkipRecording('svc-a', true);
    const origAudit = audit.record.bind(audit);
    audit.record = async (...args) => {
      const res = await origAudit(...args);
      if (args[1] === 'session.cdp_lease' && args[0] === 'svc-a') {
        await tokens.setSkipRecording('svc-a', false);
      }
      return res;
    };
    try {
      const auditRace = await fetch(`${base}/v1/sessions`, { method: 'POST', headers: authA, body: JSON.stringify({ provider: 'cloud', record: false }) });
      assert.equal(auditRace.status, 403);
      assert.equal(liveSessions.size, 0);
    } finally {
      audit.record = origAudit;
    }
  });

  it('normalizes mixed-case and default-port Host headers against an HTTPS publicBaseUrl', async () => {
    const httpsRouter = new HttpRouter();
    const httpsRelay = new Relay('https://browserctl.example.test');
    const httpsSessions = makeFakeSessions(httpsRelay);
    const httpsApi = new SessionApiEndpoint({
      tokens,
      sessions: httpsSessions,
      profiles,
      providers,
      screencasts,
      audit,
      publicBaseUrl: 'https://browserctl.example.test',
    });
    httpsRelay.mount(httpsRouter);
    httpsApi.mount(httpsRouter);
    const httpsPort = await httpsRouter.listen('127.0.0.1', 0);
    const { default: http } = await import('node:http');
    const postWithHost = (host: string) =>
      new Promise<{ status: number; body: Record<string, string> }>((resolve, reject) => {
        const payload = JSON.stringify({ ephemeral: true });
        const req = http.request(
          {
            host: '127.0.0.1',
            port: httpsPort,
            path: '/v1/sessions',
            method: 'POST',
            headers: {
              host,
              authorization: `Bearer ${tokenA}`,
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
          },
        );
        req.on('error', reject);
        req.end(payload);
      });
    try {
      for (const host of ['browserctl.example.test', 'Browserctl.Example.Test', 'browserctl.example.test:443']) {
        const created = await postWithHost(host);
        assert.equal(created.status, 201, host);
        assert.equal(created.body.cdp_url, `https://browserctl.example.test${created.body.cdp_path}`, host);
        assert.equal(created.body.cdp_ws_url, `wss://browserctl.example.test${created.body.cdp_path}/devtools/browser`, host);
        assert.equal(created.body.dashboard_url, 'https://browserctl.example.test/dashboard/', host);
        const del = await fetch(`http://127.0.0.1:${httpsPort}/v1/sessions/${created.body.id}`, {
          method: 'DELETE',
          headers: { authorization: `Bearer ${tokenA}` },
        });
        assert.equal(del.status, 200);
      }
    } finally {
      await httpsRouter.close();
    }
  });

  it('propagates incoming W3C traceparent headers to session API spans', async () => {
    const incomingTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const response = await fetch(`${base}/v1/sessions`, {
      headers: {
        authorization: `Bearer ${tokenA}`,
        traceparent: `00-${incomingTraceId}-00f067aa0ba902b7-01`,
      },
    });
    assert.equal(response.status, 200);
    const recorded = await telemetry.collect();
    assert.ok(
      recorded.spans.some(
        (span) =>
          span.name === 'browserctl.api.request'
          && span.attributes['browserctl.api.operation'] === 'sessions.list'
          && span.traceId === incomingTraceId,
      ),
      'expected browserctl.api.request span to inherit incoming W3C traceparent traceId',
    );
    assertCataloged(recorded);
  });

  describe('client live-view endpoints (/v1/sessions/:id/live/*)', () => {
    const waitFor = async (check: () => boolean, timeoutMs = 2_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!check()) {
        if (Date.now() > deadline) throw new Error('timed out waiting for condition');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };

    it('enforces 401 unauthenticated, 403 missing liveView, 404 non-owner/unknown, and 400 invalid input', async () => {
      const created = await fetch(`${base}/v1/sessions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ephemeral: true }),
      });
      assert.equal(created.status, 201);
      const { id, view } = (await created.json()) as { id: string; view: string };
      assert.equal(view, 'screencast');
      try {
        for (const suffix of ['window', 'screencast']) {
          assert.equal((await fetch(`${base}/v1/sessions/${id}/live/${suffix}`)).status, 401);
          assert.equal((await fetch(`${base}/v1/sessions/${id}/live/${suffix}`, { headers: { authorization: 'Bearer bctl_invalid' } })).status, 401);
          assert.equal((await fetch(`${base}/v1/sessions/${id}/live/${suffix}`, { headers: { authorization: `Bearer ${tokenA}` } })).status, 403);
          assert.equal((await fetch(`${base}/v1/sessions/${id}/live/${suffix}`, { headers: { authorization: `Bearer ${tokenLiveOnly}` } })).status, 404);
          assert.equal((await fetch(`${base}/v1/sessions/s-000000000000/live/${suffix}`, { headers: { authorization: `Bearer ${tokenLiveOnly}` } })).status, 404);
          assert.equal((await fetch(`${base}/v1/sessions/not-an-id/live/${suffix}`, { headers: { authorization: `Bearer ${tokenLiveOnly}` } })).status, 400);
          assert.equal((await fetch(`${base}/v1/sessions/${id}/live/${suffix}`, { method: 'POST', headers: { authorization: `Bearer ${tokenLiveOnly}` } })).status, 405);
        }
        assert.equal((await fetch(`${base}/v1/sessions/${id}/live/screencast?stream=bogus`, { headers: { authorization: `Bearer ${tokenLiveOnly}` } })).status, 400);
      } finally {
        await fetch(`${base}/v1/sessions/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${tokenA}` } });
      }
    });

    it('streams window video with no-store, rejects unsupported sessions with 409, and stops capture on disconnect', async () => {
      await tokens.setLiveView('svc-a', true);
      const created = await fetch(`${base}/v1/sessions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ephemeral: true }),
      });
      assert.equal(created.status, 201);
      const { id } = (await created.json()) as { id: string };
      const session = liveSessions.get(id)!;
      try {
        // Without captureWindow, window view is unsupported -> 409.
        const unsupported = await fetch(`${base}/v1/sessions/${id}/live/window`, { headers: { authorization: `Bearer ${tokenA}` } });
        assert.equal(unsupported.status, 409);

        let stopped = 0;
        const stream = new PassThrough();
        (session.browser as unknown as Record<string, unknown>).captureWindow = () => ({
          stream,
          stop: () => {
            stopped++;
            stream.destroy();
          },
          onError: () => undefined,
        });
        const detail = await fetch(`${base}/v1/sessions/${id}`, { headers: { authorization: `Bearer ${tokenA}` } });
        assert.equal(detail.status, 200);
        assert.equal(((await detail.json()) as { view: string }).view, 'window');

        const abort = new AbortController();
        const res = await fetch(`${base}/v1/sessions/${id}/live/window`, {
          headers: { authorization: `Bearer ${tokenA}` },
          signal: abort.signal,
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), 'video/mp4');
        assert.equal(res.headers.get('cache-control'), 'no-store');
        const payload = Buffer.from('ftypmp42');
        stream.write(payload);
        const reader = res.body!.getReader();
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        assert.deepEqual(Buffer.from(chunk.value!), payload);
        abort.abort();
        await waitFor(() => stopped > 0);
      } finally {
        await tokens.setLiveView('svc-a', false);
        await fetch(`${base}/v1/sessions/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${tokenA}` } });
      }
    });

    it('streams multipart MJPEG screencast frames, honors stream=focused|grid, rejects unsupported with 409, and unwatches on disconnect', async () => {
      await tokens.setLiveView('svc-a', true);
      const created = await fetch(`${base}/v1/sessions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ephemeral: true }),
      });
      assert.equal(created.status, 201);
      const { id } = (await created.json()) as { id: string };
      try {
        const unsupported = await fetch(`${base}/v1/sessions/${id}/live/screencast`, { headers: { authorization: `Bearer ${tokenA}` } });
        assert.equal(unsupported.status, 409);

        const state = { viewers: new Set<Viewer>(), lastStream: undefined as string | undefined, unwatched: 0, closed: false, closeListeners: [] as Array<() => void> };
        fakeScreencasts.set(id, state);

        const abort = new AbortController();
        const res = await fetch(`${base}/v1/sessions/${id}/live/screencast?stream=grid`, {
          headers: { authorization: `Bearer ${tokenA}` },
          signal: abort.signal,
        });
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-type') ?? '', /^multipart\/x-mixed-replace; boundary=/);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        await waitFor(() => state.viewers.size === 1);
        assert.equal(state.lastStream, 'grid');

        const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
        for (const viewer of state.viewers) viewer.send({ jpeg, timestamp: Date.now() });
        const reader = res.body!.getReader();
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        const text = Buffer.from(chunk.value!).toString('latin1');
        assert.match(text, /Content-Type: image\/jpeg\r\nContent-Length: 4\r\n\r\n/);
        abort.abort();
        await waitFor(() => state.unwatched === 1 && state.viewers.size === 0 && state.closeListeners.length === 0);
      } finally {
        fakeScreencasts.delete(id);
        await tokens.setLiveView('svc-a', false);
        await fetch(`${base}/v1/sessions/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${tokenA}` } });
      }
    });

    it('closes active window and screencast streams on closeClientLiveView and rejects closed screencasts with 409', async () => {
      await tokens.setLiveView('svc-a', true);
      const created = await fetch(`${base}/v1/sessions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ephemeral: true }),
      });
      assert.equal(created.status, 201);
      const { id } = (await created.json()) as { id: string };
      const session = liveSessions.get(id)!;
      let windowStopped = 0;
      const winStream = new PassThrough();
      (session.browser as unknown as Record<string, unknown>).captureWindow = () => ({
        stream: winStream,
        stop: () => {
          windowStopped++;
          winStream.destroy();
        },
        onError: () => undefined,
      });
      const scState = { viewers: new Set<Viewer>(), lastStream: undefined as string | undefined, unwatched: 0, closed: false, closeListeners: [] as Array<() => void> };
      fakeScreencasts.set(id, scState);
      try {
        const winRes = await fetch(`${base}/v1/sessions/${id}/live/window`, { headers: { authorization: `Bearer ${tokenA}` } });
        assert.equal(winRes.status, 200);
        winStream.write(Buffer.from('ftyp'));
        const winReader = winRes.body!.getReader();
        assert.equal((await winReader.read()).done, false);

        const scRes = await fetch(`${base}/v1/sessions/${id}/live/screencast`, { headers: { authorization: `Bearer ${tokenA}` } });
        assert.equal(scRes.status, 200);
        await waitFor(() => scState.viewers.size === 1 && scState.closeListeners.length === 1);
        const scReader = scRes.body!.getReader();

        api.closeClientLiveView('svc-a', 'revoked');
        await waitFor(() => windowStopped >= 1 && scState.unwatched === 1 && scState.viewers.size === 0 && scState.closeListeners.length === 0);
        await assert.rejects(() => winReader.read());
        await assert.rejects(() => scReader.read());

        // Already-closed screencast returns 409 before sending 200 headers.
        scState.closed = true;
        const closedRes = await fetch(`${base}/v1/sessions/${id}/live/screencast`, { headers: { authorization: `Bearer ${tokenA}` } });
        assert.equal(closedRes.status, 409);
        assert.equal(scState.viewers.size, 0);
        assert.equal(scState.closeListeners.length, 0);
      } finally {
        fakeScreencasts.delete(id);
        await tokens.setLiveView('svc-a', false);
        await fetch(`${base}/v1/sessions/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${tokenA}` } });
      }
    });

    it('closes active streams on session close, screencast close, and api.stop()', async () => {
      await tokens.setLiveView('svc-a', true);
      const openWithWindow = async () => {
        const created = await fetch(`${base}/v1/sessions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' },
          body: JSON.stringify({ ephemeral: true }),
        });
        assert.equal(created.status, 201);
        const { id } = (await created.json()) as { id: string };
        const session = liveSessions.get(id)!;
        const state = { stopped: 0, stream: new PassThrough() };
        (session.browser as unknown as Record<string, unknown>).captureWindow = () => ({
          stream: state.stream,
          stop: () => {
            state.stopped++;
            state.stream.destroy();
          },
          onError: () => undefined,
        });
        return { id, state };
      };

      // 1) sessions.onClose closes active window stream cleanly.
      const first = await openWithWindow();
      const winRes1 = await fetch(`${base}/v1/sessions/${first.id}/live/window`, { headers: { authorization: `Bearer ${tokenA}` } });
      assert.equal(winRes1.status, 200);
      first.state.stream.write(Buffer.from('ftyp'));
      const winReader1 = winRes1.body!.getReader();
      assert.equal((await winReader1.read()).done, false);
      await fetch(`${base}/v1/sessions/${first.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${tokenA}` } });
      await waitFor(() => first.state.stopped >= 1);
      assert.equal((await winReader1.read()).done, true);

      // 2) screencast.onClose closes active screencast stream cleanly.
      const second = await openWithWindow();
      const scState2 = { viewers: new Set<Viewer>(), lastStream: undefined as string | undefined, unwatched: 0, closed: false, closeListeners: [] as Array<() => void> };
      fakeScreencasts.set(second.id, scState2);
      const scRes2 = await fetch(`${base}/v1/sessions/${second.id}/live/screencast`, { headers: { authorization: `Bearer ${tokenA}` } });
      assert.equal(scRes2.status, 200);
      await waitFor(() => scState2.viewers.size === 1 && scState2.closeListeners.length === 1);
      const scReader2 = scRes2.body!.getReader();
      scState2.closed = true;
      for (const listener of [...scState2.closeListeners]) listener();
      await waitFor(() => scState2.unwatched === 1 && scState2.viewers.size === 0 && scState2.closeListeners.length === 0);
      assert.equal((await scReader2.read()).done, true);
      fakeScreencasts.delete(second.id);
      await fetch(`${base}/v1/sessions/${second.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${tokenA}` } });

      // 3) api.stop() closes active window and screencast streams on shutdown.
      const third = await openWithWindow();
      const scState3 = { viewers: new Set<Viewer>(), lastStream: undefined as string | undefined, unwatched: 0, closed: false, closeListeners: [] as Array<() => void> };
      fakeScreencasts.set(third.id, scState3);
      try {
        const winRes3 = await fetch(`${base}/v1/sessions/${third.id}/live/window`, { headers: { authorization: `Bearer ${tokenA}` } });
        assert.equal(winRes3.status, 200);
        third.state.stream.write(Buffer.from('ftyp'));
        const winReader3 = winRes3.body!.getReader();
        assert.equal((await winReader3.read()).done, false);

        const scRes3 = await fetch(`${base}/v1/sessions/${third.id}/live/screencast`, { headers: { authorization: `Bearer ${tokenA}` } });
        assert.equal(scRes3.status, 200);
        await waitFor(() => scState3.viewers.size === 1 && scState3.closeListeners.length === 1);
        const scReader3 = scRes3.body!.getReader();

        api.stop();
        await waitFor(() => third.state.stopped >= 1 && scState3.unwatched === 1 && scState3.viewers.size === 0 && scState3.closeListeners.length === 0);
        await assert.rejects(() => winReader3.read());
        await assert.rejects(() => scReader3.read());
      } finally {
        fakeScreencasts.delete(third.id);
        await tokens.setLiveView('svc-a', false);
        await fetch(`${base}/v1/sessions/${third.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${tokenA}` } });
      }
    });

    it('defaults liveView to false, supports opt-in create and toggle, and loads legacy tokens', async () => {
      const dir = join(run.path, 'legacy-tokens');
      await mkdir(dir, { recursive: true });
      const store = new TokenStore(dir);
      await store.load();
      await store.create('legacy');
      await store.create('viewer', undefined, { liveView: true });
      assert.equal(store.canViewLive('legacy'), false);
      assert.equal(store.canViewLive('viewer'), true);

      await store.setLiveView('legacy', true);
      assert.equal(store.canViewLive('legacy'), true);
      await store.setLiveView('legacy', false);
      assert.equal(store.canViewLive('legacy'), false);

      const sha256 = hashToken('bctl_old').toString('hex');
      await writeFile(join(dir, 'tokens.json'), JSON.stringify({
        version: 1,
        clients: [{ name: 'old-client', sha256, createdAt: '2026-01-01T00:00:00.000Z' }],
      }));
      const reloaded = new TokenStore(dir);
      await reloaded.load();
      assert.equal(reloaded.has('old-client'), true);
      assert.equal(reloaded.canViewLive('old-client'), false);
    });
  });

  describe('client takeover endpoints (/v1/sessions/:id/takeover* and /live/vnc)', () => {
    let tRun: Awaited<ReturnType<typeof runDirectory>>;
    let tRouter: HttpRouter;
    let tBase: string;
    let tWsBase: string;
    let tTokens: TokenStore;
    let tApi: SessionApiEndpoint;
    let tSessions: Map<string, Session>;
    let tHeld: Set<Session>;
    let tEndListeners: Array<(session: Session, reason: TakeoverEndReason) => void>;
    let tEndReasons: Array<{ sessionId: string; actor: string; reason: TakeoverEndReason }>;
    let vncServer: NetServer;
    let vncSocketPath: string;
    let tokOwner: string;
    let tokTakeoverOnly: string;
    let tokNoTakeover: string;
    let tokOther: string;

    before(async () => {
      tRun = await runDirectory();
      await mkdir(join(tRun.path, 'state'), { recursive: true });
      vncSocketPath = join(tRun.path, 'vnc.sock');
      vncServer = createNetServer((sock) => {
        sock.on('data', (chunk) => sock.write(chunk));
      });
      await new Promise<void>((resolve) => vncServer.listen(vncSocketPath, resolve));

      tTokens = new TokenStore(join(tRun.path, 'state'));
      await tTokens.load();
      tokOwner = await tTokens.create('tk-owner');
      await tTokens.setCdp('tk-owner', true);
      await tTokens.setTakeover('tk-owner', true);
      tokTakeoverOnly = await tTokens.create('tk-only');
      await tTokens.setTakeover('tk-only', true);
      tokNoTakeover = await tTokens.create('tk-no');
      await tTokens.setCdp('tk-no', true);
      tokOther = await tTokens.create('tk-other');
      await tTokens.setCdp('tk-other', true);
      await tTokens.setTakeover('tk-other', true);

      const tAudit = new AuditLog(join(tRun.path, 'state'));
      const tProfiles = new ProfileStore(join(tRun.path, 'state'));
      const tProviders = new Providers([], { onLeaseLost: () => undefined });
      const tRelay = new Relay('http://127.0.0.1:8790');
      tSessions = new Map();
      tHeld = new Set();
      tEndListeners = [];
      tEndReasons = [];
      const closeListeners: Array<(session: Session, reason: CloseReason) => void> = [];

      const closeSession = async (session: Session, reason: CloseReason) => {
        if (session.state === 'closed') return;
        session.state = 'closed';
        session.registration?.revoke();
        if (session.takeover) {
          await manager.releaseTakeover(session, session.takeover.by, 'session_closed');
        }
        tSessions.delete(session.id);
        for (const listener of closeListeners) listener(session, reason);
      };

      const manager = {
        onOpen: () => undefined,
        offOpen: () => undefined,
        onClose: (listener: (session: Session, reason: CloseReason) => void) => {
          closeListeners.push(listener);
        },
        onTakeoverEnd: (listener: (session: Session, reason: TakeoverEndReason) => void) => {
          tEndListeners.push(listener);
        },
        list: () => [...tSessions.values()],
        get: (id: string) => tSessions.get(id),
        touch: (session: Session) => {
          session.lastActivity = Date.now();
        },
        open: async (client: string, source: Source) => {
          const id = `s-${randomBytes(9).toString('base64url')}`;
          const browser = fakeBrowser();
          const session: Session = {
            id,
            client,
            purpose: 'agent',
            source,
            record: true,
            createdAt: Date.now(),
            lastActivity: Date.now(),
            state: 'ready',
            users: { index: 0, browserUid: 1000, sessionUid: 1001, gid: 1000 },
            workspace: { root: tRun.path, profile: tRun.path, browserHome: tRun.path, browserTemp: tRun.path, sessionHome: tRun.path, files: tRun.path, uploads: tRun.path, downloads: tRun.path },
            revision: undefined,
            browser: {
              cdp: browser.cdp,
              pid: 123,
              exit: async () => true,
              stop: async () => browser.close(),
              startVnc: async () => vncSocketPath,
              stopVnc: async () => undefined,
            } as Session['browser'],
            registration: undefined,
            closers: [],
            closed: Promise.resolve(),
          };
          session.registration = tRelay.register(new ManagedTarget(browser.cdp), () => {
            session.lastActivity = Date.now();
          });
          tSessions.set(id, session);
          return session;
        },
        startTakeover: async (session: Session, actor: string, credential: string) => {
          if (tHeld.has(session)) throw new BrowserctlError('conflict', 'a task run drives this session');
          session.takeover = { by: actor, credential, startedAt: Date.now(), vncSocket: vncSocketPath };
          return session.takeover;
        },
        releaseTakeover: async (session: Session, actor: string, reason: TakeoverEndReason) => {
          const active = session.takeover;
          session.takeover = undefined;
          if (!active) return false;
          tEndReasons.push({ sessionId: session.id, actor, reason });
          for (const listener of tEndListeners) listener(session, reason);
          return true;
        },
        close: closeSession,
        closeClient: async (client: string, reason: CloseReason) => {
          await Promise.all([...tSessions.values()].filter((s) => s.client === client).map((s) => closeSession(s, reason)));
        },
      } as unknown as SessionManager;

      tRouter = new HttpRouter();
      tApi = new SessionApiEndpoint({
        tokens: tTokens,
        sessions: manager,
        profiles: tProfiles,
        providers: tProviders,
        screencasts: { forSession: () => undefined } as unknown as Screencasts,
        audit: tAudit,
        publicBaseUrl: 'http://127.0.0.1:8790',
        takeoverDisconnectGraceMs: 60,
      });
      tRelay.mount(tRouter);
      tApi.mount(tRouter);
      const tPort = await tRouter.listen('127.0.0.1', 0);
      tBase = `http://127.0.0.1:${tPort}`;
      tWsBase = `ws://127.0.0.1:${tPort}`;
    });

    after(async () => {
      tApi.stop();
      await tRouter.close();
      await new Promise<void>((resolve) => vncServer.close(() => resolve()));
      await tRun.remove();
    });

    const openSession = async (token: string) => {
      const res = await fetch(`${tBase}/v1/sessions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ephemeral: true }),
      });
      assert.equal(res.status, 201);
      return (await res.json()) as { id: string; canTakeover: boolean; takeover: boolean; cdp_url: string };
    };

    const waitForUpgradeStatus = (path: string, headers: Record<string, string> = {}) =>
      new Promise<number>((resolve) => {
        const ws = new WebSocket(`${tWsBase}${path}`, { headers });
        ws.once('unexpected-response', (_req, res) => {
          ws.terminate();
          resolve(res.statusCode ?? 0);
        });
        ws.once('open', () => {
          ws.close();
          resolve(101);
        });
        ws.once('error', () => undefined);
      });

    const waitFor = async (predicate: () => boolean, timeoutMs = 2_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error('timed out waiting for condition');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };

    it('defaults takeover to false, keeps it independent of cdp/liveView, and loads legacy tokens', async () => {
      const dir = join(tRun.path, 'tk-legacy');
      await mkdir(dir, { recursive: true });
      const store = new TokenStore(dir);
      await store.load();
      await store.create('plain', undefined, { liveView: true });
      await store.setCdp('plain', true);
      assert.equal(store.canTakeover('plain'), false);
      assert.equal(store.canAccessCdp('plain'), true);
      assert.equal(store.canViewLive('plain'), true);
      await store.setTakeover('plain', true);
      assert.equal(store.canTakeover('plain'), true);
      await store.setTakeover('plain', false);
      assert.equal(store.canTakeover('plain'), false);

      const sha256 = hashToken('bctl_old_tk').toString('hex');
      await writeFile(join(dir, 'tokens.json'), JSON.stringify({
        version: 1,
        clients: [{ name: 'old-tk', sha256, createdAt: '2026-01-01T00:00:00.000Z' }],
      }));
      const reloaded = new TokenStore(dir);
      await reloaded.load();
      assert.equal(reloaded.canTakeover('old-tk'), false);
    });

    it('exposes canTakeover and enforces auth, ownership, method, and conflict semantics', async () => {
      const created = await openSession(tokOwner);
      assert.equal(created.canTakeover, true);
      assert.equal(created.takeover, false);
      const id = created.id;

      try {
        const listRes = await fetch(`${tBase}/v1/sessions`, { headers: { authorization: `Bearer ${tokOwner}` } });
        assert.equal(listRes.status, 200);
        const listed = (await listRes.json()) as { sessions: Array<{ id: string; canTakeover: boolean }> };
        assert.equal(listed.sessions.find((s) => s.id === id)?.canTakeover, true);

        // 401 unauthenticated
        assert.equal((await fetch(`${tBase}/v1/sessions/${id}/takeover`, { method: 'POST' })).status, 401);
        assert.equal(await waitForUpgradeStatus(`/v1/sessions/${id}/live/vnc`), 401);

        // 403 without takeover capability
        assert.equal((await fetch(`${tBase}/v1/sessions/${id}/takeover`, { method: 'POST', headers: { authorization: `Bearer ${tokNoTakeover}` } })).status, 403);
        assert.equal((await fetch(`${tBase}/v1/sessions/${id}/takeover/release`, { method: 'POST', headers: { authorization: `Bearer ${tokNoTakeover}` } })).status, 403);
        assert.equal(await waitForUpgradeStatus(`/v1/sessions/${id}/live/vnc`, { authorization: `Bearer ${tokNoTakeover}` }), 403);

        // 405 wrong method
        assert.equal((await fetch(`${tBase}/v1/sessions/${id}/takeover`, { method: 'GET', headers: { authorization: `Bearer ${tokOwner}` } })).status, 405);
        assert.equal((await fetch(`${tBase}/v1/sessions/${id}/takeover/release`, { method: 'GET', headers: { authorization: `Bearer ${tokOwner}` } })).status, 405);

        // 400 invalid session ID
        assert.equal((await fetch(`${tBase}/v1/sessions/bad/takeover`, { method: 'POST', headers: { authorization: `Bearer ${tokOwner}` } })).status, 400);
        assert.equal(await waitForUpgradeStatus('/v1/sessions/bad/live/vnc', { authorization: `Bearer ${tokOwner}` }), 400);

        // 404 cross-client isolation & unknown session
        assert.equal((await fetch(`${tBase}/v1/sessions/${id}/takeover`, { method: 'POST', headers: { authorization: `Bearer ${tokOther}` } })).status, 404);
        assert.equal((await fetch(`${tBase}/v1/sessions/${id}/takeover/release`, { method: 'POST', headers: { authorization: `Bearer ${tokOther}` } })).status, 404);
        assert.equal(await waitForUpgradeStatus(`/v1/sessions/${id}/live/vnc`, { authorization: `Bearer ${tokOther}` }), 404);
        assert.equal((await fetch(`${tBase}/v1/sessions/s-000000000000/takeover`, { method: 'POST', headers: { authorization: `Bearer ${tokOwner}` } })).status, 404);

        // 409 on WS when takeover is not active
        assert.equal(await waitForUpgradeStatus(`/v1/sessions/${id}/live/vnc`, { authorization: `Bearer ${tokOwner}` }), 409);

        // 200 idempotent release when not active
        const noopRelease = await fetch(`${tBase}/v1/sessions/${id}/takeover/release`, { method: 'POST', headers: { authorization: `Bearer ${tokOwner}` } });
        assert.equal(noopRelease.status, 200);
        assert.deepEqual(await noopRelease.json(), { session: id, takeover: false });

        // 409 when held by a task run
        const session = tSessions.get(id)!;
        tHeld.add(session);
        assert.equal((await fetch(`${tBase}/v1/sessions/${id}/takeover`, { method: 'POST', headers: { authorization: `Bearer ${tokOwner}` } })).status, 409);
        tHeld.delete(session);

        // 409 when already taken over by a dashboard operator
        session.takeover = { by: 'github:1', credential: 'a'.repeat(64), startedAt: Date.now(), vncSocket: vncSocketPath };
        assert.equal((await fetch(`${tBase}/v1/sessions/${id}/takeover`, { method: 'POST', headers: { authorization: `Bearer ${tokOwner}` } })).status, 409);
        assert.equal((await fetch(`${tBase}/v1/sessions/${id}/takeover/release`, { method: 'POST', headers: { authorization: `Bearer ${tokOwner}` } })).status, 409);
        assert.equal(await waitForUpgradeStatus(`/v1/sessions/${id}/live/vnc`, { authorization: `Bearer ${tokOwner}` }), 409);
        session.takeover = undefined;

        // 409 when browser does not support takeover
        const browserRecord = session.browser as unknown as Record<string, unknown>;
        const origStartVnc = browserRecord.startVnc;
        delete browserRecord.startVnc;
        const checkRes = await fetch(`${tBase}/v1/sessions/${id}`, { headers: { authorization: `Bearer ${tokOwner}` } });
        assert.equal(((await checkRes.json()) as { canTakeover: boolean }).canTakeover, false);
        assert.equal((await fetch(`${tBase}/v1/sessions/${id}/takeover`, { method: 'POST', headers: { authorization: `Bearer ${tokOwner}` } })).status, 409);
        browserRecord.startVnc = origStartVnc;

        // takeover-only token without cdp still gets 403 on POST /v1/sessions
        assert.equal((await fetch(`${tBase}/v1/sessions`, { headers: { authorization: `Bearer ${tokTakeoverOnly}` } })).status, 403);
      } finally {
        await fetch(`${tBase}/v1/sessions/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${tokOwner}` } });
      }
    });

    it('bridges WS /live/vnc, gates CDP while active, tears down on release/revoke, and auto-releases after disconnect grace', async () => {
      const created = await openSession(tokOwner);
      const id = created.id;
      const session = tSessions.get(id)!;
      tEndReasons.length = 0;

      try {
        const startRes = await fetch(`${tBase}/v1/sessions/${id}/takeover`, { method: 'POST', headers: { authorization: `Bearer ${tokOwner}` } });
        assert.equal(startRes.status, 200);
        assert.deepEqual(await startRes.json(), { session: id, takeover: true });

        // Leased CDP is blocked while takeover is active.
        const cdpBlocked = await fetch(`${tBase}${new URL(created.cdp_url).pathname}/json/version`);
        assert.equal(cdpBlocked.status, 409);

        // Connect VNC WebSocket and verify bidirectional echo.
        const ws1 = new WebSocket(`${tWsBase}/v1/sessions/${id}/live/vnc`, { headers: { authorization: `Bearer ${tokOwner}` } });
        await new Promise<void>((resolve, reject) => {
          ws1.once('open', resolve);
          ws1.once('error', reject);
        });
        const echoed = await new Promise<Buffer>((resolve) => {
          ws1.once('message', (data) => resolve(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)));
          ws1.send(Buffer.from('RFB 003.008\n'));
        });
        assert.equal(echoed.toString('utf8'), 'RFB 003.008\n');

        // Reconnect before grace period expires keeps takeover active.
        const closed1 = new Promise<void>((resolve) => ws1.once('close', () => resolve()));
        ws1.close();
        await closed1;

        const ws2 = new WebSocket(`${tWsBase}/v1/sessions/${id}/live/vnc`, { headers: { authorization: `Bearer ${tokOwner}` } });
        await new Promise<void>((resolve, reject) => {
          ws2.once('open', resolve);
          ws2.once('error', reject);
        });
        assert.ok(session.takeover);

        // Explicit release closes active WS immediately and restores CDP.
        const closed2 = new Promise<void>((resolve) => ws2.once('close', () => resolve()));
        const relRes = await fetch(`${tBase}/v1/sessions/${id}/takeover/release`, { method: 'POST', headers: { authorization: `Bearer ${tokOwner}` } });
        assert.equal(relRes.status, 200);
        assert.deepEqual(await relRes.json(), { session: id, takeover: false });
        await closed2;
        const cdpResumed = await fetch(`${tBase}${new URL(created.cdp_url).pathname}/json/version`);
        assert.equal(cdpResumed.status, 200);

        // Start again and verify disconnect grace-period auto-release.
        assert.equal((await fetch(`${tBase}/v1/sessions/${id}/takeover`, { method: 'POST', headers: { authorization: `Bearer ${tokOwner}` } })).status, 200);
        const ws3 = new WebSocket(`${tWsBase}/v1/sessions/${id}/live/vnc`, { headers: { authorization: `Bearer ${tokOwner}` } });
        await new Promise<void>((resolve, reject) => {
          ws3.once('open', resolve);
          ws3.once('error', reject);
        });
        const closed3 = new Promise<void>((resolve) => ws3.once('close', () => resolve()));
        ws3.close();
        await closed3;
        await waitFor(() => session.takeover === undefined);
        assert.equal(tEndReasons.at(-1)?.reason, 'disconnected');

        // Start again and verify closeClientTakeover tears down WS and releases takeover.
        assert.equal((await fetch(`${tBase}/v1/sessions/${id}/takeover`, { method: 'POST', headers: { authorization: `Bearer ${tokOwner}` } })).status, 200);
        const ws4 = new WebSocket(`${tWsBase}/v1/sessions/${id}/live/vnc`, { headers: { authorization: `Bearer ${tokOwner}` } });
        await new Promise<void>((resolve, reject) => {
          ws4.once('open', resolve);
          ws4.once('error', reject);
        });
        const closed4 = new Promise<void>((resolve) => ws4.once('close', () => resolve()));
        await tApi.closeClientTakeover('tk-owner');
        await closed4;
        assert.equal(session.takeover, undefined);
      } finally {
        await fetch(`${tBase}/v1/sessions/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${tokOwner}` } });
      }
    });
  });
});
