// Programmatic session CDP lease API at /v1/sessions for explicitly authorized client tokens.
// Clients granted `cdp` access can open, inspect, list, and close their own sessions and receive
// a takeover-gated CDP capability URL without going through Playwright MCP.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { SpanStatusCode, type Span } from '@opentelemetry/api';
import type { AuditLog } from '../audit.ts';
import { bearerToken, type TokenStore } from '../auth/tokens.ts';
import { matchesPublicOrigin, RELAY_HOST, type Registration } from '../browser/relay.ts';
import { clientSessionView, streamScreencastMjpeg, streamWindowVideo, type LiveStreamHandle, type WindowCloseReason } from '../dashboard/live.ts';
import type { Screencasts } from '../dashboard/screencast.ts';
import { BrowserctlError, errorClassOf } from '../errors.ts';
import type { ProfileStore } from '../profiles/store.ts';
import type { Providers } from '../providers/external.ts';
import { MANAGED_PROVIDER } from '../providers/sources.ts';
import { readBody, sendError, sendJson, statusForErrorClass, type HttpRouter } from '../server/http.ts';
import { isExistingBrowser, sessionProvider, sourceLabel, type CloseReason, type Session, type SessionManager } from '../sessions/manager.ts';
import { capacityFailure, resolveSessionSource, SESSION_ID_PATTERN } from '../sessions/source.ts';
import { inSpan } from '../telemetry/signals.ts';

const PREFIX = '/v1/sessions';
const MAX_BODY_BYTES = 16 * 1024;

type ApiOperation = 'sessions.list' | 'sessions.create' | 'sessions.get' | 'sessions.delete' | 'sessions.live_window' | 'sessions.live_screencast' | 'unknown';

interface ApiSession {
  session: Session;
  registration: Registration;
}

export interface SessionApiOptions {
  tokens: TokenStore;
  sessions: SessionManager;
  profiles: ProfileStore;
  providers: Providers;
  screencasts: Screencasts;
  audit: AuditLog;
  publicBaseUrl: string;
}

export class SessionApiEndpoint {
  readonly #options: SessionApiOptions;
  readonly #publicOrigin: URL;
  readonly #sessions = new Map<string, ApiSession>();
  readonly #liveStreams = new Set<LiveStreamHandle>();

  constructor(options: SessionApiOptions) {
    this.#options = options;
    this.#publicOrigin = new URL(options.publicBaseUrl);
    options.sessions.onClose((session) => {
      for (const stream of this.#liveStreams) {
        if (stream.browser === session.id) stream.close('session_closed', true);
      }
      const entry = this.#sessions.get(session.id);
      if (!entry) return;
      this.#sessions.delete(session.id);
      entry.registration.revoke();
    });
  }

