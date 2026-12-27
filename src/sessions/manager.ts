// Sessions: one browser held for one client, from a profile copy, an empty profile, or an external provider, until
// it is closed, idles out, outlives its maximum lifetime, or the server shuts down.

import { randomBytes } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { context, ROOT_CONTEXT } from '@opentelemetry/api';
import type { AuditLog } from '../audit.ts';
import { launchChrome, type ChromeProcess } from '../browser/chrome.ts';
import type { CdpConnection } from '../browser/cdp.ts';
import { isTakeoverBrowser } from '../browser/display.ts';
import { LoopbackProxy, type LoopbackProxyConfig } from '../browser/loopback-proxy.ts';
import { ManagedTarget, type Registration, type Relay, type RelayTarget } from '../browser/relay.ts';
import { BrowserctlError } from '../errors.ts';
import { unpackRevision } from '../profiles/archive.ts';
import type { ProfileStore, Revision } from '../profiles/store.ts';
import { chownTree } from '../profiles/copy.ts';
import { emitEvent, inSpan, instrument } from '../telemetry/signals.ts';
import { Slots, type SlotCapacity } from './slots.ts';
import { UserPool, killUserProcesses, type UserPair } from './users.ts';
import { createWorkspace, removeWorkspace, type Workspace } from './workspace.ts';
import type { BrowserSource } from '../providers/sources.ts';

export type Source =
  | { kind: 'profile'; profile: string; runtime?: string; slot?: number }
  | { kind: 'ephemeral'; runtime?: string; slot?: number }
  | { kind: 'provider'; provider: string; slot?: number; browserSource?: BrowserSource };
export type Purpose = 'agent' | 'check' | 'sign_in' | 'provider_lease';
export type CloseReason = 'closed' | 'idle' | 'lifetime' | 'shutdown' | 'revoked' | 'browser_exited' | 'lease_lost' | 'failed';
export type SourceLabel = 'profile' | 'ephemeral' | 'provider' | 'sign_in' | 'check';
export type TakeoverEndReason = 'released' | 'sign_out' | 'session_closed' | 'disconnected';

export interface SessionTakeover {
  by: string;
  credential: string;
  startedAt: number;
  vncSocket: string;
}

export const QUEUE_TIMEOUT_MS = 60_000;
const EXIT_TIMEOUT_MS = 5_000;
const SWEEP_INTERVAL_MS = 5_000;
export const WINDOW = { width: 1280, height: 800 };

/** Work a session holds that must stop before its browser and directories go, such as a worker or a lease. */
export type Closer = (reason: CloseReason) => Promise<void>;

/** A browser a session drives, behind the relay for agent and check sessions. */
export interface SessionBrowser {
  /** The server's own CDP connection, when it has one. */
  cdp: CdpConnection | undefined;
  /** The browser's main process, for a managed browser. */
  pid: number | undefined;
  /** Resolves if a managed browser process exits. */
  exited?: Promise<void>;
  /** Ask the browser to exit cleanly, flushing its profile; resolves whether it exited in time. */
  exit(timeoutMs: number): Promise<boolean>;
  /** For remote managed-runtime sign-in sessions: exit cleanly and return the saved profile archive. */
  saveArchive?(timeoutMs: number): Promise<{ archive: Buffer; sha256: string }>;
  /** Stop the browser for good. */
  stop(): Promise<void>;
}

export interface Session {
  id: string;
  client: string;
  purpose: Purpose;
  source: Source;
  record: boolean;
  createdAt: number;
  lastActivity: number;
  state: 'starting' | 'ready' | 'saving' | 'closing' | 'closed';
  users: UserPair;
  workspace: Workspace;
  /** The profile revision a profile session started from. */
  revision: string | undefined;
  browser: SessionBrowser | undefined;
  registration: Registration | undefined;
  loopbackProxy?: LoopbackProxy;
  takeover?: SessionTakeover;
  closers: Closer[];
  closed: Promise<void>;
}

export function sourceLabel(session: Pick<Session, 'purpose' | 'source'>): SourceLabel {
  if (session.purpose === 'sign_in') return 'sign_in';
  if (session.purpose === 'check') return 'check';
  return session.source.kind;
}

export function sessionProvider(source: Source): string | undefined {
  return source.kind === 'provider' ? source.provider : source.runtime;
}

