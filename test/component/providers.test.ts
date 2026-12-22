import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { trace } from '@opentelemetry/api';
import { WebSocket, WebSocketServer } from 'ws';
import { AuditLog } from '../../src/audit.ts';
import { Relay } from '../../src/browser/relay.ts';
import type { LeaseProviderConfig } from '../../src/config/schema.ts';
import { ProfileStore } from '../../src/profiles/store.ts';
import { ExternalTarget, Providers } from '../../src/providers/external.ts';
import { LeaseClient } from '../../src/providers/lease-client.ts';
import { SessionManager, type Session } from '../../src/sessions/manager.ts';
import { workspacePaths } from '../../src/sessions/workspace.ts';
import { fakeProvider, type FakeProvider } from '../support/fake-provider.ts';
import { eventually } from '../support/processes.ts';
import { runDirectory } from '../support/server.ts';
import { assertCataloged, memoryTelemetry, type MemoryTelemetry } from '../support/telemetry.ts';

/** Wait until a still-held lease has sent three more heartbeats: long enough for any stopped one to have shown. */
async function threeBeatsOf(provider: FakeProvider, lease: string): Promise<void> {
  const beats = () => provider.requests.filter((request) => request.path === `/leases/${lease}/heartbeat`).length;
  const start = beats();
  await eventually(() => beats() >= start + 3);
}

function session(id: string, slot?: number): Session {
  return { id, client: 'agent-a', source: { kind: 'provider', provider: 'fake', ...(slot !== undefined && { slot }) } } as unknown as Session;
}

