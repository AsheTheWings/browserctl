import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { BrowserctlServer } from '../../src/server/server.ts';
import { fakeGithub, signIn } from '../support/github.ts';
import { runDirectory, testConfig } from '../support/server.ts';
import { assertCataloged, memoryTelemetry } from '../support/telemetry.ts';

const REDIRECT_A = 'https://oauth-redirect.example/r/custom-app';
const REDIRECT_B = 'https://oauth-redirect-sandbox.example/r/custom-app';
const VERIFIER = 'a'.repeat(43);
const CHALLENGE = createHash('sha256').update(VERIFIER, 'ascii').digest('base64url');
const MCP_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

describe('MCP OAuth 2.1 endpoint', () => {
  let run: { path: string; remove: () => Promise<void> };
  let server: BrowserctlServer;
  let telemetry: ReturnType<typeof memoryTelemetry>;
  let base: string;
  let publicOrigin: string;
  let github: ReturnType<typeof fakeGithub>;

  async function startServer(redirects: string[] = [REDIRECT_A, REDIRECT_B], fixedOrigin?: string) {
    github = fakeGithub();
    if (!fixedOrigin) {
      const probe = new BrowserctlServer(testConfig(run.path, { mcpOAuthRedirectUris: redirects }), github.request);
      await probe.start();
      const boundPort = probe.port;
      await probe.stop();
      publicOrigin = `http://127.0.0.1:${boundPort}`;
      const live = new BrowserctlServer(
        testConfig(run.path, { port: boundPort, publicBaseUrl: publicOrigin, mcpOAuthRedirectUris: redirects }),
        github.request,
      );
      await live.start();
      base = `http://127.0.0.1:${live.port}`;
      return live;
    }
    const live = new BrowserctlServer(
      testConfig(run.path, { port: 0, publicBaseUrl: fixedOrigin, mcpOAuthRedirectUris: redirects }),
      github.request,
    );
    await live.start();
    base = `http://127.0.0.1:${live.port}`;
    return live;
  }

  beforeEach(async () => {
    telemetry = memoryTelemetry();
    run = await runDirectory('mo-');
    server = await startServer();
  });

  afterEach(async () => {
    await server.stop();
    await telemetry.restore();
    await run.remove();
  });

  async function registerClient(overrides: Record<string, unknown> = {}) {
    return fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Synthetic MCP Client',
        redirect_uris: [REDIRECT_A, REDIRECT_B],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'client_secret_post',
        ...overrides,
      }),
    });
  }

  async function authorizeAndGetCode(clientId: string, redirectUri = REDIRECT_A, githubCode = 'owner') {
    const query = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      state: 'client-state-1',
      scope: 'browser:use',
      resource: `${base}/mcp`,
      code_challenge: CHALLENGE,
      code_challenge_method: 'S256',
    });
    const start = await fetch(`${base}/oauth/authorize?${query}`, { redirect: 'manual' });
    assert.equal(start.status, 302);
    const consentUrl = new URL(start.headers.get('location')!);
    assert.equal(consentUrl.pathname, '/oauth/consent');

    const consentPage = await fetch(consentUrl.href, { redirect: 'manual' });
    assert.equal(consentPage.status, 200);
    assert.equal(consentPage.headers.get('referrer-policy'), 'same-origin');
    const consentCsp = consentPage.headers.get('content-security-policy')!;
    assert.equal(consentCsp, "default-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    assert.doesNotMatch(consentCsp, /\bform-action\b/);

    // Cross-origin POST to consent is rejected (login CSRF defense).
    const badOrigin = await fetch(consentUrl.href, { method: 'POST', headers: { origin: 'https://evil.example' }, redirect: 'manual' });
    assert.equal(badOrigin.status, 403);

    const proceed = await fetch(consentUrl.href, { method: 'POST', headers: { origin: base }, redirect: 'manual' });
    assert.equal(proceed.status, 303);
    assert.equal(proceed.headers.get('referrer-policy'), 'no-referrer');
    const cookie = proceed.headers.get('set-cookie')!.split(';')[0]!;
    const githubAuth = new URL(proceed.headers.get('location')!);
    assert.equal(githubAuth.origin + githubAuth.pathname, 'https://github.com/login/oauth/authorize');
    assert.equal(githubAuth.searchParams.get('code_challenge_method'), 'S256');
    const callback = new URL(githubAuth.searchParams.get('redirect_uri')!);
    assert.equal(callback.pathname, '/dashboard/login/callback');
    callback.searchParams.set('state', githubAuth.searchParams.get('state')!);
    callback.searchParams.set('code', githubCode);

    const finished = await fetch(`${base}${callback.pathname}${callback.search}`, { headers: { cookie }, redirect: 'manual' });
    assert.equal(finished.status, 303);
    return new URL(finished.headers.get('location')!);
  }

  it('advertises metadata, completes multi-URI DCR + PKCE + GitHub owner sign-in, and drives stateless MCP', async () => {
    // HEAD and POST /mcp without token advertise resource_metadata.
    for (const method of ['HEAD', 'POST']) {
      const challenge = await fetch(`${base}/mcp`, { method });
      assert.equal(challenge.status, 401);
      assert.match(challenge.headers.get('www-authenticate')!, /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp"/);
    }

    const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json() as Record<string, unknown>;
    const asm = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json() as Record<string, unknown>;
    assert.equal(prm.resource, `${base}/mcp`);
    assert.deepEqual(prm.authorization_servers, [`${base}/`]);
    assert.equal(asm.issuer, `${base}/`);
    assert.equal(asm.registration_endpoint, `${base}/oauth/register`);

    // Rejects unapproved, empty, and duplicate redirect_uris.
    for (const bad of [[], [REDIRECT_A, REDIRECT_A], [REDIRECT_A, 'https://other.example/cb'], ['https://other.example/cb']]) {
      const rejected = await registerClient({ redirect_uris: bad });
      assert.equal(rejected.status, 400);
      assert.equal((await rejected.json() as { error: string }).error, 'invalid_redirect_uri');
    }

    // Registers multi-URI client cleanly.
    const registered = await registerClient();
    assert.equal(registered.status, 201);
    assert.equal(registered.headers.get('cache-control'), 'no-store');
    const client = await registered.json() as { client_id: string; client_secret: string; redirect_uris: string[] };
    assert.deepEqual(client.redirect_uris, [REDIRECT_A, REDIRECT_B]);

    // Normal dashboard GitHub sign-in still works alongside MCP OAuth on the shared callback path.
    const dashboardCookie = await signIn(base);
    assert.match(dashboardCookie, /^browserctl_dashboard=/);

    // Wrong GitHub account is denied.
    const deniedRedirect = await authorizeAndGetCode(client.client_id, REDIRECT_B, 'other-user');
    assert.equal(deniedRedirect.searchParams.get('error'), 'access_denied');
    assert.equal(deniedRedirect.searchParams.get('code'), null);

    // Owner sign-in succeeds and issues an authorization code.
    const callbackRedirect = await authorizeAndGetCode(client.client_id, REDIRECT_B, 'owner');
    assert.equal(callbackRedirect.origin + callbackRedirect.pathname, REDIRECT_B);
    assert.equal(callbackRedirect.searchParams.get('state'), 'client-state-1');
    assert.equal(callbackRedirect.searchParams.get('iss'), `${base}/`);
    const code = callbackRedirect.searchParams.get('code')!;
    assert.ok(code);

    // Wrong PKCE verifier and wrong client_secret fail.
    const badSecret = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code, redirect_uri: REDIRECT_B, code_verifier: VERIFIER,
        client_id: client.client_id, client_secret: 'wrong-secret',
      }),
    });
    assert.equal(badSecret.status, 401);

    const wrongResource = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code, redirect_uri: REDIRECT_B, code_verifier: VERIFIER,
        client_id: client.client_id, client_secret: client.client_secret, resource: 'https://other.example/mcp',
      }),
    });
    assert.equal(wrongResource.status, 400);
    assert.equal((await wrongResource.json() as { error: string }).error, 'invalid_target');

    // Exchange code cleanly (omitted resource inherits bound MCP resource).
    const exchanged = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code, redirect_uri: REDIRECT_B, code_verifier: VERIFIER,
        client_id: client.client_id, client_secret: client.client_secret,
      }),
    });
    assert.equal(exchanged.status, 200);
    const tokens = await exchanged.json() as { access_token: string; refresh_token: string; token_type: string; scope: string };
    assert.equal(tokens.token_type, 'Bearer');
    assert.equal(tokens.scope, 'browser:use');
    assert.ok(tokens.access_token && tokens.refresh_token);

    // Code cannot be replayed.
    const replay = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code, redirect_uri: REDIRECT_B, code_verifier: VERIFIER,
        client_id: client.client_id, client_secret: client.client_secret,
      }),
    });
    assert.equal(replay.status, 400);

    // Call /mcp with the OAuth Bearer token: stateless session_id tools are advertised and sessions_list is denied.
    const initResp = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${tokens.access_token}` },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      }),
    });
    assert.equal(initResp.status, 200);
    const mcpSessionId = initResp.headers.get('mcp-session-id')!;
    assert.ok(mcpSessionId);

    const listResp = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${tokens.access_token}`, 'mcp-session-id': mcpSessionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    assert.equal(listResp.status, 200);
    const listText = await listResp.text();
    assert.match(listText, /"session_id"/);

    // Cross-client session management remains denied for OAuth clients.
    const sessionsListResp = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${tokens.access_token}`, 'mcp-session-id': mcpSessionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'sessions_list', arguments: {} } }),
    });
    assert.equal(sessionsListResp.status, 200);
    assert.match(await sessionsListResp.text(), /cannot manage sessions/);

    // Rotating refresh token works and invalidates old refresh token.
    const refreshed = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token', refresh_token: tokens.refresh_token,
        client_id: client.client_id, client_secret: client.client_secret,
      }),
    });
    assert.equal(refreshed.status, 200);
    const renewed = await refreshed.json() as { access_token: string; refresh_token: string };
    assert.notEqual(renewed.refresh_token, tokens.refresh_token);

    const oldRefreshReplay = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token', refresh_token: tokens.refresh_token,
        client_id: client.client_id, client_secret: client.client_secret,
      }),
    });
    assert.equal(oldRefreshReplay.status, 400);

    // Persisted OAuth tokens survive a server restart.
    await server.stop();
    server = await startServer([REDIRECT_A, REDIRECT_B], publicOrigin);
    const afterRestart = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${renewed.access_token}` },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 4, method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      }),
    });
    assert.equal(afterRestart.status, 200);

    // Revoking token immediately blocks /mcp.
    const revoked = await fetch(`${base}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        token: renewed.access_token, client_id: client.client_id, client_secret: client.client_secret,
      }),
    });
    assert.equal(revoked.status, 200);
    const afterRevoke = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${renewed.access_token}` },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 5, method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      }),
    });
    assert.equal(afterRevoke.status, 401);

    // Narrowing approved redirect URIs invalidates clients holding removed URIs.
    await server.stop();
    server = await startServer([REDIRECT_A], publicOrigin);
    const narrowedToken = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${tokens.access_token}` },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 6, method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      }),
    });
    assert.equal(narrowedToken.status, 401);

    const recorded = await telemetry.collect();
    assertCataloged(recorded);
    const serialized = JSON.stringify(recorded);
    for (const secret of [client.client_secret, tokens.access_token, tokens.refresh_token, renewed.access_token, renewed.refresh_token, code]) {
      assert.ok(!serialized.includes(secret), 'telemetry must not leak OAuth secrets');
    }
  });

  it('supports client_secret_basic and public (none) clients cleanly', async () => {
    const basicReg = await registerClient({ redirect_uris: [REDIRECT_A], token_endpoint_auth_method: 'client_secret_basic' });
    assert.equal(basicReg.status, 201);
    const basicClient = await basicReg.json() as { client_id: string; client_secret: string };
    const basicCode = (await authorizeAndGetCode(basicClient.client_id, REDIRECT_A)).searchParams.get('code')!;
    const basicHeader = 'Basic ' + Buffer.from(`${encodeURIComponent(basicClient.client_id)}:${encodeURIComponent(basicClient.client_secret)}`).toString('base64');
    const basicToken = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: basicHeader },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: basicCode, redirect_uri: REDIRECT_A, code_verifier: VERIFIER }),
    });
    assert.equal(basicToken.status, 200);

    const pubReg = await registerClient({ redirect_uris: [REDIRECT_A], token_endpoint_auth_method: 'none' });
    assert.equal(pubReg.status, 201);
    const pubClient = await pubReg.json() as { client_id: string; client_secret?: string };
    assert.equal(pubClient.client_secret, undefined);
    const pubCode = (await authorizeAndGetCode(pubClient.client_id, REDIRECT_A)).searchParams.get('code')!;
    const pubToken = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: pubCode, redirect_uri: REDIRECT_A, code_verifier: VERIFIER, client_id: pubClient.client_id }),
    });
    assert.equal(pubToken.status, 200);
  });
});