export function isPrivateProviderSession(session: Pick<Session, 'purpose' | 'source'>): boolean {
  return session.purpose === 'provider_lease' || (session.source.kind === 'provider' && session.source.browserSource !== undefined);
}

export function isExistingBrowser(source: Source): boolean {
  return source.kind === 'provider' && source.browserSource?.type === 'existing';
}

export interface ManagerOptions {
  workDirectory: string;
  path: string;
  sessionLimit: number;
  idleSeconds: number;
  lifetimeSeconds: number;
  /** The HTTP base workers and task runs reach the relay on. */
  internalBase: () => string;
  relay: Relay;
  profiles: ProfileStore;
  audit: AuditLog;
  loopbackProxy?: LoopbackProxyConfig;
  extraCaCertFile?: string;
  queueTimeoutMs?: number;
}

/** How an external provider session gets its browser; the provider client supplies it. */
export type ExternalOpener = (session: Session, signal?: AbortSignal) => Promise<{ browser: SessionBrowser; target: RelayTarget | undefined }>;

/** Starts a browser on a private display. */
export type DisplayOpener = (session: Session) => Promise<SessionBrowser>;

export class SessionManager {
  readonly #options: ManagerOptions;
  readonly #sessions = new Map<string, Session>();
  readonly #slots: Slots;
  readonly #users = new UserPool();
  readonly #resolvers = new Map<Session, () => void>();
  /** Frees a managed session's place under the limit once its browser has stopped. */
  readonly #releases = new Map<Session, () => void>();
  /** Close reasons that arrived while a session was starting or saving; it closes once that settles. */
  readonly #pendingCloses = new Map<Session, CloseReason>();
  readonly #pendingAttachments = new Map<Session, AbortController>();
  /** Sessions a task run drives, which the idle sweep leaves open. */
  readonly #held = new Set<Session>();
  readonly #startingTakeover = new Map<Session, Promise<SessionTakeover>>();
  readonly #openListeners: Array<(session: Session) => void> = [];
  readonly #closeListeners: Array<(session: Session, reason: CloseReason) => void> = [];
  readonly #takeoverEndListeners: Array<(session: Session, reason: TakeoverEndReason) => void> = [];
  #sweeper: NodeJS.Timeout | undefined;
  #stopping = false;
  externalOpener: ExternalOpener | undefined;
  displayOpener: DisplayOpener | undefined;
  agentDisplayOpener: DisplayOpener | undefined;

  /** Overrides session workspace creation in component tests running without root chown privileges. */
  workspaceCreator: typeof createWorkspace = createWorkspace;

  constructor(options: ManagerOptions) {
    this.#options = options;
    this.#slots = new Slots(options.sessionLimit);
  }

  start(): void {
    this.#sweeper = setInterval(() => void this.sweep(Date.now()), SWEEP_INTERVAL_MS);
    this.#sweeper.unref();
  }

  onOpen(listener: (session: Session) => void): void {
    this.#openListeners.push(listener);
  }

  offOpen(listener: (session: Session) => void): void {
    const index = this.#openListeners.indexOf(listener);
    if (index >= 0) this.#openListeners.splice(index, 1);
  }

  onClose(listener: (session: Session, reason: CloseReason) => void): void {
    this.#closeListeners.push(listener);
  }

  onTakeoverEnd(listener: (session: Session, reason: TakeoverEndReason) => void): void {
    this.#takeoverEndListeners.push(listener);
  }