describe('external provider lease client', () => {
  let run: Awaited<ReturnType<typeof runDirectory>>;
  let provider: FakeProvider;
  let config: LeaseProviderConfig;
  let telemetry: MemoryTelemetry;
  const lost: string[] = [];
  let providers: Providers;

  before(async () => {
    telemetry = memoryTelemetry();
    run = await runDirectory();
    provider = await fakeProvider();
    const tokenFile = join(run.path, 'provider-token');
    await writeFile(tokenFile, `${provider.token}\n`, { mode: 0o600 });
    config = { name: 'fake', leaseUrl: provider.url, cdpHost: '127.0.0.1', tokenFile };
    providers = new Providers([config], { heartbeatMs: 20, onLeaseLost: (lostSession) => lost.push(lostSession.id) });
  });

  after(async () => {
    await provider.close();
    await run.remove();
    await telemetry.restore();
  });

  it('leases, starts, heartbeats, and releases a browser for a session', async () => {
    const { browser, target } = await providers.opener(session('s-one', 2));
    assert.deepEqual(provider.requests.slice(0, 2).map((request) => [request.method, request.path]), [['POST', '/leases'], ['POST', '/leases/lease-1/ensure']]);
    assert.deepEqual(provider.requests[0]!.body, { owner: 'browserctl agent-a s-one', slot: 2 });
    assert.ok(provider.requests.every((request) => request.authorization === `Bearer ${provider.token}`));
    assert.equal((await target!.version()).Browser, 'FakeChrome/1');
    await eventually(() => provider.requests.filter((request) => request.path === '/leases/lease-1/heartbeat').length >= 2);

    await providers.poll();
    assert.deepEqual(providers.states()[0]!.slots.map((slot) => [slot.slot, slot.own]), [[2, true]]);

    const clock = await providers.opener(session('s-clock'));
    await browser.stop();
    assert.deepEqual([...provider.leases.keys()], ['lease-2']);
    const count = provider.requests.filter((request) => request.path.startsWith('/leases/lease-1')).length;
    await threeBeatsOf(provider, 'lease-2');
    assert.equal(provider.requests.filter((request) => request.path.startsWith('/leases/lease-1')).length, count, 'no heartbeat after release');
    await clock.browser.stop();
    assert.equal(provider.leases.size, 0);
  });

  it('reports a full provider as a capacity error', async () => {
    provider.full = true;
    try {
      await assert.rejects(providers.opener(session('s-full')), { errorClass: 'capacity', message: 'every browser of provider fake is leased' });
    } finally {
      provider.full = false;
    }
  });

  it('reports a refused token and an unreachable provider as provider errors', async () => {
    const wrong = join(run.path, 'wrong-token');
    await writeFile(wrong, 'b'.repeat(64), { mode: 0o600 });
    const refused = new Providers([{ ...config, tokenFile: wrong }], { onLeaseLost: () => undefined });
    await assert.rejects(refused.opener(session('s-401')), { errorClass: 'provider_unauthorized' });
    const gone = new Providers([{ ...config, leaseUrl: 'http://127.0.0.1:1' }], { onLeaseLost: () => undefined });
    await assert.rejects(gone.opener(session('s-gone')), { errorClass: 'provider_unreachable' });
    await gone.poll();
    assert.deepEqual([gone.states()[0]!.reachable, gone.states()[0]!.error], [false, 'provider_unreachable']);
  });

  it('ends the session when the provider loses its lease', async () => {
    const { browser } = await providers.opener(session('s-lost'));
    const [id] = [...provider.leases.keys()];
    const clock = await providers.opener(session('s-clock'));
    const clockLease = [...provider.leases.keys()].find((lease) => lease !== id)!;
    provider.leases.delete(id!);
    await eventually(() => lost.includes('s-lost'));
    const mine = () => provider.requests.filter((request) => request.path.startsWith(`/leases/${id}`));
    const count = mine().length;
    await threeBeatsOf(provider, clockLease);
    await browser.stop();
    assert.equal(mine().length, count, 'no heartbeat or release after the lease is lost');
    await clock.browser.stop();
  });

  it('ends the session once heartbeats have failed past the provider\'s lease expiry', async () => {
    const expiring = new Providers([config], { heartbeatMs: 20, leaseExpiryMs: 200, onLeaseLost: (lostSession) => lost.push(lostSession.id) });
    const { browser } = await expiring.opener(session('s-expired'));
    const token = provider.token;
    provider.token = 'c'.repeat(64);
    const started = Date.now();
    try {
      await eventually(() => lost.includes('s-expired'));
      assert.ok(Date.now() - started >= 200, 'not before the expiry');
    } finally {
      provider.token = token;
    }
    await browser.stop();
    // The fake provider never expires leases itself.
    provider.leases.clear();
  });

  it('lists other owners\' browsers for read-only watching', async () => {
    provider.others = [{ slot: 3, owner: 'codex' }];
    try {
      await providers.poll();
      assert.deepEqual(providers.states()[0]!.slots.map((slot) => [slot.slot, slot.owner, slot.own]), [[3, 'codex', false]]);
      assert.ok(providers.watchTarget('fake', 3));
      assert.equal(providers.watchTarget('fake', 4), undefined);
    } finally {
      provider.others = [];
    }
  });

  it('recognizes managed runtime only when opted in, advertised, and compatible', async () => {
    const runtime = { platform: `${process.platform}-${process.arch}`, chromeMajor: 158 };
    const opted = new Providers([{ name: 'fake', leaseUrl: provider.url, tokenFile: config.tokenFile, managedRuntime: true }], {
      runtime,
      onLeaseLost: () => undefined,
    });
    const wrongMajor = new Providers([{ name: 'fake', leaseUrl: provider.url, tokenFile: config.tokenFile, managedRuntime: true }], {
      runtime: { ...runtime, chromeMajor: 157 },
      onLeaseLost: () => undefined,
    });
    const capabilities = {
      version: 1 as const,
      platform: runtime.platform,
      chromeMajor: 158,
      views: ['screencast' as const, 'window' as const],
      signIn: 'vnc' as const,
      recording: 'mp4' as const,
    };
    try {
      provider.inventory = { sources: ['ephemeral', 'profile'], profiles: [], managedRuntime: capabilities };
      await providers.poll();
      assert.equal(providers.managedRuntime('fake'), undefined);
      assert.equal(providers.managedRuntimeState('fake'), null);

      await opted.poll();
      assert.deepEqual(opted.managedRuntime('fake'), capabilities);
      assert.equal(opted.managedRuntimeState('fake'), 'ready');

      await wrongMajor.poll();
      assert.equal(wrongMajor.managedRuntime('fake'), undefined);
      assert.equal(wrongMajor.managedRuntimeState('fake'), 'incompatible');
    } finally {
      provider.inventory = undefined;
      await providers.poll();
    }
  });

  it('forwards relay clients to the provider browser\'s debugging WebSocket', async () => {
    const { browser, target } = await providers.opener(session('s-relay'));
    const front = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => front.once('listening', resolve));
    let traffic = 0;
    front.on('connection', (socket) => target!.serve(socket, () => (traffic += 1)));
    const client = new WebSocket(`ws://127.0.0.1:${(front.address() as { port: number }).port}`);
    await new Promise((resolve) => client.once('open', resolve));
    const reply = new Promise<{ text: string; isBinary: boolean }>((resolve) => client.once('message', (raw, isBinary) => resolve({ text: raw.toString(), isBinary })));
    client.send('{"id":1,"method":"Browser.getVersion"}');
    assert.deepEqual(await reply, { text: '{"id":1,"method":"Browser.getVersion"}', isBinary: false }, 'text frames stay text, even when sent before the upstream opened');
    assert.equal(traffic, 1);
    client.close();
    front.close();
    await browser.stop();

    const recorded = await telemetry.collect();
    assert.ok(recorded.spans.some((span) => span.name === 'browserctl.lease.request'));
    assert.ok(recorded.logs.some((record) => record.body === 'browserctl.lease.failed'));
    assertCataloged(recorded);
  });

  it('opens an advertised profile only through its authenticated lease and never offers it for watching', async () => {
    const source = { type: 'profile', name: 'work' } as const;
    const requested = session('s-profile', 4);
    if (requested.source.kind !== 'provider') throw new Error('test needs a provider source');
    requested.source.browserSource = source;
    const before = provider.requests.filter((request) => request.path === '/leases').length;
    await providers.poll();
    await assert.rejects(providers.opener(requested), { errorClass: 'invalid_request' });
    assert.equal(provider.requests.filter((request) => request.path === '/leases').length, before);
    provider.inventory = { sources: ['profile'], profiles: ['work'] };
    try {
      await providers.poll();
      assert.deepEqual(providers.inventory('fake'), provider.inventory);
      requested.source.browserSource = { type: 'profile', name: 'missing' };
      await assert.rejects(providers.opener(requested), { errorClass: 'not_found' });
      requested.source.browserSource = source;
      const { browser, target } = await providers.opener(requested);
      try {
        const granted = provider.requests.filter((request) => request.path === '/leases').at(-1)!;
        assert.deepEqual(granted.body.source, source);
        const [lease] = [...provider.leases.keys()];
        const version = `/leases/${lease}/cdp/json/version`;
        assert.deepEqual(await target!.version(), { Browser: 'FakeChrome/1' });
        assert.ok(provider.requests.some((request) => request.path === version && request.authorization === `Bearer ${provider.token}`));
        assert.equal((await fetch(`${provider.url}${version}`)).status, 401);
        await providers.poll();
        assert.equal(providers.watchTarget('fake', 4), undefined);
        const front = new WebSocketServer({ port: 0, host: '127.0.0.1' });
        await new Promise((resolve) => front.once('listening', resolve));
        front.on('connection', (socket) => target!.serve(socket, () => undefined));
        const downstream = new WebSocket(`ws://127.0.0.1:${(front.address() as { port: number }).port}`);
        try {
          await new Promise<void>((resolve, reject) => { downstream.once('open', resolve); downstream.once('error', reject); });
          const reply = new Promise<string>((resolve, reject) => {
            downstream.once('message', (data) => resolve(data.toString()));
            downstream.once('close', () => reject(new Error('lease relay closed')));
          });
          downstream.send('private');
          assert.equal(await reply, 'private');
        } finally {
          downstream.terminate();
          front.close();
        }
      } finally {
        await browser.stop();
      }
      assert.equal(provider.leases.size, 0);
    } finally {
      delete provider.inventory;
      await providers.poll();
    }
  });

  it('classifies provider HTTP 504 and request deadline expiry as timeout and honors caller abort', async () => {
    let mode: '504' | 'hang' | 'stall-body' = '504';
    const openResponses: Array<() => void> = [];
    const sha = 'a'.repeat(64);
    const slow = createServer((request, response) => {
      if (mode === '504') {
        response.writeHead(504, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'machine wake timed out' }));
        return;
      }
      if (mode === 'stall-body') {
        const headers: Record<string, string> = request.url?.endsWith('/save')
          ? { 'content-type': 'application/gzip', 'x-revision-sha256': sha }
          : { 'content-type': 'application/json' };
        response.writeHead(200, headers);
        response.flushHeaders();
        openResponses.push(() => {
          if (!response.destroyed) response.destroy();
        });
        return;
      }
      openResponses.push(() => {
        if (!response.destroyed) response.destroy();
      });
    });
    await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve));
    const slowUrl = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`;
    try {
      const client = new LeaseClient(
        { name: 'slow', leaseUrl: slowUrl, tokenFile: config.tokenFile, managedRuntime: true },
        fetch,
        { requestTimeoutMs: 120, managedLeaseTimeoutMs: 150 },
      );

      await assert.rejects(
        () => client.leaseManaged('owner-504', 'agent', { type: 'ephemeral' }),
        { errorClass: 'timeout', message: 'provider slow timed out during lease' },
      );
      await assert.rejects(
        () => client.hasRevision(sha),
        { errorClass: 'timeout', message: 'provider slow timed out during revision_check' },
      );
      await assert.rejects(
        () => client.putRevision(sha, Buffer.from('archive')),
        { errorClass: 'timeout', message: 'provider slow timed out during revision_upload' },
      );

      mode = 'hang';
      await assert.rejects(
        () => client.leaseManaged('owner-hang', 'agent', { type: 'ephemeral' }),
        { errorClass: 'timeout', message: 'provider slow timed out during lease' },
      );

      mode = 'stall-body';
      await assert.rejects(
        () => client.leaseManaged('owner-stall-body', 'agent', { type: 'ephemeral' }),
        { errorClass: 'timeout', message: 'provider slow timed out during lease' },
      );
      await assert.rejects(
        () => client.saveSignIn('lease-1', 120),
        { errorClass: 'timeout', message: 'provider slow timed out during save' },
      );

      mode = 'hang';
      const abort = new AbortController();
      const pending = client.leaseManaged('owner-abort', 'agent', { type: 'ephemeral' }, undefined, abort.signal);
      abort.abort();
      await assert.rejects(
        () => pending,
        { errorClass: 'browser_failed', message: 'the session request was canceled' },
      );

      const target = new ExternalTarget(
        () => ({ base: new URL(`${slowUrl}/leases/l-1/cdp/`), headers: { authorization: `Bearer ${provider.token}` } }),
        { versionTimeoutMs: 120 },
      );
      mode = '504';
      await assert.rejects(() => target.version(), { errorClass: 'timeout', message: 'the provider browser timed out' });
      mode = 'stall-body';
      await assert.rejects(() => target.version(), { errorClass: 'timeout', message: 'the provider browser timed out' });
      mode = 'hang';
      const versionAbort = new AbortController();
      const pendingVersion = target.version(versionAbort.signal);
      versionAbort.abort();
      await assert.rejects(() => pendingVersion, { errorClass: 'browser_failed', message: 'the session request was canceled' });

      const recorded = await telemetry.collect();
      for (const operation of ['lease', 'revision_check', 'revision_upload', 'save']) {
        assert.ok(
          recorded.spans.some(
            (span) =>
              span.name === 'browserctl.lease.request'
              && span.attributes['browserctl.provider'] === 'slow'
              && span.attributes['browserctl.lease.operation'] === operation
              && span.attributes['error.type'] === 'timeout',
          ),
          `expected timeout error.type on browserctl.lease.request span for ${operation}`,
        );
      }
      assertCataloged(recorded);
    } finally {
      for (const close of openResponses) close();
      await new Promise<void>((resolve) => {
        slow.close(() => resolve());
        slow.closeAllConnections();
      });
    }
  });

  it('forwards caller AbortSignal from SessionManager.open to non-existing external providers', async () => {
    const relay = new Relay('http://127.0.0.1:8792');
    const manager = new SessionManager({
      workDirectory: run.path,
      path: process.env.PATH ?? '/usr/bin:/bin',
      sessionLimit: 2,
      idleSeconds: 60,
      lifetimeSeconds: 300,
      internalBase: () => 'http://127.0.0.1:8792',
      relay,
      profiles: new ProfileStore(run.path),
      audit: new AuditLog(run.path),
    });
    manager.workspaceCreator = async (workDirectory, sessionId) => {
      const paths = workspacePaths(workDirectory, sessionId);
      await mkdir(paths.root, { recursive: true });
      return paths;
    };
    let receivedSignal: AbortSignal | undefined;
    manager.externalOpener = async (_session, signal) => {
      receivedSignal = signal;
      await new Promise<void>((_resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error('already aborted'));
          return;
        }
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      throw new Error('unreachable');
    };
    const abort = new AbortController();
    const pending = manager.open('agent-a', { kind: 'ephemeral', runtime: 'pool' }, 'agent', abort.signal);
    await eventually(() => receivedSignal !== undefined);
    assert.equal(receivedSignal, abort.signal);
    abort.abort();
    await assert.rejects(() => pending, /aborted/);
    assert.equal(manager.list().length, 0);
  });

  it('detaches background lease heartbeats from the opening request trace context', async () => {
    const beforeCount = (await telemetry.collect()).spans.length;
    const openTraceId = await trace
      .getTracer('browserctl')
      .startActiveSpan('browserctl.session.open', { attributes: { 'browserctl.session.source': 'provider' } }, async (parentSpan) => {
        const traceId = parentSpan.spanContext().traceId;
        try {
          const { browser } = await providers.opener(session('s-detached-beat'));
          try {
            await eventually(async () =>
              (await telemetry.collect()).spans
                .slice(beforeCount)
                .some(
                  (span) =>
                    span.name === 'browserctl.lease.request'
                    && span.attributes['browserctl.provider'] === 'fake'
                    && span.attributes['browserctl.lease.operation'] === 'heartbeat',
                ),
            );
          } finally {
            await browser.stop();
          }
          return traceId;
        } finally {
          parentSpan.end();
        }
      });

    const newSpans = (await telemetry.collect()).spans.slice(beforeCount);
    const leaseSpan = newSpans.find(
      (span) =>
        span.name === 'browserctl.lease.request'
        && span.attributes['browserctl.provider'] === 'fake'
        && span.attributes['browserctl.lease.operation'] === 'lease',
    );
    const heartbeatSpans = newSpans.filter(
      (span) =>
        span.name === 'browserctl.lease.request'
        && span.attributes['browserctl.provider'] === 'fake'
        && span.attributes['browserctl.lease.operation'] === 'heartbeat',
    );
    assert.ok(leaseSpan, 'expected a lease span');
    assert.equal(leaseSpan.traceId, openTraceId, 'lease span inherits the opening request trace');
    assert.ok(heartbeatSpans.length >= 1, 'expected at least one heartbeat span');
    for (const beat of heartbeatSpans) {
      assert.notEqual(beat.traceId, openTraceId, 'heartbeat span must not inherit the opening trace');
      assert.equal(beat.parentSpanId, undefined, 'heartbeat span must start a root trace');
    }

    const runtime = { platform: `${process.platform}-${process.arch}`, chromeMajor: 158 };
    const managedProviders = new Providers(
      [{ name: 'fake-managed', leaseUrl: provider.url, tokenFile: config.tokenFile, managedRuntime: true }],
      { heartbeatMs: 20, runtime, onLeaseLost: () => undefined },
    );
    provider.inventory = {
      sources: ['ephemeral', 'profile'],
      profiles: [],
      managedRuntime: {
        version: 1,
        platform: runtime.platform,
        chromeMajor: 158,
        views: ['screencast', 'window'],
        signIn: 'vnc',
        recording: 'mp4',
      },
    };
    try {
      await managedProviders.poll();
      const managedBeforeCount = (await telemetry.collect()).spans.length;
      const managedSession = {
        id: 's-detached-managed',
        client: 'agent-a',
        purpose: 'agent',
        source: { kind: 'ephemeral', runtime: 'fake-managed' },
      } as unknown as Session;
      const managedTraceId = await trace
        .getTracer('browserctl')
        .startActiveSpan('browserctl.session.open', { attributes: { 'browserctl.session.source': 'ephemeral' } }, async (parentSpan) => {
          const traceId = parentSpan.spanContext().traceId;
          try {
            const { browser } = await managedProviders.opener(managedSession);
            try {
              await eventually(async () =>
                (await telemetry.collect()).spans
                  .slice(managedBeforeCount)
                  .some(
                    (span) =>
                      span.name === 'browserctl.lease.request'
                      && span.attributes['browserctl.provider'] === 'fake-managed'
                      && span.attributes['browserctl.lease.operation'] === 'heartbeat',
                  ),
              );
            } finally {
              await browser.stop();
            }
            return traceId;
          } finally {
            parentSpan.end();
          }
        });

      const managedNewSpans = (await telemetry.collect()).spans.slice(managedBeforeCount);
      const managedLease = managedNewSpans.find(
        (span) =>
          span.name === 'browserctl.lease.request'
          && span.attributes['browserctl.provider'] === 'fake-managed'
          && span.attributes['browserctl.lease.operation'] === 'lease',
      );
      const managedBeats = managedNewSpans.filter(
        (span) =>
          span.name === 'browserctl.lease.request'
          && span.attributes['browserctl.provider'] === 'fake-managed'
          && span.attributes['browserctl.lease.operation'] === 'heartbeat',
      );
      assert.ok(managedLease, 'expected a managed lease span');
      assert.equal(managedLease.traceId, managedTraceId);
      assert.ok(managedBeats.length >= 1, 'expected at least one managed heartbeat span');
      for (const beat of managedBeats) {
        assert.notEqual(beat.traceId, managedTraceId);
        assert.equal(beat.parentSpanId, undefined);
      }
      assertCataloged(await telemetry.collect());
    } finally {
      delete provider.inventory;
      await providers.poll();
    }
  });

  it('detaches managed browser exit and open listeners from the opening request trace context', async () => {
    const relay = new Relay('http://127.0.0.1:8792');
    const manager = new SessionManager({
      workDirectory: run.path,
      path: process.env.PATH ?? '/usr/bin:/bin',
      sessionLimit: 2,
      idleSeconds: 60,
      lifetimeSeconds: 300,
      internalBase: () => 'http://127.0.0.1:8792',
      relay,
      profiles: new ProfileStore(run.path),
      audit: new AuditLog(run.path),
    });
    manager.workspaceCreator = async (workDirectory, sessionId) => {
      const paths = workspacePaths(workDirectory, sessionId);
      await mkdir(paths.root, { recursive: true });
      return paths;
    };
    let resolveExit!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    manager.agentDisplayOpener = async () => ({
      cdp: {
        send: async () => ({}),
        on: () => undefined,
        off: () => undefined,
        close: async () => undefined,
      } as unknown as NonNullable<Session['browser']>['cdp'],
      pid: undefined,
      exited,
      exit: async () => true,
      stop: async () => undefined,
    });
    let openListenerActiveSpan: unknown = 'not-called';
    manager.onOpen(() => {
      openListenerActiveSpan = trace.getActiveSpan();
    });

    const beforeCount = (await telemetry.collect()).spans.length;
    const opened = await manager.open('agent-a', { kind: 'ephemeral' }, 'agent');
    assert.equal(openListenerActiveSpan, undefined, 'onOpen listeners must run detached from browserctl.session.open');
    resolveExit();
    await opened.closed;

    const recorded = await telemetry.collect();
    const newSpans = recorded.spans.slice(beforeCount);
    const openSpan = newSpans.find(
      (span) => span.name === 'browserctl.session.open' && span.attributes['browserctl.session.id'] === opened.id,
    );
    const closeSpan = newSpans.find(
      (span) =>
        span.name === 'browserctl.session.close'
        && span.attributes['browserctl.session.id'] === opened.id
        && span.attributes['browserctl.session.close_reason'] === 'browser_exited',
    );
    assert.ok(openSpan, 'expected browserctl.session.open span');
    assert.ok(closeSpan, 'expected browserctl.session.close span on browser exit');
    assert.notEqual(closeSpan.traceId, openSpan.traceId, 'browser_exited close must not inherit the opening trace');
    assert.equal(closeSpan.parentSpanId, undefined, 'browser_exited close must start a root trace');
    assertCataloged(recorded);
  });
});
