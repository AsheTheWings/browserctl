// OAuth 2.1 authorization server for MCP clients, backed by the server's configured GitHub owner sign-in.
// Supports RFC 9728 protected resource metadata, RFC 8414 server metadata, RFC 7591 dynamic client registration,
// S256 PKCE, rotating refresh tokens, and RFC 7009 revocation.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { AuditLog } from '../audit.ts';
import { hashToken } from '../auth/tokens.ts';
import { cookieValue, dashboardActor, sameOrigin } from '../dashboard/auth.ts';
import { CALLBACK_PATH, STATE_COOKIE, STATE_SECONDS, type GithubSignIn } from '../dashboard/github.ts';
import { BrowserctlError } from '../errors.ts';
import { readBody, sendJson, type HttpRouter } from '../server/http.ts';
import { Serializer, readJson, writeJson } from '../state/files.ts';
import { inSpan } from '../telemetry/signals.ts';

export const MCP_OAUTH_SCOPE = 'browser:use';
export const OAUTH_CLIENT_PREFIX = 'oauth:';
export const TOKEN_AUTH_METHODS = ['client_secret_post', 'client_secret_basic', 'none'] as const;
export type TokenAuthMethod = (typeof TOKEN_AUTH_METHODS)[number];

const MAX_CLIENT_REDIRECTS = 16;
const MAX_PENDING_CLIENTS = 128;
const MAX_PENDING_AUTHS = 64;
const MAX_CODES = 64;
const MAX_TOKENS = 64;
const MAX_REGISTER_BYTES = 8 * 1024;
const MAX_FORM_BYTES = 16 * 1024;
const MAX_FORM_FIELDS = 32;

const REGISTRATION_MS = 10 * 60 * 1000;
const CLIENT_MS = 90 * 24 * 60 * 60 * 1000;
const PENDING_AUTH_MS = STATE_SECONDS * 1000;
const CODE_MS = 90 * 1000;
const ACCESS_SECONDS = 3600;
const REFRESH_MS = 7 * 24 * 60 * 60 * 1000;

const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

const BROWSER_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; form-action 'none'; frame-ancestors 'none'",
};

interface StoredClient {
  id: string;
  clientName?: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: TokenAuthMethod;
  grantTypes: string[];
  secretSha256?: string;
  registeredAt: number;
  activeUntil: number;
}

interface ClientsFile {
  version: 1;
  clients: StoredClient[];
}

interface StoredToken {
  sha256: string;
  clientId: string;
  subject: string;
  resource: string;
  expiresAt: number;
}

interface TokensFile {
  version: 1;
  access: StoredToken[];
  refresh: StoredToken[];
}

interface PendingAuth {
  clientId: string;
  redirectUri: string;
  clientState: string;
  codeChallenge: string;
  resource: string;
  expiresAt: number;
  githubState?: string;
}

interface AuthCode {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  subject: string;
  expiresAt: number;
}

export interface McpOAuthOptions {
  stateDirectory: string;
  publicBaseUrl: string;
  ownerId: number;
  approvedRedirects: string[];
  github: GithubSignIn;
  audit: AuditLog;
}

export function isOAuthClient(name: string): boolean {
  return name.startsWith(OAUTH_CLIENT_PREFIX);
}

const randomToken = () => randomBytes(32).toString('base64url');
const s256 = (verifier: string) => createHash('sha256').update(verifier, 'ascii').digest('base64url');
const digestHex = (value: string) => hashToken(value).toString('hex');

function equalConstantTime(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function redirectWithParams(base: string, params: Record<string, string>): string {
  const target = new URL(base);
  for (const [key, value] of Object.entries(params)) target.searchParams.set(key, value);
  return target.href;
}

function parseForm(raw: string): Map<string, string> | undefined {
  const fields = new Map<string, string>();
  if (raw === '') return fields;
  const parts = raw.split('&');
  if (parts.length > MAX_FORM_FIELDS) return undefined;
  for (const part of parts) {
    const eq = part.indexOf('=');
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    const rawValue = eq === -1 ? '' : part.slice(eq + 1);
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      value = decodeURIComponent(rawValue.replace(/\+/g, ' '));
    } catch {
      return undefined;
    }
    if (!key || fields.has(key)) return undefined;
    fields.set(key, value);
  }
  return fields;
}