  list(): Session[] {
    return [...this.#sessions.values()];
  }

  get(id: string): Session | undefined {
    return this.#sessions.get(id);
  }

  managedCapacity(): SlotCapacity {
    return this.#slots.capacity();
  }

  /** Whether any live session uses a host-managed profile. */
  usesProfile(name: string): boolean {
    return this.list().some((session) => session.source.kind === 'profile' && session.source.profile === name);
  }

  /** Update live sessions when a host-managed profile is renamed. */
  renameProfile(name: string, nextName: string): void {
    if (name === nextName) return;
    for (const session of this.#sessions.values()) {
      if (session.source.kind === 'profile' && session.source.profile === name) {
        session.source = { ...session.source, profile: nextName };
      }
    }
  }

  /** Close every session using a host-managed profile, such as before the profile is deleted. */
  async closeProfile(name: string, reason: CloseReason): Promise<void> {
    await Promise.all(
      this.list()
        .filter((session) => session.source.kind === 'profile' && session.source.profile === name)
        .map((session) => this.close(session, reason)),
    );
  }

  touch(session: Session): void {
    session.lastActivity = Date.now();
  }

  open(client: string, source: Source, purpose: Purpose = 'agent', signal?: AbortSignal, options?: { queueTimeoutMs?: number; record?: boolean }): Promise<Session> {
    if (this.#stopping) return Promise.reject(shuttingDown());
    const record = purpose === 'sign_in' ? false : (options?.record ?? true);
    const label = sourceLabel({ purpose, source });
    const provider = sessionProvider(source);
    if (!record && purpose !== 'sign_in' && !provider) {
      return Promise.reject(new BrowserctlError('invalid_request', 'managed sessions cannot skip recording'));
    }
    return inSpan('browserctl.session.open', { 'browserctl.session.source': label, ...(provider && { 'browserctl.provider': provider }) }, async (span) => {
      // An unknown profile fails before the request waits for a place.
      if (source.kind === 'profile') await this.#options.profiles.get(source.profile);
      if (purpose === 'sign_in' && source.kind !== 'profile') throw new BrowserctlError('invalid_request', 'a sign-in session starts from a profile');
      this.#refuseSecondSignIn(purpose, source);
      const local = !sessionProvider(source);
      let release: (() => void) | undefined;
      if (local) {
        const started = performance.now();
        try {
          release = await this.#slots.acquire(options?.queueTimeoutMs ?? this.#options.queueTimeoutMs ?? QUEUE_TIMEOUT_MS, signal);
          if (this.#stopping) {
            release();
            throw shuttingDown();
          }
          instrument().queueWait.record((performance.now() - started) / 1000, { 'browserctl.session.queue_outcome': 'granted' });
        } catch (error) {
          instrument().queueWait.record((performance.now() - started) / 1000, { 'browserctl.session.queue_outcome': 'capacity' });
          throw error;
        }
      }
      let users: UserPair;
      try {
        // Checked again once the place is held, with nothing awaited before the session is listed.
        this.#refuseSecondSignIn(purpose, source);
        users = this.#users.take();
      } catch (error) {
        release?.();
        throw error;
      }
      const id = `s-${randomBytes(9).toString('base64url')}`;
      span.setAttribute('browserctl.session.id', id);
      let resolveClosed!: () => void;
      const session: Session = {
        id,
        client,
        purpose,
        source,
        record,
        createdAt: Date.now(),
        lastActivity: Date.now(),
        state: 'starting',
        users,
        workspace: undefined as unknown as Workspace,
        revision: undefined,
        browser: undefined,
        registration: undefined,
        closers: [],
        closed: new Promise((resolve) => (resolveClosed = resolve)),
      };
      this.#resolvers.set(session, resolveClosed);
      if (release) this.#releases.set(session, release);
      this.#sessions.set(id, session);
      const attachment = isExistingBrowser(source) ? new AbortController() : undefined;
      if (attachment) this.#pendingAttachments.set(session, attachment);
      try {
        await killUserProcesses(users.browserUid);
        await killUserProcesses(users.sessionUid);
        session.workspace = await this.workspaceCreator(this.#options.workDirectory, id, users);
        const startSignal = attachment ? (signal ? AbortSignal.any([attachment.signal, signal]) : attachment.signal) : signal;
        await this.#startBrowser(session, startSignal);
      } catch (error) {
        this.#pendingCloses.delete(session);
        await this.#finish(session, 'failed');
        throw error;
      } finally {
        this.#pendingAttachments.delete(session);
      }
      const pending = this.#pendingCloses.get(session);
      if (pending) {
        this.#pendingCloses.delete(session);
        await this.#finish(session, pending);
        throw new BrowserctlError('browser_failed', 'the session closed while it opened');
      }
      session.state = 'ready';
      session.lastActivity = Date.now();
      instrument().sessionsLive.add(1, { 'browserctl.session.source': label });
      await this.#options.audit.record(client, 'session.open', id, {
        source: label,
        record: session.record,
        ...(source.kind === 'profile' && { profile: source.profile }),
        ...(provider && { provider }),
        ...(source.kind === 'provider' && source.browserSource?.type === 'profile' && { profile: source.browserSource.name }),
      });
      context.with(ROOT_CONTEXT, () => {
        for (const listener of this.#openListeners) listener(session);
      });
      return session;
    });
  }

  #refuseSecondSignIn(purpose: Purpose, source: Source): void {
    if (purpose !== 'sign_in' || source.kind !== 'profile') return;
    const open = this.list().some((other) => other.purpose === 'sign_in' && other.source.kind === 'profile' && other.source.profile === source.profile);
    if (open) throw new BrowserctlError('conflict', `profile ${source.profile} already has a sign-in session`);
  }

  async #startBrowser(session: Session, signal?: AbortSignal): Promise<void> {
    const { source, workspace, users } = session;
    const provider = sessionProvider(source);
    if (provider) {
      if (!this.externalOpener) throw new BrowserctlError('not_found', `no provider ${provider}`);
      const { browser, target } = await this.externalOpener(session, signal);
      session.browser = browser;
      if (target) session.registration = this.#options.relay.register(target, () => this.touch(session));
      return;
    }
    if (source.kind === 'profile') {
      session.revision = await this.#options.profiles.copyCurrent(source.profile, workspace.profile);
      await chownTree(workspace.profile, users.browserUid, users.gid);
    }
    if (session.purpose === 'sign_in') {
      if (!this.displayOpener) throw new BrowserctlError('internal', 'sign-in sessions are unavailable');
      session.browser = await this.displayOpener(session);
      return;
    }
    if (session.purpose === 'agent') {
      if (!this.agentDisplayOpener) throw new BrowserctlError('internal', 'agent displays are unavailable');
      if (this.#options.loopbackProxy) {
        const proxy = await LoopbackProxy.start(this.#options.loopbackProxy);
        session.loopbackProxy = proxy;
        session.closers.push(() => proxy.close());
      }
      session.browser = await this.agentDisplayOpener(session);
    } else {
      session.browser = chromeBrowser(await launchChrome({
        userDataDir: workspace.profile,
        uid: users.browserUid,
        gid: users.gid,
        home: workspace.browserHome,
        temp: workspace.browserTemp,
        path: this.#options.path,
        mode: { kind: 'pipe' },
        windowSize: WINDOW,
        ...(this.#options.extraCaCertFile && { extraCaCertFile: this.#options.extraCaCertFile }),
      }));
    }
    const browser = session.browser;
    if (!browser.cdp) throw new BrowserctlError('internal', 'the managed browser has no CDP connection');
    void context.with(ROOT_CONTEXT, () =>
      browser.exited?.then(() => {
        context.with(ROOT_CONTEXT, () => {
          if (session.state === 'ready' || session.state === 'starting') void this.close(session, 'browser_exited');
        });
      }),
    );
    if (session.purpose !== 'provider_lease') session.registration = this.#options.relay.register(new ManagedTarget(browser.cdp), () => this.touch(session));
  }

  /** Save a profile session's working copy as the profile's new current revision, then close the session. The
   * browser must exit cleanly first, so its profile is complete; one that does not exit in time fails the save and
   * leaves the profile unchanged. */
  saveRevision(session: Session, client: string, exitTimeoutMs: number): Promise<Revision> {
    if (session.source.kind !== 'profile' || session.purpose !== 'sign_in' || session.state !== 'ready') {
      return Promise.reject(new BrowserctlError('invalid_request', 'only an open sign-in session can be saved'));
    }
    const provider = sessionProvider(session.source);
    session.state = 'saving';
    return inSpan('browserctl.snapshot.save', { 'browserctl.session.id': session.id, ...(provider && { 'browserctl.provider': provider }) }, async () => {
      try {
        let sourceDir = session.workspace.profile;
        let unpacked: string | undefined;
        if (session.browser?.saveArchive) {
          const { archive, sha256 } = await session.browser.saveArchive(exitTimeoutMs);
          unpacked = join(session.workspace.root, `saved-${randomBytes(4).toString('hex')}`);
          await mkdir(unpacked, { mode: 0o700 });
          await unpackRevision(archive, sha256, unpacked);
          sourceDir = unpacked;
        } else {
          if (!(await session.browser!.exit(exitTimeoutMs))) throw new BrowserctlError('timeout', 'the browser did not exit in time; the profile is unchanged');
          // No process of the browser user may change the working copy while the server copies it.
          await killUserProcesses(session.users.browserUid);
        }
        try {
          const profileName = session.source.kind === 'profile' ? session.source.profile : '';
          const revision = await this.#options.profiles.addRevision(profileName, sourceDir, client);
          await this.#options.audit.record(client, 'profile.save', profileName, { revision: revision.id, session: session.id });
          return revision;
        } finally {
          if (unpacked) await rm(unpacked, { recursive: true, force: true }).catch(() => undefined);
        }
      } finally {
        if (session.state === 'saving') session.state = 'ready';
        const pending = this.#pendingCloses.get(session);
        this.#pendingCloses.delete(session);
        await this.close(session, pending ?? 'closed');
      }
    });
  }

  /** The relay endpoint of a session, for its worker. */
  endpoint(session: Session): string {
    if (!session.registration) throw new BrowserctlError('invalid_request', 'this session has no CDP endpoint');
    return session.registration.endpoint(this.#options.internalBase());
  }

  /**
   * A relay endpoint for one task run, which ends when the run releases it or the session closes, so code a run
   * executes keeps no way into the browser after the run. While held, the session counts as active.
   */
  runEndpoint(session: Session): { endpoint: string; release: () => void } {
    if (isExistingBrowser(session.source)) throw new BrowserctlError('invalid_request', 'tasks cannot drive an existing browser attachment');
    if (session.takeover) throw new BrowserctlError('conflict', 'an operator has taken over this session; wait until control is released');
    if (!session.registration) throw new BrowserctlError('invalid_request', 'this session has no CDP endpoint');
    const registration = session.registration.derive(() => this.touch(session));
    this.#held.add(session);
    return {
      endpoint: registration.endpoint(this.#options.internalBase()),
      release: () => {
        registration.revoke();
        this.#held.delete(session);
        this.touch(session);
      },
    };
  }

  /** Start an interactive operator takeover on a ready managed agent session, starting x11vnc on demand. */
  startTakeover(session: Session, actor: string, credential: string): Promise<SessionTakeover> {
    if (session.purpose !== 'agent' || session.state !== 'ready') {
      return Promise.reject(new BrowserctlError('invalid_request', 'only a ready agent session can be taken over'));
    }
    if (!isTakeoverBrowser(session.browser)) {
      return Promise.reject(new BrowserctlError('invalid_request', 'this session does not support interactive takeover'));
    }
    if (this.#held.has(session)) {
      return Promise.reject(new BrowserctlError('conflict', 'a task run drives this session'));
    }
    if (session.takeover) {
      session.takeover = { ...session.takeover, by: actor, credential };
      this.touch(session);
      return Promise.resolve(session.takeover);
    }
    const pending = this.#startingTakeover.get(session);
    if (pending) return pending;
    const browser = session.browser;
    const starting = (async () => {
      const vncSocket = await browser.startVnc();
      if (session.state !== 'ready' || this.#held.has(session)) {
        await browser.stopVnc().catch(() => undefined);
        throw new BrowserctlError('conflict', session.state !== 'ready' ? 'the session closed while taking over' : 'a task run drives this session');
      }
      const takeover: SessionTakeover = { by: actor, credential, startedAt: Date.now(), vncSocket };
      session.takeover = takeover;
      this.touch(session);
      await this.#options.audit.record(actor, 'session.takeover_start', session.id);
      emitEvent('browserctl.session.takeover_started', { 'browserctl.session.id': session.id }, 'info');
      return takeover;
    })().finally(() => {
      if (this.#startingTakeover.get(session) === starting) this.#startingTakeover.delete(session);
    });
    this.#startingTakeover.set(session, starting);
    return starting;
  }

  /** End an active operator takeover, stopping x11vnc and returning control to the agent. */
  async releaseTakeover(session: Session, actor: string, reason: TakeoverEndReason): Promise<boolean> {
    const active = session.takeover;
    session.takeover = undefined;
    if (active) {
      for (const listener of this.#takeoverEndListeners) listener(session, reason);
    }
    if (isTakeoverBrowser(session.browser)) await session.browser.stopVnc().catch(() => undefined);
    if (!active) return false;
    this.touch(session);
    await this.#options.audit.record(actor, 'session.takeover_end', session.id, { reason }).catch(() => undefined);
    emitEvent('browserctl.session.takeover_ended', {
      'browserctl.session.id': session.id,
      'browserctl.takeover.end_reason': reason,
    }, 'info');
    return true;
  }

  /** A relay endpoint for watching a session's screen, which ends when it is released or the session closes. Its
   * traffic does not count as session activity, so watching never keeps a session open. */
  watchEndpoint(session: Session): { endpoint: string; release: () => void } {
    if (!session.registration || isPrivateProviderSession(session)) throw new BrowserctlError('invalid_request', 'this session cannot be watched');
    const registration = session.registration.derive(() => undefined);
    return { endpoint: registration.endpoint(this.#options.internalBase()), release: () => registration.revoke() };
  }

  /** Close a session: stop its work, revoke its capability, stop its browser, and remove its directories. A session
   * still starting closes as soon as its start settles. */
  close(session: Session, reason: CloseReason): Promise<void> {
    if (session.state === 'starting' || session.state === 'saving') {
      if (!this.#pendingCloses.has(session)) this.#pendingCloses.set(session, reason);
      this.#pendingAttachments.get(session)?.abort();
      return session.closed;
    }
    return this.#finish(session, reason);
  }

  #finish(session: Session, reason: CloseReason): Promise<void> {
    if (session.state === 'closing' || session.state === 'closed') return session.closed;
    const wasReady = session.state === 'ready';
    session.state = 'closing';
    const label = sourceLabel(session);
    const provider = sessionProvider(session.source);
    void inSpan('browserctl.session.close', { 'browserctl.session.id': session.id, 'browserctl.session.source': label, 'browserctl.session.close_reason': reason, ...(provider && { 'browserctl.provider': provider }) }, async () => {
      session.registration?.revoke();
      if (session.takeover || this.#startingTakeover.has(session)) {
        await this.releaseTakeover(session, session.takeover?.by ?? session.client, 'session_closed').catch(() => undefined);
      }
      for (const closer of [...session.closers].reverse()) {
        await closer(reason).catch(() => undefined);
      }
      await session.browser?.stop().catch(() => undefined);
      await killUserProcesses(session.users.browserUid).catch(() => undefined);
      await killUserProcesses(session.users.sessionUid).catch(() => undefined);
      this.#releases.get(session)?.();
      this.#releases.delete(session);
      if (session.workspace) await removeWorkspace(session.workspace).catch(() => undefined);
      this.#users.give(session.users);
      this.#sessions.delete(session.id);
      session.state = 'closed';
      if (wasReady) {
        instrument().sessionsLive.add(-1, { 'browserctl.session.source': label });
        await this.#options.audit.record(session.client, 'session.close', session.id, { reason }).catch(() => undefined);
      }
      for (const listener of this.#closeListeners) listener(session, reason);
    })
      .catch(() => undefined)
      .finally(() => {
        this.#resolvers.get(session)?.();
        this.#resolvers.delete(session);
      });
    return session.closed;
  }

  /** Close sessions past their idle timeout or maximum lifetime. */
  async sweep(now: number): Promise<void> {
    const idleMs = this.#options.idleSeconds * 1000;
    const lifetimeMs = this.#options.lifetimeSeconds * 1000;
    const closing: Array<Promise<void>> = [];
    for (const session of this.list()) {
      if (session.state !== 'ready') continue;
      if (now - session.createdAt >= lifetimeMs) closing.push(this.close(session, 'lifetime'));
      else if (now - session.lastActivity >= idleMs && !this.#held.has(session)) closing.push(this.close(session, 'idle'));
    }
    await Promise.all(closing);
  }

  /** Close every session of a client, such as when its token is revoked. */
  async closeClient(client: string, reason: CloseReason): Promise<void> {
    await Promise.all(this.list().filter((session) => session.client === client).map((session) => this.close(session, reason)));
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    clearInterval(this.#sweeper);
    this.#slots.refuseWaiting(shuttingDown());
    await Promise.all(this.list().map((session) => this.close(session, 'shutdown')));
  }
}

function shuttingDown(): BrowserctlError {
  return new BrowserctlError('capacity', 'the server is shutting down');
}

/** A session browser over a managed Chrome process. */
export function chromeBrowser(chrome: ChromeProcess): SessionBrowser {
  return {
    cdp: chrome.cdp,
    pid: chrome.pid,
    exited: chrome.exited,
    exit: (timeoutMs) => chrome.requestExit(timeoutMs),
    async stop() {
      // Exiting cleanly flushes the profile; killing the group afterwards removes any process left behind.
      await chrome.requestExit(EXIT_TIMEOUT_MS);
      await chrome.kill();
    },
  };
}
