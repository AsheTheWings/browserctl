// The server's composition: state, authentication, sessions and their relay, recordings, the admin socket, and the
// HTTP listener.

import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readdir, rm } from 'node:fs/promises';
import { isIPv6 } from 'node:net';
import { dirname, join } from 'node:path';
import { AdminServer } from '../admin/socket.ts';
import { SessionApiEndpoint } from '../api/sessions.ts';
import { AuditLog } from '../audit.ts';
import { hashToken, TokenStore } from '../auth/tokens.ts';
import { Relay } from '../browser/relay.ts';
import { readProtectedFile, verifyExtraCaCertFile, verifyProtectedFiles, type ServerConfig } from '../config/config.ts';
import { BrowserctlError } from '../errors.ts';
import { moveProfileProvider } from '../profiles/move.ts';
import { PROFILE_NAME, ProfileStore } from '../profiles/store.ts';
import { ConfigError } from '../config/schema.ts';
import { buildInfo } from '../build-info.ts';
import { DashboardAuth } from '../dashboard/auth.ts';
import { Dashboard } from '../dashboard/dashboard.ts';
import { GithubSignIn } from '../dashboard/github.ts';
import { PasswordSignIn } from '../dashboard/password.ts';
import { Screencasts } from '../dashboard/screencast.ts';
import { displayOpener } from '../browser/display.ts';
import { McpEndpoint } from '../mcp/endpoint.ts';
import { McpOAuth } from '../mcp/oauth.ts';
import { Providers } from '../providers/external.ts';
import { LocalProvider } from '../providers/local.ts';
import { MANAGED_PROVIDER } from '../providers/sources.ts';
import { Recorder } from '../recordings/recorder.ts';
import { RecordingStore } from '../recordings/store.ts';
import { isExistingBrowser, SessionManager, sessionProvider, sourceLabel } from '../sessions/manager.ts';
import { ServiceChecks } from '../tasks/checks.ts';
import { ModelForwarder } from '../tasks/forwarder.ts';
import { TaskRunner } from '../tasks/runner.ts';
import { RunLog } from '../tasks/runs.ts';
import { TaskStore } from '../tasks/store.ts';
import { untraversableAncestors, workDirectoryProblem } from '../sessions/workspace.ts';
import { HttpRouter, sendJson } from './http.ts';

export const ADMIN_CLIENT = 'admin';
const SESSION_DIRECTORY = /^s-[A-Za-z0-9_-]{12}$/;

/** Run one startup step; a system failure becomes a message naming the step and its error code. */
async function step<T>(description: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof BrowserctlError || error instanceof ConfigError) throw error;
    const code = (error as NodeJS.ErrnoException).code ?? 'error';
    throw new BrowserctlError('internal', `cannot ${description} (${code})`, { cause: error });
  }
}

/** The address the server's own children use to reach its listener. */
export function internalHost(listenAddress: string): string {
  if (listenAddress === '0.0.0.0') return '127.0.0.1';
  if (listenAddress === '::') return '[::1]';
  return isIPv6(listenAddress) ? `[${listenAddress}]` : listenAddress;
}