function parseBasicAuth(header: string | undefined): { clientId: string; clientSecret: string } | undefined {
  if (!header || !header.startsWith('Basic ')) return undefined;
  const encoded = header.slice(6);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0) return undefined;
  const decoded = Buffer.from(encoded, 'base64').toString('utf8');
  const sep = decoded.indexOf(':');
  if (sep <= 0) return undefined;
  try {
    const clientId = decodeURIComponent(decoded.slice(0, sep).replace(/\+/g, ' '));
    const clientSecret = decodeURIComponent(decoded.slice(sep + 1).replace(/\+/g, ' '));
    if (!clientId) return undefined;
    return { clientId, clientSecret };
  } catch {
    return undefined;
  }
}

export class McpOAuth {
  readonly #options: McpOAuthOptions;
  readonly #origin: string;
  readonly #issuer: string;
  readonly #resource: string;
  readonly #approvedRedirects: ReadonlySet<string>;
  readonly #clientsPath: string;
  readonly #tokensPath: string;
  readonly #serializer = new Serializer();
  #clients: StoredClient[] = [];
  #accessTokens: StoredToken[] = [];
  #refreshTokens: StoredToken[] = [];
  readonly #pendingAuths = new Map<string, PendingAuth>();
  readonly #githubToConsent = new Map<string, string>();
  readonly #codes = new Map<string, AuthCode>();
  readonly #revokedListeners: Array<(client: string) => void> = [];

  constructor(options: McpOAuthOptions) {
    this.#options = options;
    this.#origin = new URL(options.publicBaseUrl).origin;
    this.#issuer = `${this.#origin}/`;
    this.#resource = `${this.#origin}/mcp`;
    this.#approvedRedirects = new Set(options.approvedRedirects);
    this.#clientsPath = join(options.stateDirectory, 'oauth-clients.json');
    this.#tokensPath = join(options.stateDirectory, 'oauth-tokens.json');
  }