  mount(router: HttpRouter): void {
    router.route(PREFIX, (request, response, url) => this.#handle(request, response, url));
  }

  /** Close every API-leased session owned by a client, such as when CDP access is denied. */
  async closeClient(client: string, reason: CloseReason = 'closed'): Promise<void> {
    const owned = [...this.#sessions.values()].filter((entry) => entry.session.client === client);
    await Promise.all(owned.map((entry) => this.#options.sessions.close(entry.session, reason)));
  }

  /** Close every unrecorded API-leased session owned by a client, such as when skip-recording is denied. */
  async closeClientUnrecorded(client: string, reason: CloseReason = 'closed'): Promise<void> {
    const owned = [...this.#sessions.values()].filter((entry) => entry.session.client === client && !entry.session.record);
    await Promise.all(owned.map((entry) => this.#options.sessions.close(entry.session, reason)));
  }

  /** Close every active live-view stream opened by a client, such as when live-view access is denied or revoked. */
  closeClientLiveView(client: string, reason: WindowCloseReason = 'revoked'): void {
    for (const stream of [...this.#liveStreams]) {
      if (stream.owner === client) stream.close(reason);
    }
  }

  stop(): void {
    for (const stream of [...this.#liveStreams]) stream.close('shutdown');
  }

  #route(method: string | undefined, pathname: string): { operation: ApiOperation; id?: string; allow?: string; live?: boolean } {
    if (pathname === PREFIX) {
      if (method === 'GET') return { operation: 'sessions.list' };
      if (method === 'POST') return { operation: 'sessions.create' };
      return { operation: 'unknown', allow: 'GET, POST' };
    }
    if (pathname.startsWith(`${PREFIX}/`)) {
      const rest = pathname.slice(PREFIX.length + 1);
      const parts = rest.split('/');
      if (!rest) return { operation: 'unknown' };
      if (parts.length === 3 && parts[1] === 'live' && (parts[2] === 'window' || parts[2] === 'screencast')) {
        const id = parts[0]!;
        if (method === 'GET') return { operation: parts[2] === 'window' ? 'sessions.live_window' : 'sessions.live_screencast', id, live: true };
        return { operation: 'unknown', id, allow: 'GET', live: true };
      }
      if (parts.length !== 1) return { operation: 'unknown' };
      if (method === 'GET') return { operation: 'sessions.get', id: rest };
      if (method === 'DELETE') return { operation: 'sessions.delete', id: rest };
      return { operation: 'unknown', id: rest, allow: 'GET, DELETE' };
    }
    return { operation: 'unknown' };
  }

  #respond(response: ServerResponse, span: Span, status: number, body: unknown, headers: Record<string, string> = {}): void {
    span.setAttribute('http.response.status_code', status);
    if (status >= 400) span.setStatus({ code: SpanStatusCode.ERROR });
    sendJson(response, status, body, headers);
  }

  #fail(response: ServerResponse, span: Span, status: number, errorClass: string, message: string, headers: Record<string, string> = {}): void {
    span.setAttribute('error.type', errorClass);
    this.#respond(response, span, status, { error: message, errorClass }, headers);
  }

  #originFor(request: IncomingMessage): string {
    const host = request.headers.host ?? '';
    if (matchesPublicOrigin(host, this.#publicOrigin)) return this.#publicOrigin.origin;
    if (RELAY_HOST.test(host)) return `http://${host}`;
    return this.#publicOrigin.origin;
  }

  #describe(entry: ApiSession, request: IncomingMessage): Record<string, unknown> {
    const { session, registration } = entry;
    const provider = sessionProvider(session.source) ?? MANAGED_PROVIDER;
    const publicBase = this.#publicOrigin.origin;
    const origin = this.#originFor(request);
    const cdpPath = `/cdp/${registration.capability}`;
    const wsBase = origin.replace(/^http/, 'ws');
    return {
      id: session.id,
      source: isExistingBrowser(session.source) ? 'existing' : sourceLabel(session),
      ...(session.source.kind === 'profile' && { profile: session.source.profile, revision: session.revision }),
      ...(session.source.kind === 'provider' && session.source.browserSource?.type === 'profile' && { profile: session.source.browserSource.name }),
      provider,
      record: session.record,
      state: session.state,
      created_at: new Date(session.createdAt).toISOString(),
      last_activity: new Date(session.lastActivity).toISOString(),
      idle_seconds: Math.max(0, Math.floor((Date.now() - session.lastActivity) / 1000)),
      view: clientSessionView(session),
      takeover: Boolean(session.takeover),
      ...(provider === MANAGED_PROVIDER && { dashboard_url: `${publicBase}/dashboard/` }),
      ...(session.loopbackProxy && session.loopbackProxy.list().length > 0 && { loopback_allowed: session.loopbackProxy.list() }),
      cdp_path: cdpPath,
      cdp_url: `${origin}${cdpPath}`,
      cdp_ws_url: `${wsBase}${cdpPath}/devtools/browser`,
    };
  }

  async #handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const matched = this.#route(request.method, url.pathname);
    await inSpan('browserctl.api.request', { 'browserctl.api.operation': matched.operation }, async (span) => {
      const client = this.#options.tokens.authenticate(bearerToken(request.headers.authorization));
      if (!client) {
        return this.#fail(response, span, 401, 'unauthorized', 'a valid client token is required', { 'www-authenticate': 'Bearer realm="browserctl"' });
      }
      if (matched.live) {
        if (!this.#options.tokens.canViewLive(client)) {
          return this.#fail(response, span, 403, 'unauthorized', 'this client cannot access live session views');
        }
      } else if (!this.#options.tokens.canAccessCdp(client)) {
        return this.#fail(response, span, 403, 'unauthorized', 'this client cannot access the session CDP API');
      }
      if (matched.operation === 'unknown') {
        if (matched.allow) {
          return this.#fail(response, span, 405, 'invalid_request', `method ${request.method ?? 'unknown'} is not allowed`, { allow: matched.allow });
        }
        return this.#fail(response, span, 404, 'not_found', 'not found');
      }
      try {
        switch (matched.operation) {
          case 'sessions.list': {
            const owned = [...this.#sessions.values()]
              .filter((entry) => entry.session.client === client && entry.session.state === 'ready')
              .map((entry) => this.#describe(entry, request));
            return this.#respond(response, span, 200, { sessions: owned });
          }
          case 'sessions.create':
            return await this.#create(client, request, response, span);
          case 'sessions.get':
            return this.#get(client, matched.id!, request, response, span);
          case 'sessions.delete':
            return await this.#delete(client, matched.id!, response, span);
          case 'sessions.live_window':
            return this.#liveWindow(client, matched.id!, response, span);
          case 'sessions.live_screencast':
            return this.#liveScreencast(client, matched.id!, url, response, span);
        }
      } catch (error) {
        const errorClass = errorClassOf(error);
        span.setAttribute('error.type', errorClass);
        span.setAttribute('http.response.status_code', statusForErrorClass(errorClass));
        span.setStatus({ code: SpanStatusCode.ERROR });
        sendError(response, error);
      }
    });
  }

  async #create(client: string, request: IncomingMessage, response: ServerResponse, span: Span): Promise<void> {
    const { tokens, sessions, profiles, providers, audit } = this.#options;
    const raw = await readBody(request, MAX_BODY_BYTES);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new BrowserctlError('invalid_request', 'request body must be a JSON object');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new BrowserctlError('invalid_request', 'request body must be a JSON object');
    }
    const body = { ...(parsed as Record<string, unknown>) };
    let record = true;
    if (body.record !== undefined) {
      if (typeof body.record !== 'boolean') {
        throw new BrowserctlError('invalid_request', 'record must be a boolean');
      }
      record = body.record;
      delete body.record;
    }
    const { source, waitSeconds, loopbackPorts } = await resolveSessionSource(body, providers, profiles);
    if (!record) {
      if (!tokens.canSkipRecording(client)) {
        return this.#fail(response, span, 403, 'unauthorized', 'this client cannot skip session recording');
      }
      if (!sessionProvider(source)) {
        throw new BrowserctlError('invalid_request', 'managed sessions cannot skip recording');
      }
    }
    if (loopbackPorts.length > 0 && !tokens.canAccessLoopback(client)) {
      return this.#fail(response, span, 403, 'unauthorized', 'this client cannot allow loopback ports');
    }
    const abort = new AbortController();
    const cancel = () => {
      if (!response.writableEnded) abort.abort();
    };
    request.once('aborted', cancel);
    response.once('close', cancel);
    let session: Session;
    try {
      session = await sessions.open(client, source, 'agent', abort.signal, { queueTimeoutMs: waitSeconds * 1000, record });
    } catch (error) {
      if (error instanceof BrowserctlError && error.errorClass === 'capacity') {
        span.setAttribute('error.type', 'capacity');
        return this.#respond(response, span, 503, { ...capacityFailure(source, error.message, sessions, providers), errorClass: 'capacity' });
      }
      throw error;
    } finally {
      request.off('aborted', cancel);
      response.off('close', cancel);
    }
    span.setAttribute('browserctl.session.id', session.id);
    if (loopbackPorts.length > 0) {
      if (!tokens.canAccessLoopback(client)) {
        await sessions.close(session, 'closed');
        return this.#fail(response, span, 403, 'unauthorized', 'this client cannot allow loopback ports');
      }
      try {
        if (!session.loopbackProxy) {
          throw new BrowserctlError('invalid_request', 'loopback proxying is not enabled for this session');
        }
        for (const port of loopbackPorts) {
          session.loopbackProxy.allow(port);
          await audit.record(client, 'session.loopback_allow', session.id, { port });
        }
      } catch (error) {
        await sessions.close(session, 'closed');
        throw error;
      }
    }
    if (!tokens.canAccessCdp(client)) {
      await sessions.close(session, 'closed');
      return this.#fail(response, span, 403, 'unauthorized', 'this client cannot access the session CDP API');
    }
    if (!record && !tokens.canSkipRecording(client)) {
      await sessions.close(session, 'closed');
      return this.#fail(response, span, 403, 'unauthorized', 'this client cannot skip session recording');
    }
    if (abort.signal.aborted || session.state !== 'ready') {
      await sessions.close(session, 'closed');
      throw new BrowserctlError('browser_failed', 'the session closed while it opened');
    }
    if (!session.registration) {
      await sessions.close(session, 'closed');
      throw new BrowserctlError('invalid_request', 'this session has no CDP endpoint');
    }
    const registration = session.registration.derive(
      () => sessions.touch(session),
      { isBlocked: () => Boolean(session.takeover) || session.state !== 'ready' },
    );
    const entry: ApiSession = { session, registration };
    this.#sessions.set(session.id, entry);
    try {
      await audit.record(client, 'session.cdp_lease', session.id);
    } catch (error) {
      await sessions.close(session, 'closed');
      throw error;
    }
    if (!tokens.canAccessCdp(client)) {
      await sessions.close(session, 'closed');
      return this.#fail(response, span, 403, 'unauthorized', 'this client cannot access the session CDP API');
    }
    if (!record && !tokens.canSkipRecording(client)) {
      await sessions.close(session, 'closed');
      return this.#fail(response, span, 403, 'unauthorized', 'this client cannot skip session recording');
    }
    if (abort.signal.aborted || session.state !== 'ready' || !this.#sessions.has(session.id)) {
      await sessions.close(session, 'closed');
      throw new BrowserctlError('browser_failed', 'the session closed while it opened');
    }
    this.#respond(response, span, 201, this.#describe(entry, request));
  }

  #get(client: string, id: string, request: IncomingMessage, response: ServerResponse, span: Span): void {
    if (!SESSION_ID_PATTERN.test(id)) {
      throw new BrowserctlError('invalid_request', 'a valid session id is required');
    }
    const entry = this.#sessions.get(id);
    if (!entry || entry.session.client !== client || entry.session.state !== 'ready') {
      throw new BrowserctlError('not_found', `no session ${id}`);
    }
    span.setAttribute('browserctl.session.id', entry.session.id);
    this.#options.sessions.touch(entry.session);
    this.#respond(response, span, 200, this.#describe(entry, request));
  }

  async #delete(client: string, id: string, response: ServerResponse, span: Span): Promise<void> {
    if (!SESSION_ID_PATTERN.test(id)) {
      throw new BrowserctlError('invalid_request', 'a valid session id is required');
    }
    const entry = this.#sessions.get(id);
    if (!entry || entry.session.client !== client) {
      throw new BrowserctlError('not_found', `no session ${id}`);
    }
    span.setAttribute('browserctl.session.id', entry.session.id);
    await this.#options.sessions.close(entry.session, 'closed');
    this.#respond(response, span, 200, { closed: entry.session.id });
  }

  #ownedLiveSession(client: string, id: string): Session {
    if (!SESSION_ID_PATTERN.test(id)) {
      throw new BrowserctlError('invalid_request', 'a valid session id is required');
    }
    const session = this.#options.sessions.get(id);
    if (!session || session.client !== client || session.state !== 'ready') {
      throw new BrowserctlError('not_found', `no session ${id}`);
    }
    return session;
  }

  #liveWindow(client: string, id: string, response: ServerResponse, span: Span): void {
    const session = this.#ownedLiveSession(client, id);
    span.setAttribute('browserctl.session.id', session.id);
    const started = streamWindowVideo(session, response, {
      owner: client,
      streams: this.#liveStreams,
    });
    if (!started) {
      throw new BrowserctlError('conflict', 'this session does not support window video');
    }
    span.setAttribute('http.response.status_code', 200);
  }

  #liveScreencast(client: string, id: string, url: URL, response: ServerResponse, span: Span): void {
    const rawStream = url.searchParams.get('stream');
    if (rawStream !== null && rawStream !== 'focused' && rawStream !== 'grid') {
      throw new BrowserctlError('invalid_request', 'stream must be focused or grid');
    }
    const stream = rawStream === 'grid' ? 'grid' : 'focused';
    const session = this.#ownedLiveSession(client, id);
    span.setAttribute('browserctl.session.id', session.id);
    const screencast = this.#options.screencasts.forSession(session);
    if (!screencast || screencast.closed) {
      throw new BrowserctlError('conflict', 'this session does not support screencast live view');
    }
    const started = streamScreencastMjpeg(screencast, response, {
      browser: session.id,
      owner: client,
      stream,
      streams: this.#liveStreams,
    });
    if (!started) {
      throw new BrowserctlError('conflict', 'this session does not support screencast live view');
    }
    span.setAttribute('http.response.status_code', 200);
  }
}