/** Local Chrome major version from `chrome --version`, or undefined if Chrome is absent. */
function detectChromeMajor(path: string): number | undefined {
  try {
    const out = execFileSync('chrome', ['--version'], {
      env: { PATH: path, LANG: 'C.UTF-8' },
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const match = /\b(\d+)\.\d+\.\d+\.\d+\b/.exec(out);
    return match ? Number(match[1]) : undefined;
  } catch {
    return undefined;
  }
}

export class BrowserctlServer {
  readonly config: ServerConfig;
  readonly tokens: TokenStore;
  readonly audit: AuditLog;
  readonly profiles: ProfileStore;
  readonly tasks: TaskStore;
  readonly forwarder: ModelForwarder;
  readonly runner: TaskRunner;
  readonly runs: RunLog;
  readonly checks: ServiceChecks;
  readonly dashboardAuth: DashboardAuth;
  readonly dashboard: Dashboard;
  readonly screencasts: Screencasts;
  readonly recordings: RecordingStore;
  readonly recorder: Recorder;
  readonly relay: Relay;
  readonly sessions: SessionManager;
  readonly api: SessionApiEndpoint;
  readonly mcp: McpEndpoint;
  readonly mcpOAuth: McpOAuth | undefined;
  readonly providers: Providers;
  #localProvider: LocalProvider | undefined;
  readonly admin = new AdminServer();
  readonly http = new HttpRouter();
  port = 0;

  constructor(config: ServerConfig, githubRequest?: typeof fetch) {
    this.config = config;
    this.tokens = new TokenStore(config.stateDirectory);
    this.audit = new AuditLog(config.stateDirectory);
    this.profiles = new ProfileStore(config.stateDirectory);
    this.tasks = new TaskStore(config.stateDirectory);
    this.forwarder = new ModelForwarder(config.model);
    this.runs = new RunLog(config.stateDirectory);
    this.relay = new Relay(config.publicBaseUrl);
    const internalBase = () => `http://${internalHost(config.listenAddress)}:${this.port}`;
    this.sessions = new SessionManager({
      workDirectory: config.workDirectory,
      path: config.path,
      sessionLimit: config.sessionLimit,
      idleSeconds: config.idleSeconds,
      lifetimeSeconds: config.lifetimeSeconds,
      internalBase,
      relay: this.relay,
      profiles: this.profiles,
      audit: this.audit,
      ...(config.loopbackProxy && { loopbackProxy: config.loopbackProxy }),
      ...(config.extraCaCertFile && { extraCaCertFile: config.extraCaCertFile }),
    });
    this.providers = new Providers(config.providers, {
      profiles: this.profiles,
      runtime: { platform: `${process.platform}-${process.arch}`, chromeMajor: detectChromeMajor(config.path) },
      onLeaseLost: (session) => void this.sessions.close(session, 'lease_lost'),
    });
    this.sessions.externalOpener = this.providers.opener;
    this.sessions.displayOpener = displayOpener(config.path, false, config.extraCaCertFile);
    this.sessions.agentDisplayOpener = displayOpener(config.path, true, config.extraCaCertFile);
    this.runner = new TaskRunner({
      tasks: this.tasks,
      sessions: this.sessions,
      forwarder: this.forwarder,
      runs: this.runs,
      audit: this.audit,
      path: config.path,
      timeoutSeconds: config.taskTimeoutSeconds,
      internalBase,
    });
    this.checks = new ServiceChecks({ profiles: this.profiles, sessions: this.sessions, runner: this.runner, intervalSeconds: config.serviceCheckIntervalSeconds });
    this.screencasts = new Screencasts(this.sessions, this.providers);
    this.recordings = new RecordingStore(config.recordingsDirectory, config.recordingsCapBytes);
    this.recorder = new Recorder({ sessions: this.sessions, screencasts: this.screencasts, store: this.recordings, path: config.path });
    const { dashboard } = config;
    const githubSignIn = dashboard.type === 'github' ? new GithubSignIn(dashboard, config.publicBaseUrl, githubRequest) : undefined;
    this.dashboardAuth = new DashboardAuth(config.stateDirectory, dashboard.type === 'github' ? dashboard.ownerId : undefined);
    this.mcpOAuth = githubSignIn && dashboard.type === 'github' && config.mcpOAuthRedirectUris?.length
      ? new McpOAuth({
        stateDirectory: config.stateDirectory,
        publicBaseUrl: config.publicBaseUrl,
        ownerId: dashboard.ownerId,
        approvedRedirects: config.mcpOAuthRedirectUris,
        github: githubSignIn,
        audit: this.audit,
      })
      : undefined;
    this.dashboard = new Dashboard({
      publicBaseUrl: config.publicBaseUrl,
      auth: this.dashboardAuth,
      signIn: githubSignIn
        ? { github: githubSignIn }
        : { password: new PasswordSignIn((dashboard as Extract<typeof dashboard, { type: 'password' }>).passwordFile) },
      ...(this.mcpOAuth && { mcpOAuth: this.mcpOAuth }),
      sessions: this.sessions,
      profiles: this.profiles,
      tasks: this.tasks,
      runs: this.runs,
      checks: this.checks,
      providers: this.providers,
      screencasts: this.screencasts,
      recordings: this.recordings,
      audit: this.audit,
    });
    this.api = new SessionApiEndpoint({
      tokens: this.tokens,
      sessions: this.sessions,
      profiles: this.profiles,
      providers: this.providers,
      screencasts: this.screencasts,
      audit: this.audit,
      publicBaseUrl: config.publicBaseUrl,
    });
    this.mcp = new McpEndpoint({
      tokens: this.tokens,
      ...(this.mcpOAuth && { oauth: this.mcpOAuth }),
      sessions: this.sessions,
      profiles: this.profiles,
      providers: this.providers,
      tasks: this.tasks,
      runner: this.runner,
      audit: this.audit,
      path: config.path,
      internalBase,
      publicBaseUrl: config.publicBaseUrl,
      version: buildInfo().version,
      idleSeconds: config.idleSeconds,
    });
  }

  async start(): Promise<void> {
    const { config } = this;
    const workProblem = workDirectoryProblem(config.workDirectory);
    if (workProblem) throw new ConfigError([workProblem]);
    verifyProtectedFiles(config);
    verifyExtraCaCertFile(config);
    // Missing ancestors get the umask's mode, so a new state directory never blocks a work directory beside it.
    await step('create the state directory', async () => {
      await mkdir(dirname(config.stateDirectory), { recursive: true });
      await mkdir(config.stateDirectory, { recursive: true, mode: 0o700 });
      await chmod(config.stateDirectory, 0o700);
    });
    // The admin socket claims the state directory, so no cleanup below touches a live server's sessions or profiles.
    await step('open the admin socket', () => this.admin.listen(config.stateDirectory));
    await step('prepare the session work directory', async () => {
      await mkdir(dirname(config.workDirectory), { recursive: true });
      await mkdir(config.workDirectory, { recursive: true, mode: 0o711 });
      await chmod(config.workDirectory, 0o711);
      const blocked = await untraversableAncestors(config.workDirectory);
      if (blocked.length > 0) throw new ConfigError([`BROWSERCTL_WORK_DIRECTORY: browser users cannot pass through ${blocked.join(', ')}`]);
      // Sessions never outlive the server; a crash can leave their directories behind.
      for (const name of await readdir(config.workDirectory)) {
        if (SESSION_DIRECTORY.test(name)) await rm(join(config.workDirectory, name), { recursive: true, force: true });
      }
    });
    await step('create the recordings directory', async () => {
      await mkdir(config.recordingsDirectory, { recursive: true, mode: 0o700 });
      await chmod(config.recordingsDirectory, 0o700);
    });
    await step('load the recordings', () => this.recorder.start());
    await step('clean up interrupted profile changes', () => this.profiles.sweepLeftovers());
    await step('clean up interrupted task cache changes', () => this.tasks.sweepLeftovers());
    await this.tokens.load();
    await this.dashboardAuth.load();
    await this.mcpOAuth?.load();
    this.tokens.onRevoked((client) => {
      this.api.closeClientLiveView(client, 'revoked');
      void this.api.closeClientTakeover(client);
      void this.mcp.closeClient(client);
      void this.sessions.closeClient(client, 'revoked');
    });
    this.mcpOAuth?.onRevoked((client) => {
      void this.mcp.closeClient(client);
      void this.sessions.closeClient(client, 'revoked');
    });
    this.#adminCommands();
    this.http.route('/healthz', (_request, response) => sendJson(response, 200, { status: 'ok' }));
    this.relay.mount(this.http);
    this.api.mount(this.http);
    this.mcp.mount(this.http);
    this.mcpOAuth?.mount(this.http);
    this.forwarder.mount(this.http);
    this.dashboard.mount(this.http);
    if (config.providerTokenFile) {
      const credential = hashToken(readProtectedFile(config.providerTokenFile, 'BROWSERCTL_PROVIDER_TOKEN_FILE'));
      this.#localProvider = new LocalProvider({ credential, limit: config.sessionLimit, profiles: this.profiles, sessions: this.sessions });
      this.#localProvider.start(this.http);
    }
    this.port = await step(`listen on ${config.listenAddress}:${config.port}`, () => this.http.listen(config.listenAddress, config.port));
    this.sessions.start();
    this.screencasts.start();
    this.providers.start();
    this.checks.start();
    this.admin.ready();
  }

  #adminCommands(): void {
    const name = (args: Record<string, unknown>) => {
      if (typeof args.name !== 'string') throw new BrowserctlError('invalid_request', 'a client name is required');
      return args.name;
    };
    this.admin.handle('tokens.create', async (args) => {
      const client = name(args);
      if (args.liveView !== undefined && typeof args.liveView !== 'boolean') {
        throw new BrowserctlError('invalid_request', 'liveView must be true or false');
      }
      const liveView = args.liveView === true;
      const token = await this.tokens.create(client, undefined, { liveView });
      await this.audit.record(ADMIN_CLIENT, 'token.create', client, ...(liveView ? [{ liveView: true }] : []));
      return { name: client, token };
    });
    this.admin.handle('tokens.list', async () => this.tokens.list());
    this.admin.handle('tokens.notes', async (args) => {
      const client = name(args);
      if (typeof args.allowed !== 'boolean') throw new BrowserctlError('invalid_request', 'allowed must be true or false');
      await this.tokens.setProfileNotes(client, args.allowed);
      await this.audit.record(ADMIN_CLIENT, 'token.profile_notes', client, { allowed: args.allowed });
      return { name: client, allowed: args.allowed };
    });
    this.admin.handle('tokens.sessions', async (args) => {
      const client = name(args);
      if (typeof args.allowed !== 'boolean') throw new BrowserctlError('invalid_request', 'allowed must be true or false');
      await this.tokens.setManageSessions(client, args.allowed);
      await this.audit.record(ADMIN_CLIENT, 'token.manage_sessions', client, { allowed: args.allowed });
      return { name: client, allowed: args.allowed };
    });
    this.admin.handle('tokens.loopback', async (args) => {
      const client = name(args);
      if (typeof args.allowed !== 'boolean') throw new BrowserctlError('invalid_request', 'allowed must be true or false');
      await this.tokens.setLoopback(client, args.allowed);
      await this.audit.record(ADMIN_CLIENT, 'token.loopback', client, { allowed: args.allowed });
      return { name: client, allowed: args.allowed };
    });
    this.admin.handle('tokens.stateless', async (args) => {
      const client = name(args);
      if (typeof args.allowed !== 'boolean') throw new BrowserctlError('invalid_request', 'allowed must be true or false');
      await this.tokens.setStateless(client, args.allowed);
      if (!args.allowed) await this.mcp.closeDetachedClient(client);
      await this.audit.record(ADMIN_CLIENT, 'token.stateless', client, { allowed: args.allowed });
      return { name: client, allowed: args.allowed };
    });
    this.admin.handle('tokens.cdp', async (args) => {
      const client = name(args);
      if (typeof args.allowed !== 'boolean') throw new BrowserctlError('invalid_request', 'allowed must be true or false');
      await this.tokens.setCdp(client, args.allowed);
      if (!args.allowed) await this.api.closeClient(client);
      await this.audit.record(ADMIN_CLIENT, 'token.cdp', client, { allowed: args.allowed });
      return { name: client, allowed: args.allowed };
    });
    this.admin.handle('tokens.skip_recording', async (args) => {
      const client = name(args);
      if (typeof args.allowed !== 'boolean') throw new BrowserctlError('invalid_request', 'allowed must be true or false');
      await this.tokens.setSkipRecording(client, args.allowed);
      if (!args.allowed) await this.api.closeClientUnrecorded(client);
      await this.audit.record(ADMIN_CLIENT, 'token.skip_recording', client, { allowed: args.allowed });
      return { name: client, allowed: args.allowed };
    });
    this.admin.handle('tokens.live_view', async (args) => {
      const client = name(args);
      if (typeof args.allowed !== 'boolean') throw new BrowserctlError('invalid_request', 'allowed must be true or false');
      await this.tokens.setLiveView(client, args.allowed);
      if (!args.allowed) this.api.closeClientLiveView(client, 'revoked');
      await this.audit.record(ADMIN_CLIENT, 'token.live_view', client, { allowed: args.allowed });
      return { name: client, allowed: args.allowed };
    });
    this.admin.handle('tokens.takeover', async (args) => {
      const client = name(args);
      if (typeof args.allowed !== 'boolean') throw new BrowserctlError('invalid_request', 'allowed must be true or false');
      await this.tokens.setTakeover(client, args.allowed);
      if (!args.allowed) await this.api.closeClientTakeover(client);
      await this.audit.record(ADMIN_CLIENT, 'token.takeover', client, { allowed: args.allowed });
      return { name: client, allowed: args.allowed };
    });
    this.admin.handle('tokens.revoke', async (args) => {
      const client = name(args);
      await this.tokens.revoke(client);
      await this.audit.record(ADMIN_CLIENT, 'token.revoke', client);
      return { name: client };
    });
    this.admin.handle('profiles.move', async (args) => {
      if (typeof args.name !== 'string' || !PROFILE_NAME.test(args.name)) {
        throw new BrowserctlError('invalid_request', 'a profile name is lower-case letters, digits, and hyphens');
      }
      if (typeof args.provider !== 'string') {
        throw new BrowserctlError('invalid_request', 'provider must be a string');
      }
      return moveProfileProvider({
        profiles: this.profiles,
        providers: this.providers,
        sessions: this.sessions,
        audit: this.audit,
        hasOpeningSignIn: (profile) => this.dashboard.hasOpeningSignIn(profile),
      }, args.name, args.provider, ADMIN_CLIENT);
    });
    this.admin.handle('sessions.list', async () => {
      const now = Date.now();
      return this.sessions.list().map((session) => ({
        id: session.id,
        client: session.client,
        purpose: session.purpose,
        provider: sessionProvider(session.source) ?? MANAGED_PROVIDER,
        source: isExistingBrowser(session.source) ? 'existing' : sourceLabel(session),
        ...(session.source.kind === 'profile' && { profile: session.source.profile }),
        ...(session.source.kind === 'provider' && session.source.browserSource?.type === 'profile' && { profile: session.source.browserSource.name }),
        state: session.state,
        created_at: new Date(session.createdAt).toISOString(),
        last_activity: new Date(session.lastActivity).toISOString(),
        idle_seconds: Math.max(0, Math.floor((now - session.lastActivity) / 1000)),
        takeover: Boolean(session.takeover),
      }));
    });
    this.admin.handle('sessions.close', async (args) => {
      if (typeof args.id !== 'string' || !/^s-[A-Za-z0-9_-]{12}$/.test(args.id)) {
        throw new BrowserctlError('invalid_request', 'a valid session id is required');
      }
      if (args.force !== undefined && typeof args.force !== 'boolean') {
        throw new BrowserctlError('invalid_request', 'force must be true or false');
      }
      const session = this.sessions.get(args.id);
      if (!session) throw new BrowserctlError('not_found', `no session ${args.id}`);
      if (session.purpose === 'sign_in' && args.force !== true) {
        throw new BrowserctlError('conflict', 'sign-in session has unsaved state; pass force to close it');
      }
      await this.sessions.close(session, 'closed');
      await this.audit.record(ADMIN_CLIENT, 'session.close', session.id, { target_client: session.client, purpose: session.purpose });
      return { closed: session.id, client: session.client, purpose: session.purpose };
    });
    // Opens an ephemeral session, checks that its browser answers, and closes it.
    this.admin.handle('sessions.check', async () => {
      const session = await this.sessions.open(ADMIN_CLIENT, { kind: 'ephemeral' });
      try {
        const version = await session.browser!.cdp!.call<{ product: string }>('Browser.getVersion');
        return { session: session.id, browser: version.product };
      } finally {
        await this.sessions.close(session, 'closed');
      }
    });
  }

  async stop(): Promise<void> {
    this.checks.stop();
    this.api.stop();
    await this.dashboard.stop();
    this.providers.stop();
    await this.mcp.stop();
    await this.sessions.stop();
    await this.#localProvider?.stop();
    // Closed sessions end their screencasts, so each recording finishes its video before the server stops.
    await this.recorder.stop();
    this.screencasts.stop();
    await this.admin.close();
    await this.http.close();
  }
}