  async load(now = Date.now()): Promise<void> {
    let clientsFile: ClientsFile | undefined;
    try {
      clientsFile = await readJson<ClientsFile>(this.#clientsPath);
    } catch {
      throw new BrowserctlError('internal', 'oauth-clients.json in the state directory is unreadable or malformed');
    }
    if (clientsFile !== undefined) {
      if (clientsFile.version !== 1 || !Array.isArray(clientsFile.clients) || !clientsFile.clients.every((entry) => this.#validStoredClient(entry))) {
        throw new BrowserctlError('internal', 'oauth-clients.json in the state directory is malformed');
      }
      this.#clients = clientsFile.clients.filter((entry) => entry.activeUntil > now && this.#clientRedirectsApproved(entry));
    } else {
      this.#clients = [];
    }

    let tokensFile: TokensFile | undefined;
    try {
      tokensFile = await readJson<TokensFile>(this.#tokensPath);
    } catch {
      throw new BrowserctlError('internal', 'oauth-tokens.json in the state directory is unreadable or malformed');
    }
    if (tokensFile !== undefined) {
      const validToken = (entry: StoredToken) =>
        typeof entry === 'object' && entry !== null &&
        typeof entry.sha256 === 'string' && SHA256_HEX.test(entry.sha256) &&
        typeof entry.clientId === 'string' && entry.clientId.length > 0 &&
        typeof entry.subject === 'string' && entry.subject.length > 0 &&
        typeof entry.resource === 'string' && entry.resource.length > 0 &&
        Number.isSafeInteger(entry.expiresAt);
      if (
        tokensFile.version !== 1 ||
        !Array.isArray(tokensFile.access) || !tokensFile.access.every(validToken) ||
        !Array.isArray(tokensFile.refresh) || !tokensFile.refresh.every(validToken)
      ) {
        throw new BrowserctlError('internal', 'oauth-tokens.json in the state directory is malformed');
      }
      const liveIds = new Set(this.#clients.map((c) => c.id));
      this.#accessTokens = tokensFile.access.filter((entry) => entry.expiresAt > now && entry.resource === this.#resource && liveIds.has(entry.clientId));
      this.#refreshTokens = tokensFile.refresh.filter((entry) => entry.expiresAt > now && entry.resource === this.#resource && liveIds.has(entry.clientId));
    } else {
      this.#accessTokens = [];
      this.#refreshTokens = [];
    }
  }

  mount(router: HttpRouter): void {
    router.route('/.well-known/oauth-protected-resource', (request, response, url) => this.#protectedResource(request, response, url));
    router.route('/.well-known/oauth-authorization-server', (request, response, url) => this.#authorizationServer(request, response, url));
    router.route('/oauth/register', (request, response, url) => this.#register(request, response, url));
    router.route('/oauth/authorize', (request, response, url) => this.#authorize(request, response, url));
    router.route('/oauth/consent', (request, response, url) => this.#consent(request, response, url));
    router.route('/oauth/token', (request, response, url) => this.#token(request, response, url));
    router.route('/oauth/revoke', (request, response, url) => this.#revoke(request, response, url));
  }

  onRevoked(listener: (client: string) => void): void {
    this.#revokedListeners.push(listener);
  }

  wwwAuthenticateHeader(): string {
    return `Bearer error="invalid_token", error_description="Authentication required", resource_metadata="${this.#origin}/.well-known/oauth-protected-resource/mcp"`;
  }

  /** Constant-time bearer lookup returning the OAuth client actor name (`oauth:<id>`) if valid. */
  authenticate(token: string | undefined, now = Date.now()): string | undefined {
    if (!token) return undefined;
    const presented = hashToken(token);
    let matched: StoredToken | undefined;
    for (const entry of this.#accessTokens) {
      if (timingSafeEqual(presented, Buffer.from(entry.sha256, 'hex')) && entry.expiresAt > now && entry.resource === this.#resource && !matched) {
        matched = entry;
      }
    }
    if (!matched) return undefined;
    const client = this.#getClient(matched.clientId, now);
    if (!client) return undefined;
    return `${OAUTH_CLIENT_PREFIX}${client.id}`;
  }

  handlesCallback(url: URL, now = Date.now()): boolean {
    return this.#options.github.pendingPurpose(url, now) === 'mcp';
  }

  async handleGithubCallback(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const now = Date.now();
    this.#pruneMemory(now);
    const states = url.searchParams.getAll('state');
    const githubState = states.length === 1 ? states[0]! : '';
    const consentState = this.#githubToConsent.get(githubState);
    const pending = consentState ? this.#pendingAuths.get(consentState) : undefined;
    if (!consentState || !pending || pending.expiresAt <= now) {
      return this.#plain(response, 400, 'Invalid GitHub sign-in state.');
    }
    this.#githubToConsent.delete(githubState);
    this.#pendingAuths.delete(consentState);

    const redirectParams: Record<string, string> = { state: pending.clientState, iss: this.#issuer };
    let verifiedOwner: number | undefined;
    try {
      verifiedOwner = await inSpan('browserctl.github.sign_in', {}, () =>
        this.#options.github.complete(url, cookieValue(request.headers.cookie, STATE_COOKIE), now),
      );
    } catch (error) {
      if (error instanceof BrowserctlError && error.errorClass === 'invalid_request') {
        return this.#plain(response, 400, error.message);
      }
      redirectParams.error = error instanceof BrowserctlError && error.errorClass === 'unauthorized'
        ? 'access_denied'
        : 'temporarily_unavailable';
    }

    if (verifiedOwner !== undefined) {
      if (verifiedOwner !== this.#options.ownerId) {
        redirectParams.error = 'access_denied';
      } else {
        const activated = await this.#activateClient(pending.clientId, now);
        if (!activated) {
          redirectParams.error = 'temporarily_unavailable';
        } else {
          const code = this.#issueCode(pending, dashboardActor(verifiedOwner), now);
          redirectParams.code = code;
          await this.#options.audit.record(dashboardActor(verifiedOwner), 'oauth.authorize', pending.clientId);
        }
      }
    }

    response.writeHead(303, {
      ...BROWSER_HEADERS,
      location: redirectWithParams(pending.redirectUri, redirectParams),
      'set-cookie': this.#cookie(STATE_COOKIE, '', CALLBACK_PATH, 0),
    }).end();
  }

  #validStoredClient(entry: StoredClient): boolean {
    return (
      typeof entry === 'object' && entry !== null &&
      typeof entry.id === 'string' && entry.id.length > 0 &&
      (entry.clientName === undefined || typeof entry.clientName === 'string') &&
      Array.isArray(entry.redirectUris) && entry.redirectUris.length >= 1 && entry.redirectUris.length <= MAX_CLIENT_REDIRECTS &&
      entry.redirectUris.every((u) => typeof u === 'string') &&
      new Set(entry.redirectUris).size === entry.redirectUris.length &&
      TOKEN_AUTH_METHODS.includes(entry.tokenEndpointAuthMethod) &&
      Array.isArray(entry.grantTypes) && entry.grantTypes.every((g) => g === 'authorization_code' || g === 'refresh_token') &&
      (entry.secretSha256 === undefined || (typeof entry.secretSha256 === 'string' && SHA256_HEX.test(entry.secretSha256))) &&
      Number.isSafeInteger(entry.registeredAt) && Number.isSafeInteger(entry.activeUntil)
    );
  }

  #clientRedirectsApproved(client: StoredClient): boolean {
    return client.redirectUris.length >= 1 && client.redirectUris.every((uri) => this.#approvedRedirects.has(uri));
  }

  #getClient(id: string, now = Date.now()): StoredClient | undefined {
    const client = this.#clients.find((entry) => entry.id === id);
    if (!client || client.activeUntil <= now || !this.#clientRedirectsApproved(client)) return undefined;
    return client;
  }

  #protectedResource(request: IncomingMessage, response: ServerResponse, url: URL): void {
    if (request.method !== 'GET' || (url.pathname !== '/.well-known/oauth-protected-resource' && url.pathname !== '/.well-known/oauth-protected-resource/mcp')) {
      return sendJson(response, 404, { error: 'not found', errorClass: 'not_found' });
    }
    sendJson(response, 200, {
      resource: this.#resource,
      authorization_servers: [this.#issuer],
      scopes_supported: [MCP_OAUTH_SCOPE],
      bearer_methods_supported: ['header'],
    }, { 'cache-control': 'public, max-age=3600' });
  }

  #authorizationServer(request: IncomingMessage, response: ServerResponse, url: URL): void {
    if (request.method !== 'GET' || url.pathname !== '/.well-known/oauth-authorization-server') {
      return sendJson(response, 404, { error: 'not found', errorClass: 'not_found' });
    }
    sendJson(response, 200, {
      issuer: this.#issuer,
      authorization_endpoint: `${this.#origin}/oauth/authorize`,
      token_endpoint: `${this.#origin}/oauth/token`,
      revocation_endpoint: `${this.#origin}/oauth/revoke`,
      registration_endpoint: `${this.#origin}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: [...TOKEN_AUTH_METHODS],
      revocation_endpoint_auth_methods_supported: [...TOKEN_AUTH_METHODS],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: [MCP_OAUTH_SCOPE],
      authorization_response_iss_parameter_supported: true,
    });
  }

  async #register(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    if (url.pathname !== '/oauth/register') return sendJson(response, 404, { error: 'not found', errorClass: 'not_found' });
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'invalid_request' }, { allow: 'POST' });
    const contentType = (request.headers['content-type'] ?? '').split(';', 1)[0]!.trim().toLowerCase();
    if (contentType !== 'application/json') return sendJson(response, 400, { error: 'invalid_client_metadata' });
    let raw: Buffer;
    try {
      raw = await readBody(request, MAX_REGISTER_BYTES);
    } catch {
      return sendJson(response, 400, { error: 'invalid_client_metadata' });
    }
    let metadata: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      metadata = parsed as Record<string, unknown>;
    } catch {
      return sendJson(response, 400, { error: 'invalid_client_metadata' });
    }

    const uris = metadata.redirect_uris;
    if (
      !Array.isArray(uris) ||
      uris.length < 1 ||
      uris.length > MAX_CLIENT_REDIRECTS ||
      uris.some((uri) => typeof uri !== 'string' || !this.#approvedRedirects.has(uri)) ||
      new Set(uris).size !== uris.length
    ) {
      return sendJson(response, 400, { error: 'invalid_redirect_uri' });
    }

    const authMethod = metadata.token_endpoint_auth_method ?? 'client_secret_post';
    if (typeof authMethod !== 'string' || !(TOKEN_AUTH_METHODS as readonly string[]).includes(authMethod)) {
      return sendJson(response, 400, { error: 'invalid_client_metadata' });
    }
    const responseTypes = metadata.response_types ?? ['code'];
    if (!Array.isArray(responseTypes) || responseTypes.length !== 1 || responseTypes[0] !== 'code') {
      return sendJson(response, 400, { error: 'invalid_client_metadata' });
    }
    const grantTypes = metadata.grant_types ?? ['authorization_code'];
    if (
      !Array.isArray(grantTypes) ||
      grantTypes.length === 0 ||
      grantTypes.some((g) => g !== 'authorization_code' && g !== 'refresh_token') ||
      !grantTypes.includes('authorization_code') ||
      new Set(grantTypes).size !== grantTypes.length
    ) {
      return sendJson(response, 400, { error: 'invalid_client_metadata' });
    }
    if (metadata.scope !== undefined && (typeof metadata.scope !== 'string' || (metadata.scope !== '' && metadata.scope !== MCP_OAUTH_SCOPE))) {
      return sendJson(response, 400, { error: 'invalid_client_metadata' });
    }
    const clientName = typeof metadata.client_name === 'string' && metadata.client_name.trim().length > 0 && metadata.client_name.length <= 128
      ? metadata.client_name.trim()
      : undefined;

    const now = Date.now();
    const id = `bctl_${randomBytes(16).toString('hex')}`;
    const rawSecret = authMethod === 'none' ? undefined : randomToken();
    const record: StoredClient = {
      id,
      ...(clientName && { clientName }),
      redirectUris: uris as string[],
      tokenEndpointAuthMethod: authMethod as TokenAuthMethod,
      grantTypes: grantTypes as string[],
      ...(rawSecret && { secretSha256: digestHex(rawSecret) }),
      registeredAt: now,
      activeUntil: now + REGISTRATION_MS,
    };

    try {
      await this.#serializer.run(async () => {
        const live = this.#clients.filter((entry) => entry.activeUntil > now);
        const pendingCount = live.filter((entry) => entry.activeUntil === entry.registeredAt + REGISTRATION_MS).length;
        if (pendingCount >= MAX_PENDING_CLIENTS) throw new BrowserctlError('capacity', 'registration capacity is temporarily unavailable');
        const next = [...live, record];
        await writeJson(this.#clientsPath, { version: 1, clients: next } satisfies ClientsFile);
        this.#clients = next;
      });
    } catch (error) {
      if (error instanceof BrowserctlError && error.errorClass === 'capacity') {
        return sendJson(response, 400, { error: 'invalid_client_metadata', error_description: error.message });
      }
      return sendJson(response, 503, { error: 'temporarily_unavailable' });
    }

    await this.#options.audit.record('browserctl', 'oauth.register', id, ...(clientName ? [{ client_name: clientName }] : []));
    sendJson(response, 201, {
      client_id: id,
      ...(rawSecret && { client_secret: rawSecret, client_secret_expires_at: 0 }),
      client_id_issued_at: Math.floor(now / 1000),
      ...(clientName && { client_name: clientName }),
      redirect_uris: record.redirectUris,
      grant_types: record.grantTypes,
      response_types: ['code'],
      token_endpoint_auth_method: record.tokenEndpointAuthMethod,
      scope: MCP_OAUTH_SCOPE,
    }, { pragma: 'no-cache' });
  }

  #authorize(request: IncomingMessage, response: ServerResponse, url: URL): void {
    if (url.pathname !== '/oauth/authorize') return sendJson(response, 404, { error: 'not found', errorClass: 'not_found' });
    if (request.method !== 'GET') return this.#plain(response, 405, 'Method not allowed');

    const now = Date.now();
    this.#pruneMemory(now);
    const single = (name: string): string | undefined => {
      const values = url.searchParams.getAll(name);
      return values.length === 1 ? values[0]! : undefined;
    };
    const clientId = single('client_id');
    if (!clientId) return this.#plain(response, 400, 'Missing client_id');
    const client = this.#getClient(clientId, now);
    if (!client) return this.#plain(response, 400, 'Unknown or expired OAuth client');

    const redirectValues = url.searchParams.getAll('redirect_uri');
    let redirectUri: string | undefined;
    if (redirectValues.length === 0) {
      if (client.redirectUris.length === 1) redirectUri = client.redirectUris[0]!;
    } else if (redirectValues.length === 1 && client.redirectUris.includes(redirectValues[0]!)) {
      redirectUri = redirectValues[0]!;
    }
    if (!redirectUri) return this.#plain(response, 400, 'Invalid redirect_uri');

    const state = single('state');
    const fail = (error: string, description: string) => {
      const params: Record<string, string> = { error, error_description: description, iss: this.#issuer };
      if (state) params.state = state;
      response.writeHead(302, { ...BROWSER_HEADERS, location: redirectWithParams(redirectUri, params) }).end();
    };

    if (single('response_type') !== 'code') return fail('unsupported_response_type', 'Only authorization code flow is supported');
    if (!state) return fail('invalid_request', 'OAuth state is required');
    const challenge = single('code_challenge');
    const method = single('code_challenge_method');
    if (method !== 'S256' || !challenge || !CHALLENGE.test(challenge)) {
      return fail('invalid_request', 'An S256 PKCE code challenge is required');
    }
    const scopes = url.searchParams.getAll('scope');
    if (scopes.length > 1 || (scopes.length === 1 && scopes[0] !== '' && scopes[0] !== MCP_OAUTH_SCOPE)) {
      return fail('invalid_scope', `Required scope is ${MCP_OAUTH_SCOPE}`);
    }
    const resources = url.searchParams.getAll('resource');
    if (resources.length > 1 || (resources.length === 1 && resources[0] !== this.#resource)) {
      return fail('invalid_target', 'Request the Browserctl MCP resource URL');
    }
    if (this.#pendingAuths.size >= MAX_PENDING_AUTHS) {
      return fail('temporarily_unavailable', 'Too many pending sign-ins');
    }

    const consentState = randomToken();
    this.#pendingAuths.set(consentState, {
      clientId: client.id,
      redirectUri,
      clientState: state,
      codeChallenge: challenge,
      resource: this.#resource,
      expiresAt: now + PENDING_AUTH_MS,
    });
    const consentUrl = `${this.#origin}/oauth/consent?${new URLSearchParams({ state: consentState })}`;
    response.writeHead(302, { ...BROWSER_HEADERS, location: consentUrl }).end();
  }

  #consent(request: IncomingMessage, response: ServerResponse, url: URL): void {
    if (url.pathname !== '/oauth/consent') return sendJson(response, 404, { error: 'not found', errorClass: 'not_found' });
    const now = Date.now();
    this.#pruneMemory(now);
    const states = url.searchParams.getAll('state');
    if (states.length !== 1) return this.#plain(response, 400, 'Invalid sign-in link.');
    const consentState = states[0]!;
    const pending = this.#pendingAuths.get(consentState);
    if (!pending || pending.expiresAt <= now || pending.githubState !== undefined) {
      return this.#plain(response, 400, 'Sign-in link expired. Start again in your MCP client.');
    }

    if (request.method === 'GET') {
      const body =
        '<!doctype html><html lang=en><meta charset=utf-8>' +
        '<title>Browserctl MCP sign-in</title>' +
        '<h1>Browserctl MCP sign-in</h1>' +
        '<p>Signing in grants your MCP client browser and allowed loopback access.</p>' +
        '<form method=post><button>Continue with GitHub</button></form></html>';
      response.writeHead(200, {
        ...BROWSER_HEADERS,
        'content-type': 'text/html; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'referrer-policy': 'same-origin',
        // Omit form-action: Chromium enforces it across the full redirect chain, including client redirects after redirect_uri.
        'content-security-policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      }).end(body);
      return;
    }

    if (request.method !== 'POST') return this.#plain(response, 405, 'Method not allowed');
    if (!sameOrigin(request, this.#origin)) return this.#plain(response, 403, 'Invalid sign-in origin.');

    const { location, browser, state: githubState } = this.#options.github.start(now, 'mcp');
    pending.githubState = githubState;
    this.#githubToConsent.set(githubState, consentState);
    response.writeHead(303, {
      ...BROWSER_HEADERS,
      location,
      'set-cookie': this.#cookie(STATE_COOKIE, browser, CALLBACK_PATH, STATE_SECONDS),
    }).end();
  }

  async #token(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    if (url.pathname !== '/oauth/token') return sendJson(response, 404, { error: 'not found', errorClass: 'not_found' });
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'invalid_request' }, { allow: 'POST' });
    const fields = await this.#readFormBody(request);
    if (!fields) return sendJson(response, 400, { error: 'invalid_request' });

    const now = Date.now();
    this.#pruneMemory(now);
    const client = this.#authenticateClient(request, fields, now);
    if (!client) {
      return sendJson(response, 401, { error: 'invalid_client' }, { 'www-authenticate': 'Basic' });
    }

    const resource = fields.get('resource');
    if (resource !== undefined && resource !== this.#resource) {
      return sendJson(response, 400, { error: 'invalid_target' });
    }

    const grantType = fields.get('grant_type');
    if (grantType === 'authorization_code') {
      const codeValue = fields.get('code');
      const verifier = fields.get('code_verifier');
      const redirectUri = fields.get('redirect_uri');
      if (!codeValue || !verifier || !VERIFIER.test(verifier)) {
        return sendJson(response, 400, { error: 'invalid_grant' });
      }
      const code = this.#codes.get(codeValue);
      this.#codes.delete(codeValue);
      if (
        !code ||
        code.expiresAt <= now ||
        code.clientId !== client.id ||
        (redirectUri !== undefined && redirectUri !== code.redirectUri) ||
        !equalConstantTime(s256(verifier), code.codeChallenge)
      ) {
        return sendJson(response, 400, { error: 'invalid_grant' });
      }
      const refreshUntil = client.grantTypes.includes('refresh_token') ? now + REFRESH_MS : undefined;
      const issued = await this.#issueTokens(client.id, code.subject, code.resource, now, refreshUntil);
      await this.#options.audit.record(code.subject, 'oauth.token', client.id, { grant_type: 'authorization_code' });
      return sendJson(response, 200, issued, { pragma: 'no-cache' });
    }

    if (grantType === 'refresh_token') {
      if (!client.grantTypes.includes('refresh_token')) {
        return sendJson(response, 400, { error: 'unauthorized_client' });
      }
      const rawRefresh = fields.get('refresh_token');
      const scope = fields.get('scope');
      if (scope !== undefined && scope !== '' && scope !== MCP_OAUTH_SCOPE) {
        return sendJson(response, 400, { error: 'invalid_scope' });
      }
      if (!rawRefresh) return sendJson(response, 400, { error: 'invalid_grant' });
      const presented = hashToken(rawRefresh);
      let held: StoredToken | undefined;
      await this.#serializer.run(async () => {
        const idx = this.#refreshTokens.findIndex(
          (entry) => timingSafeEqual(presented, Buffer.from(entry.sha256, 'hex')) && entry.clientId === client.id && entry.expiresAt > now,
        );
        if (idx === -1) return;
        held = this.#refreshTokens[idx]!;
        const nextRefresh = this.#refreshTokens.filter((_, i) => i !== idx && _.expiresAt > now);
        const nextAccess = this.#accessTokens.filter((entry) => entry.expiresAt > now);
        await writeJson(this.#tokensPath, { version: 1, access: nextAccess, refresh: nextRefresh } satisfies TokensFile);
        this.#accessTokens = nextAccess;
        this.#refreshTokens = nextRefresh;
      });
      if (!held) return sendJson(response, 400, { error: 'invalid_grant' });
      const issued = await this.#issueTokens(held.clientId, held.subject, held.resource, now, held.expiresAt);
      await this.#options.audit.record(held.subject, 'oauth.token', client.id, { grant_type: 'refresh_token' });
      return sendJson(response, 200, issued, { pragma: 'no-cache' });
    }

    sendJson(response, 400, { error: 'unsupported_grant_type' });
  }

  async #revoke(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    if (url.pathname !== '/oauth/revoke') return sendJson(response, 404, { error: 'not found', errorClass: 'not_found' });
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'invalid_request' }, { allow: 'POST' });
    const fields = await this.#readFormBody(request);
    if (!fields) return sendJson(response, 400, { error: 'invalid_request' });

    const now = Date.now();
    const client = this.#authenticateClient(request, fields, now);
    if (!client) {
      return sendJson(response, 401, { error: 'invalid_client' }, { 'www-authenticate': 'Basic' });
    }
    const rawToken = fields.get('token');
    if (!rawToken) return sendJson(response, 400, { error: 'invalid_request' });

    const presented = hashToken(rawToken);
    let revoked = false;
    let remainingAccessForClient = 0;
    await this.#serializer.run(async () => {
      const nextAccess = this.#accessTokens.filter((entry) => {
        const match = entry.clientId === client.id && timingSafeEqual(presented, Buffer.from(entry.sha256, 'hex'));
        if (match) revoked = true;
        return !match && entry.expiresAt > now;
      });
      const nextRefresh = this.#refreshTokens.filter((entry) => {
        const match = entry.clientId === client.id && timingSafeEqual(presented, Buffer.from(entry.sha256, 'hex'));
        if (match) revoked = true;
        return !match && entry.expiresAt > now;
      });
      if (revoked) {
        await writeJson(this.#tokensPath, { version: 1, access: nextAccess, refresh: nextRefresh } satisfies TokensFile);
        this.#accessTokens = nextAccess;
        this.#refreshTokens = nextRefresh;
      }
      remainingAccessForClient = this.#accessTokens.filter((entry) => entry.clientId === client.id && entry.expiresAt > now).length;
    });

    if (revoked) {
      await this.#options.audit.record(`${OAUTH_CLIENT_PREFIX}${client.id}`, 'oauth.revoke', client.id);
      if (remainingAccessForClient === 0) {
        for (const listener of this.#revokedListeners) listener(`${OAUTH_CLIENT_PREFIX}${client.id}`);
      }
    }
    sendJson(response, 200, {});
  }

  async #readFormBody(request: IncomingMessage): Promise<Map<string, string> | undefined> {
    const contentType = (request.headers['content-type'] ?? '').split(';', 1)[0]!.trim().toLowerCase();
    if (contentType !== 'application/x-www-form-urlencoded') return undefined;
    try {
      const body = await readBody(request, MAX_FORM_BYTES);
      return parseForm(body.toString('utf8'));
    } catch {
      return undefined;
    }
  }

  #authenticateClient(request: IncomingMessage, fields: Map<string, string>, now: number): StoredClient | undefined {
    const basic = parseBasicAuth(request.headers.authorization);
    const hasBasicHeader = typeof request.headers.authorization === 'string' && request.headers.authorization.startsWith('Basic ');
    if (hasBasicHeader && !basic) return undefined;
    const formClientId = fields.get('client_id');
    const formSecret = fields.get('client_secret');
    if (basic && formClientId && formClientId !== basic.clientId) return undefined;
    const clientId = basic?.clientId ?? formClientId;
    if (!clientId) return undefined;
    const client = this.#getClient(clientId, now);
    if (!client) return undefined;

    if (client.tokenEndpointAuthMethod === 'none') {
      if (basic || formSecret !== undefined) return undefined;
      return client;
    }
    if (!client.secretSha256) return undefined;
    if (client.tokenEndpointAuthMethod === 'client_secret_basic') {
      if (!basic || formSecret !== undefined) return undefined;
      return timingSafeEqual(hashToken(basic.clientSecret), Buffer.from(client.secretSha256, 'hex')) ? client : undefined;
    }
    // client_secret_post: accept form secret; also reject conflicting Basic header.
    if (basic || formSecret === undefined) return undefined;
    return timingSafeEqual(hashToken(formSecret), Buffer.from(client.secretSha256, 'hex')) ? client : undefined;
  }

  async #activateClient(clientId: string, now: number): Promise<boolean> {
    let ok = false;
    await this.#serializer.run(async () => {
      const next = this.#clients.map((entry) => {
        if (entry.id !== clientId || entry.activeUntil <= now || !this.#clientRedirectsApproved(entry)) return entry;
        ok = true;
        return { ...entry, activeUntil: now + CLIENT_MS };
      }).filter((entry) => entry.activeUntil > now);
      if (ok) {
        await writeJson(this.#clientsPath, { version: 1, clients: next } satisfies ClientsFile);
        this.#clients = next;
      }
    });
    return ok;
  }

  #issueCode(pending: PendingAuth, subject: string, now: number): string {
    for (const [key, entry] of this.#codes) if (entry.expiresAt <= now) this.#codes.delete(key);
    if (this.#codes.size >= MAX_CODES) this.#codes.delete(this.#codes.keys().next().value!);
    const code = randomToken();
    this.#codes.set(code, {
      code,
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      resource: pending.resource,
      subject,
      expiresAt: now + CODE_MS,
    });
    return code;
  }

  async #issueTokens(
    clientId: string,
    subject: string,
    resource: string,
    now: number,
    refreshUntil: number | undefined,
  ): Promise<{ access_token: string; token_type: 'Bearer'; expires_in: number; scope: string; refresh_token?: string }> {
    const accessRaw = randomToken();
    const refreshRaw = refreshUntil !== undefined ? randomToken() : undefined;
    await this.#serializer.run(async () => {
      const nextAccess = this.#accessTokens.filter((entry) => entry.expiresAt > now);
      while (nextAccess.length >= MAX_TOKENS) nextAccess.shift();
      nextAccess.push({ sha256: digestHex(accessRaw), clientId, subject, resource, expiresAt: now + ACCESS_SECONDS * 1000 });

      const nextRefresh = this.#refreshTokens.filter((entry) => entry.expiresAt > now);
      if (refreshRaw !== undefined && refreshUntil !== undefined) {
        while (nextRefresh.length >= MAX_TOKENS) nextRefresh.shift();
        nextRefresh.push({ sha256: digestHex(refreshRaw), clientId, subject, resource, expiresAt: refreshUntil });
      }
      await writeJson(this.#tokensPath, { version: 1, access: nextAccess, refresh: nextRefresh } satisfies TokensFile);
      this.#accessTokens = nextAccess;
      this.#refreshTokens = nextRefresh;
    });
    return {
      access_token: accessRaw,
      token_type: 'Bearer',
      expires_in: ACCESS_SECONDS,
      scope: MCP_OAUTH_SCOPE,
      ...(refreshRaw !== undefined && { refresh_token: refreshRaw }),
    };
  }

  #pruneMemory(now: number): void {
    for (const [key, entry] of this.#pendingAuths) {
      if (entry.expiresAt <= now) {
        if (entry.githubState) this.#githubToConsent.delete(entry.githubState);
        this.#pendingAuths.delete(key);
      }
    }
    for (const [key, entry] of this.#codes) if (entry.expiresAt <= now) this.#codes.delete(key);
  }

  #cookie(name: string, value: string, path: string, seconds: number): string {
    const secure = new URL(this.#origin).protocol === 'https:' ? '; Secure' : '';
    return `${name}=${value}; HttpOnly; SameSite=Lax; Path=${path}; Max-Age=${seconds}${secure}`;
  }

  #plain(response: ServerResponse, status: number, text: string): void {
    response.writeHead(status, {
      ...BROWSER_HEADERS,
      'content-type': 'text/plain; charset=utf-8',
      'content-length': Buffer.byteLength(text),
    }).end(text);
  }
}
