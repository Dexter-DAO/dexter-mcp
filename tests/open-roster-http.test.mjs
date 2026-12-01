import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  SignJWT,
  exportJWK,
  generateKeyPair,
} from 'jose';
import { OPEN_TOOL_NAMES, openToolNamesForRail } from '../lib/open-tool-contracts.mjs';
import { dynamicStockV2Fixture } from './fixtures/governed-stock-v2.fixtures.mjs';
import {
  OPEN_MCP_PRM,
  OPEN_MCP_VAULT_AUDIENCE,
  VAULT_WWW_AUTHENTICATE,
  buildVaultWwwAuthenticate,
} from '../lib/open-tool-auth.mjs';

// These sessions sign in on the Vault rail, which never lists dexter_account.
const VAULT_SESSION_TOOL_NAMES = openToolNamesForRail('vault');
const PUBLIC_TOOL_NAMES = VAULT_SESSION_TOOL_NAMES.filter(name => name !== 'dexter_trade');

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ENTRYPOINT = fileURLToPath(new URL('../open-mcp-server.mjs', import.meta.url));
const INITIALIZE_MESSAGE = Object.freeze({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'opendexter-runtime-test', version: '1.0.0' },
  },
});

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address());
    });
  });
}

function closeServer(server) {
  if (!server?.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function reservePort() {
  const probe = createNetServer();
  const address = await listen(probe);
  const port = typeof address === 'object' && address ? address.port : null;
  await closeServer(probe);
  assert.ok(port);
  return port;
}

async function waitForStartup(child, port, output) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (output.text.includes(`listening on :${port}`)) return;
    if (child.exitCode !== null) {
      throw new Error(`OpenDexter exited before startup: ${output.text}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`OpenDexter did not start: ${output.text}`);
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([
    once(child, 'exit'),
    new Promise((resolve) => setTimeout(resolve, 2_000)),
  ]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function closeClient(client) {
  if (!client) return;
  await client.close().catch(() => undefined);
}

async function readJsonBody(request) {
  let raw = '';
  for await (const chunk of request) raw += chunk;
  return JSON.parse(raw || '{}');
}

async function startRuntimeFixture({
  publicJwk,
  handleDependency,
  isJwksAvailable = () => true,
  runtimeEnv = {},
}) {
  const dependencyServer = createHttpServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (request.method === 'GET' && url.pathname === '/jwks') {
        if (!isJwksAvailable()) {
          response.writeHead(503, {
            'content-type': 'application/json',
            'cache-control': 'no-store',
          });
          response.end(JSON.stringify({ error: 'jwks_unavailable' }));
          return;
        }
        response.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        });
        response.end(JSON.stringify({ keys: [publicJwk] }));
        return;
      }
      if (await handleDependency(request, response, url)) return;
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: false }));
    } catch (error) {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: String(error) }));
    }
  });
  const dependencyAddress = await listen(dependencyServer);
  const dependencyPort = typeof dependencyAddress === 'object' && dependencyAddress
    ? dependencyAddress.port
    : null;
  assert.ok(dependencyPort);
  const dependencyOrigin = `http://127.0.0.1:${dependencyPort}`;

  const port = await reservePort();
  const output = { text: '' };
  const child = spawn(process.execPath, [ENTRYPOINT], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      OPEN_MCP_PORT: String(port),
      OPEN_MCP_TEST_VAULT_JWKS_URL: `${dependencyOrigin}/jwks`,
      DEXTER_API_URL: dependencyOrigin,
      X402_API_URL: dependencyOrigin,
      INTERNAL_DEXTERCARD_HMAC_SECRET: 'i'.repeat(32),
      GOVERNED_AGENT_ACTIONS_HMAC_SECRET: 'g'.repeat(32),
      OPEN_MCP_CONNECTION_TRACE: '',
      SENTRY_DSN: '',
      SENTRY_OPEN_MCP_DSN: '',
      ...runtimeEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => { output.text += chunk; });
  child.stderr.on('data', (chunk) => { output.text += chunk; });
  await waitForStartup(child, port, output);
  return {
    child,
    dependencyOrigin,
    dependencyServer,
    mcpUrl: new URL(`http://127.0.0.1:${port}/mcp`),
    origin: `http://127.0.0.1:${port}`,
    output,
  };
}

async function signVaultToken(privateKey, kid, {
  subject,
  surface,
  scope = 'vault',
  audience = OPEN_MCP_VAULT_AUDIENCE,
  jwtId = undefined,
  primaryRun = undefined,
}) {
  const now = Math.floor(Date.now() / 1_000);
  let signer = new SignJWT({ scope, dexter_surface: surface,
    ...(primaryRun ? { dexter_primary_run: primaryRun } : {}) })
    .setProtectedHeader({ alg: 'ES256', kid })
    .setIssuer('https://dexter.cash')
    .setAudience(audience)
    .setSubject(subject)
    .setIssuedAt(now)
    .setExpirationTime(now + 300);
  if (jwtId) signer = signer.setJti(jwtId);
  return signer.sign(privateKey);
}

function initializeRequest(url, { bearer = null, headers = {}, body = INITIALIZE_MESSAGE } = {}) {
  return fetch(url, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function sessionRequest(url, {
  sessionId,
  bearer = null,
  method = 'POST',
  headers = {},
  body = { jsonrpc: '2.0', id: 40, method: 'tools/list', params: {} },
}) {
  return fetch(url, {
    method,
    headers: {
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-06-18',
      'mcp-session-id': sessionId,
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
  });
}

function seedDiagnostics(output) {
  return output.text.split('\n')
    .filter((line) => line.startsWith('[open-mcp] oauth-seed {'))
    .map((line) => JSON.parse(line.slice('[open-mcp] oauth-seed '.length)));
}

async function startSeedBudgetFixture(timeoutMs) {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const publicJwk = await exportJWK(publicKey);
  Object.assign(publicJwk, { alg: 'ES256', kid: 'seed-budget-test', use: 'sig' });
  const subject = 'seed-budget-private-wallet-user';
  const surface = '7'.repeat(64);
  const token = await signVaultToken(privateKey, publicJwk.kid, { subject, surface });
  const foreignToken = await signVaultToken(privateKey, publicJwk.kid, {
    subject: 'foreign-private-wallet-user', surface: '8'.repeat(64),
  });
  const stock = dynamicStockV2Fixture('nvidia', '019f981c-9215-7141-84f2-d89ffe9cbece');
  const state = { mode: 'normal', delayMs: 0, seedCalls: 0, seedRequestIds: [], prepareCalls: [], provenance: null };
  const fixture = await startRuntimeFixture({
    publicJwk,
    runtimeEnv: { OPEN_MCP_OAUTH_SEED_TIMEOUT_MS: timeoutMs === undefined ? '' : String(timeoutMs) },
    handleDependency: async (request, response, url) => {
      if (request.method === 'POST' && url.pathname === '/api/passkey-vault/pair/oauth-seed') {
        const body = await readJsonBody(request);
        state.seedCalls += 1;
        const requestId = request.headers['x-dexter-seed-request-id'];
        assert.match(requestId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
        state.seedRequestIds.push(requestId);
        const expectedSignature = createHmac('sha256', 'i'.repeat(32))
          .update(`${request.headers['x-internal-timestamp']}.${body.access_token}.${body.mcp_session_id}`)
          .digest('hex');
        assert.equal(request.headers['x-internal-signature'], expectedSignature);
        assert.deepEqual(Object.keys(body).sort(), ['access_token', 'mcp_session_id']);
        assert.equal(body.access_token, token);
        const { mode, delayMs } = state;
        if (mode === 'body_timeout') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.flushHeaders();
        }
        if (mode === 'network') {
          request.socket.destroy();
          return true;
        }
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (mode === 'revoked') {
          response.writeHead(400, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: false, error: 'surface_not_live' }));
          return true;
        }
        if (mode === 'upstream_error') {
          response.writeHead(503, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: `secret ${token} ${subject}` }));
          return true;
        }
        if (mode !== 'body_timeout') response.writeHead(200, { 'content-type': 'application/json' });
        if (mode === 'malformed') {
          response.end('{bad-json');
          return true;
        }
        state.provenance = {
          sessionId: body.mcp_session_id,
          userHandle: mode === 'identity_mismatch' ? 'foreign-private-wallet-user' : subject,
          tokenScoped: true,
        };
        response.end(JSON.stringify({ ok: true, user_handle: state.provenance.userHandle }));
        return true;
      }
      if (request.method === 'POST' && url.pathname === '/api/passkey-vault/governed-assets/agent/actions/prepare') {
        const body = await readJsonBody(request);
        state.prepareCalls.push({ body, operationId: request.headers['idempotency-key'] });
        assert.equal(state.provenance.userHandle, subject);
        assert.equal(state.provenance.tokenScoped, true);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(stock.prepared));
        return true;
      }
      return false;
    },
  });
  const client = new Client({ name: 'seed-budget-offline-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(fixture.mcpUrl, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  await client.listTools();
  return { ...fixture, client, transport, token, foreignToken, subject, surface, stock, state };
}

test('OAuth seed default budget allows delayed catalog and Prepare while repairing original binding', { timeout: 20_000 }, async () => {
  const fixture = await startSeedBudgetFixture();
  const { client, state, stock, transport } = fixture;
  try {
    state.delayMs = 2_750; // Beyond the deployed 2.5-second seed deadline.
    for (const operation of ['catalog', 'prepare']) {
      state.provenance = { sessionId: transport.sessionId, userHandle: 'overwritten', tokenScoped: false };
      const before = state.seedCalls;
      if (operation === 'catalog') {
        assert.deepEqual((await client.listTools()).tools.map(({ name }) => name), PUBLIC_TOOL_NAMES);
      } else {
        const result = await client.callTool({ name: 'dexter_prepare_asset_action', arguments: stock.input });
        assert.equal(result.isError, false);
        assert.equal(result.structuredContent.status, 'prepared');
        assert.equal(result.structuredContent.requestId, stock.input.operationId);
        assert.equal(result.structuredContent.intentId, stock.prepared.intentId);
        assert.equal(result.structuredContent.executed, false);
      }
      assert.equal(state.seedCalls, before + 1, 'each request must revalidate once');
      assert.deepEqual(state.provenance, { sessionId: transport.sessionId, userHandle: fixture.subject, tokenScoped: true });
    }
    assert.equal(state.prepareCalls.length, 1);
    assert.equal(state.prepareCalls[0].operationId, stock.input.operationId);
    assert.equal(state.prepareCalls[0].body.amountAtomic, stock.input.amountAtomic);
    const delayed = seedDiagnostics(fixture.output).filter((entry) => entry.elapsedMs >= 2_500);
    assert.equal(delayed.length, 2);
    for (const entry of delayed) {
      assert.equal(entry.outcome, 'bound');
      assert.equal(entry.stage, 'binding');
      assert.equal(entry.httpStatus, 200);
      assert.equal(entry.budgetMs, 5_000);
    }
  } finally {
    state.delayMs = 0;
    await closeClient(client);
    await stopChild(fixture.child);
    await closeServer(fixture.dependencyServer);
  }
});

test('OAuth seed timeout and refusal never dispatch Prepare or damage same-session recovery', { timeout: 15_000 }, async () => {
  const fixture = await startSeedBudgetFixture(200);
  const { state, client, transport, stock } = fixture;
  try {
    const operations = [
      { jsonrpc: '2.0', id: 51, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 52, method: 'tools/call', params: { name: 'dexter_prepare_asset_action', arguments: stock.input } },
    ];
    for (const body of operations) {
      for (const mode of ['header_timeout', 'body_timeout', 'revoked', 'malformed', 'identity_mismatch', 'upstream_error', 'network']) {
        state.mode = mode;
        state.delayMs = mode.endsWith('_timeout') ? 400 : 0;
        const before = state.seedCalls;
        const response = await sessionRequest(fixture.mcpUrl, {
          sessionId: transport.sessionId, bearer: fixture.token, body,
          headers: { 'X-Dexter-Seed-Request-Id': '00000000-0000-4000-8000-000000000000' },
        });
        const status = ['revoked', 'identity_mismatch'].includes(mode) ? 401 : 503;
        assert.equal(response.status, status, `${body.method}/${mode}`);
        if (status === 503) {
          assert.equal(response.headers.get('retry-after'), '1');
          assert.deepEqual(await response.json(), { jsonrpc: '2.0', error: { code: -32603, message: 'Authorization is temporarily unavailable. Retry.' }, id: null });
        }
        assert.equal(state.seedCalls, before + 1, 'no retry inside the seed transport');
        assert.equal(state.prepareCalls.length, 0, 'authorization failure reached the governed backend');
        if (mode.endsWith('_timeout')) await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    state.mode = 'normal';
    state.delayMs = 0;
    const before = state.seedCalls;
    const foreign = await sessionRequest(fixture.mcpUrl, { sessionId: transport.sessionId, bearer: fixture.foreignToken });
    assert.equal(foreign.status, 401);
    assert.equal(state.seedCalls, before, 'foreign identity must refuse before seed');
    assert.deepEqual((await client.listTools()).tools.map(({ name }) => name), PUBLIC_TOOL_NAMES);
    const recovered = await client.callTool({ name: 'dexter_prepare_asset_action', arguments: stock.input });
    assert.equal(recovered.structuredContent.requestId, stock.input.operationId);
    assert.equal(recovered.structuredContent.intentId, stock.prepared.intentId);
    assert.equal(state.prepareCalls.length, 1, 'only caller-selected recovery reached Prepare');
    assert.equal(state.prepareCalls[0].operationId, stock.input.operationId);

    const diagnostics = seedDiagnostics(fixture.output);
    for (const stage of ['request', 'response_body']) {
      const failures = diagnostics.filter((entry) => entry.outcome === 'timeout' && entry.stage === stage);
      assert.equal(failures.length, 2, stage);
      for (const entry of failures) {
        assert.equal(entry.budgetMs, 200);
        assert.ok(entry.elapsedMs >= 190 && entry.elapsedMs < 1_000);
        assert.equal(entry.httpStatus, stage === 'request' ? null : 200);
      }
    }
    assert.equal(diagnostics.filter((entry) => entry.outcome === 'authorization_refused').length, 2);
    assert.equal(diagnostics.filter((entry) => entry.outcome === 'identity_mismatch').length, 2);
    assert.equal(diagnostics.filter((entry) => entry.outcome === 'malformed_success').length, 2);
    assert.equal(diagnostics.filter((entry) => entry.outcome === 'upstream_unavailable').length, 2);
    assert.equal(diagnostics.filter((entry) => entry.outcome === 'transport_error').length, 2);
    assert.equal(new Set(diagnostics.map((entry) => entry.attemptRef)).size, diagnostics.length);
    assert.deepEqual(diagnostics.map((entry) => entry.attemptRef), state.seedRequestIds);
    assert.equal(state.seedRequestIds.includes('00000000-0000-4000-8000-000000000000'), false);
    assert.equal(new Set(diagnostics.map((entry) => entry.sessionRef)).size, 1);
    for (const entry of diagnostics) {
      assert.deepEqual(Object.keys(entry).sort(), ['at', 'attemptRef', 'sessionRef', 'stage', 'outcome', 'elapsedMs', 'budgetMs', 'httpStatus'].sort());
      assert.match(entry.sessionRef, /^[a-f0-9]{12}$/);
      assert.match(entry.attemptRef, /^[a-f0-9-]{36}$/);
      assert.ok(Number.isFinite(Date.parse(entry.at)));
    }
    for (const sensitive of [fixture.token, fixture.foreignToken, fixture.subject, fixture.surface, transport.sessionId, 'i'.repeat(32), 'g'.repeat(32)]) {
      assert.equal(fixture.output.text.includes(sensitive), false, 'diagnostics leaked a credential or raw identity');
    }
  } finally {
    state.mode = 'normal';
    state.delayMs = 0;
    await closeClient(client);
    await stopChild(fixture.child);
    await closeServer(fixture.dependencyServer);
  }
});

test('canonical /mcp authenticates and seeds before initialize, then pins one OAuth identity', async () => {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const publicJwk = await exportJWK(publicKey);
  Object.assign(publicJwk, { alg: 'ES256', kid: 'auth-first-runtime', use: 'sig' });

  const token = await signVaultToken(privateKey, publicJwk.kid, {
    subject: 'runtime-user',
    surface: 'a'.repeat(64),
    jwtId: 'first-access-token',
  });
  const refreshedToken = await signVaultToken(privateKey, publicJwk.kid, {
    subject: 'runtime-user',
    surface: 'a'.repeat(64),
    jwtId: 'refreshed-access-token',
  });
  const foreignToken = await signVaultToken(privateKey, publicJwk.kid, {
    subject: 'foreign-runtime-user',
    surface: 'b'.repeat(64),
  });
  const wrongAudienceToken = await signVaultToken(privateKey, publicJwk.kid, {
    subject: 'runtime-user',
    surface: 'a'.repeat(64),
    audience: 'https://open.dexter.cash/mcp/vault',
  });
  const insufficientScopeToken = await signVaultToken(privateKey, publicJwk.kid, {
    subject: 'runtime-user',
    surface: 'a'.repeat(64),
    scope: 'openid',
  });
  const seedFailureToken = await signVaultToken(privateKey, publicJwk.kid, {
    subject: 'seed-failure-user',
    surface: 'c'.repeat(64),
  });
  const seedRevokedToken = await signVaultToken(privateKey, publicJwk.kid, {
    subject: 'seed-revoked-user',
    surface: 'e'.repeat(64),
  });
  const seedMalformedToken = await signVaultToken(privateKey, publicJwk.kid, {
    subject: 'seed-malformed-user',
    surface: 'f'.repeat(64),
  });
  const seedIdentityMismatchToken = await signVaultToken(privateKey, publicJwk.kid, {
    subject: 'seed-identity-user',
    surface: '1'.repeat(64),
  });

  const seedBodies = [];
  let linkBindCalls = 0;
  let successfulSeedFinished = false;
  let jwksAvailable = true;
  let establishedSeedMode = 'normal';
  let oauthBindingProvenance = null;
  const fixture = await startRuntimeFixture({
    publicJwk,
    isJwksAvailable: () => jwksAvailable,
    runtimeEnv: { OPEN_MCP_TEST_VAULT_JWKS_CACHE_MS: '0' },
    handleDependency: async (request, response, url) => {
      if (
        request.method === 'POST'
        && url.pathname === '/api/passkey-vault/pair/oauth-seed'
      ) {
        const body = await readJsonBody(request);
        seedBodies.push(body);
        if (body.access_token === seedRevokedToken || establishedSeedMode === 'revoked') {
          response.writeHead(400, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: false, error: 'surface_not_live' }));
          return true;
        }
        if (body.access_token === seedFailureToken) {
          response.writeHead(503, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: false, error: 'service_disabled' }));
          return true;
        }
        if (body.access_token === seedMalformedToken || establishedSeedMode === 'malformed') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: true }));
          return true;
        }
        if (
          body.access_token === seedIdentityMismatchToken
          || establishedSeedMode === 'identity_mismatch'
        ) {
          oauthBindingProvenance = {
            sessionId: body.mcp_session_id,
            userHandle: 'foreign-runtime-user',
            tokenScoped: false,
          };
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: true, user_handle: 'foreign-runtime-user' }));
          return true;
        }
        if (establishedSeedMode === 'transient') {
          response.writeHead(401, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: false, error: 'bad_signature' }));
          return true;
        }
        if (establishedSeedMode === 'network') {
          request.socket.destroy();
          return true;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
        successfulSeedFinished = true;
        oauthBindingProvenance = {
          sessionId: body.mcp_session_id,
          userHandle: 'runtime-user',
          tokenScoped: true,
        };
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true, user_handle: 'runtime-user' }));
        return true;
      }
      if (
        request.method === 'POST'
        && url.pathname === '/api/passkey-vault/pair/link-token/bind'
      ) {
        linkBindCalls += 1;
        await readJsonBody(request);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true, user_handle: 'link-runtime-user' }));
        return true;
      }
      return false;
    },
  });

  let client = null;
  try {
    const health = await fetch(`${fixture.origin}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).auth, 'required');

    const preflight = await fetch(fixture.mcpUrl, { method: 'OPTIONS' });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get('access-control-allow-headers') || '', /Authorization/i);
    assert.match(preflight.headers.get('access-control-expose-headers') || '', /WWW-Authenticate/i);

    const manifest = await fetch(`${fixture.origin}/.well-known/mcp.json`);
    assert.equal(manifest.status, 200);
    const prm = await fetch(`${fixture.origin}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(prm.status, 200);
    assert.deepEqual(await prm.json(), OPEN_MCP_PRM);

    for (const path of ['/', '/mcp']) {
      const landing = await fetch(`${fixture.origin}${path}`, {
        headers: { Accept: 'text/html' },
        redirect: 'manual',
      });
      assert.equal(landing.status, 301, path);
      assert.equal(landing.headers.get('location'), 'https://dexter.cash/opendexter');
    }
    assert.equal((await initializeRequest(`${fixture.origin}/`, { bearer: token })).status, 404);
    assert.equal(
      (await initializeRequest(`${fixture.origin}/mcp/vault`, { bearer: token })).status,
      404,
    );

    const missing = await initializeRequest(fixture.mcpUrl);
    assert.equal(missing.status, 401);
    assert.equal(missing.headers.get('www-authenticate'), VAULT_WWW_AUTHENTICATE);
    assert.equal(seedBodies.length, 0);

    const invalid = await initializeRequest(fixture.mcpUrl, { bearer: 'invalid-token' });
    assert.equal(invalid.status, 401);
    assert.equal(
      invalid.headers.get('www-authenticate'),
      buildVaultWwwAuthenticate({
        error: 'invalid_token',
        errorDescription: 'Connect OpenDexter with a valid vault authorization to continue',
      }),
    );
    assert.equal((await initializeRequest(fixture.mcpUrl, {
      bearer: wrongAudienceToken,
    })).status, 401);
    assert.equal((await initializeRequest(fixture.mcpUrl, {
      bearer: insufficientScopeToken,
    })).status, 403);
    assert.equal(seedBodies.length, 0);

    const badAccept = await initializeRequest(fixture.mcpUrl, {
      bearer: token,
      headers: { Accept: 'application/json' },
    });
    assert.equal(badAccept.status, 406);
    assert.equal(badAccept.headers.get('mcp-session-id'), null);
    const badContentType = await initializeRequest(fixture.mcpUrl, {
      bearer: token,
      headers: { 'Content-Type': 'text/plain' },
    });
    assert.equal(badContentType.status, 415);
    const malformed = await initializeRequest(fixture.mcpUrl, {
      bearer: token,
      body: { jsonrpc: '2.0', id: 2, method: 'initialize', params: {} },
    });
    assert.equal(malformed.status, 400);
    assert.equal(seedBodies.length, 0);

    const seedRevoked = await initializeRequest(fixture.mcpUrl, {
      bearer: seedRevokedToken,
    });
    assert.equal(seedRevoked.status, 401);
    assert.match(seedRevoked.headers.get('www-authenticate') || '', /error="invalid_token"/);
    assert.equal(seedRevoked.headers.get('mcp-session-id'), null);
    assert.equal(seedBodies.length, 1);

    const seedFailure = await initializeRequest(fixture.mcpUrl, {
      bearer: seedFailureToken,
    });
    assert.equal(seedFailure.status, 503);
    assert.equal(seedFailure.headers.get('retry-after'), '1');
    assert.equal(seedFailure.headers.get('mcp-session-id'), null);
    assert.equal(seedBodies.length, 2);

    const malformedSeed = await initializeRequest(fixture.mcpUrl, {
      bearer: seedMalformedToken,
    });
    assert.equal(malformedSeed.status, 503);
    assert.equal(malformedSeed.headers.get('retry-after'), '1');
    assert.equal(malformedSeed.headers.get('mcp-session-id'), null);
    assert.equal(seedBodies.length, 3);

    const mismatchedSeed = await initializeRequest(fixture.mcpUrl, {
      bearer: seedIdentityMismatchToken,
    });
    assert.equal(mismatchedSeed.status, 401);
    assert.match(mismatchedSeed.headers.get('www-authenticate') || '', /error="invalid_token"/);
    assert.equal(mismatchedSeed.headers.get('mcp-session-id'), null);
    assert.equal(seedBodies.length, 4);

    let activeBearer = token;
    const transport = new StreamableHTTPClientTransport(fixture.mcpUrl, {
      fetch: (input, init = {}) => {
        const headers = new Headers(init.headers);
        headers.set('Authorization', `Bearer ${activeBearer}`);
        return fetch(input, { ...init, headers });
      },
    });
    client = new Client({ name: 'auth-first-runtime-client', version: '1.0.0' });
    await client.connect(transport);
    assert.equal(successfulSeedFinished, true, 'initialize returned before oauth-seed completed');
    assert.ok(transport.sessionId);
    let seedCountBeforeRequest = seedBodies.length;
    assert.deepEqual(
      (await client.listTools()).tools.map(({ name }) => name),
      PUBLIC_TOOL_NAMES,
    );
    assert.ok(
      seedBodies.length >= seedCountBeforeRequest + 1,
      'initial established requests skipped OAuth provenance validation',
    );
    assert.deepEqual(oauthBindingProvenance, {
      sessionId: transport.sessionId,
      userHandle: 'runtime-user',
      tokenScoped: true,
    });

    activeBearer = refreshedToken;
    seedCountBeforeRequest = seedBodies.length;
    assert.deepEqual(
      (await client.listTools()).tools.map(({ name }) => name),
      PUBLIC_TOOL_NAMES,
    );
    assert.equal(
      seedBodies.length,
      seedCountBeforeRequest + 1,
      'same-identity refresh did not revalidate provenance',
    );

    jwksAvailable = false;
    seedCountBeforeRequest = seedBodies.length;
    const verifierOutage = await sessionRequest(fixture.mcpUrl, {
      sessionId: transport.sessionId,
      bearer: refreshedToken,
    });
    assert.equal(verifierOutage.status, 503);
    assert.equal(verifierOutage.headers.get('retry-after'), '1');
    assert.equal(seedBodies.length, seedCountBeforeRequest);
    jwksAvailable = true;
    seedCountBeforeRequest = seedBodies.length;
    assert.deepEqual(
      (await client.listTools()).tools.map(({ name }) => name),
      PUBLIC_TOOL_NAMES,
      'JWKS outage damaged the original session',
    );
    assert.equal(seedBodies.length, seedCountBeforeRequest + 1);

    oauthBindingProvenance = {
      sessionId: transport.sessionId,
      userHandle: 'overwritten-wallet-user',
      tokenScoped: false,
    };
    seedCountBeforeRequest = seedBodies.length;
    assert.deepEqual(
      (await client.listTools()).tools.map(({ name }) => name),
      PUBLIC_TOOL_NAMES,
      'null-provenance overwrite was not repaired',
    );
    assert.equal(seedBodies.length, seedCountBeforeRequest + 1);
    assert.equal(oauthBindingProvenance.userHandle, 'runtime-user');
    assert.equal(oauthBindingProvenance.tokenScoped, true);

    establishedSeedMode = 'transient';
    seedCountBeforeRequest = seedBodies.length;
    const transientReseedFailure = await sessionRequest(fixture.mcpUrl, {
      sessionId: transport.sessionId,
      bearer: refreshedToken,
    });
    assert.equal(transientReseedFailure.status, 503);
    assert.equal(transientReseedFailure.headers.get('retry-after'), '1');
    assert.equal(seedBodies.length, seedCountBeforeRequest + 1);

    establishedSeedMode = 'network';
    seedCountBeforeRequest = seedBodies.length;
    const networkSeedFailure = await sessionRequest(fixture.mcpUrl, {
      sessionId: transport.sessionId,
      bearer: refreshedToken,
    });
    assert.equal(networkSeedFailure.status, 503);
    assert.equal(networkSeedFailure.headers.get('retry-after'), '1');
    assert.equal(seedBodies.length, seedCountBeforeRequest + 1);

    establishedSeedMode = 'malformed';
    seedCountBeforeRequest = seedBodies.length;
    const malformedEstablished = await sessionRequest(fixture.mcpUrl, {
      sessionId: transport.sessionId,
      bearer: refreshedToken,
    });
    assert.equal(malformedEstablished.status, 503);
    assert.equal(malformedEstablished.headers.get('retry-after'), '1');
    assert.equal(seedBodies.length, seedCountBeforeRequest + 1);

    establishedSeedMode = 'identity_mismatch';
    seedCountBeforeRequest = seedBodies.length;
    const returnedIdentityMismatch = await sessionRequest(fixture.mcpUrl, {
      sessionId: transport.sessionId,
      bearer: refreshedToken,
    });
    assert.equal(returnedIdentityMismatch.status, 401);
    assert.match(
      returnedIdentityMismatch.headers.get('www-authenticate') || '',
      /error="invalid_token"/,
    );
    assert.equal(seedBodies.length, seedCountBeforeRequest + 1);

    oauthBindingProvenance = null;
    establishedSeedMode = 'revoked';
    for (const method of ['GET', 'POST', 'DELETE']) {
      seedCountBeforeRequest = seedBodies.length;
      const revokedEstablished = await sessionRequest(fixture.mcpUrl, {
        sessionId: transport.sessionId,
        bearer: refreshedToken,
        method,
      });
      assert.equal(revokedEstablished.status, 401, method);
      assert.match(
        revokedEstablished.headers.get('www-authenticate') || '',
        /error="invalid_token"/,
      );
      assert.equal(seedBodies.length, seedCountBeforeRequest + 1, method);
    }

    establishedSeedMode = 'normal';
    seedCountBeforeRequest = seedBodies.length;
    assert.deepEqual(
      (await client.listTools()).tools.map(({ name }) => name),
      PUBLIC_TOOL_NAMES,
      'reseed failures damaged the original session',
    );
    assert.equal(seedBodies.length, seedCountBeforeRequest + 1);
    assert.equal(oauthBindingProvenance.tokenScoped, true);

    seedCountBeforeRequest = seedBodies.length;
    const identitySwitch = await sessionRequest(fixture.mcpUrl, {
      sessionId: transport.sessionId,
      bearer: foreignToken,
    });
    assert.equal(identitySwitch.status, 401);
    assert.match(identitySwitch.headers.get('www-authenticate') || '', /error="invalid_token"/);
    assert.equal(seedBodies.length, seedCountBeforeRequest);
    seedCountBeforeRequest = seedBodies.length;
    assert.deepEqual(
      (await client.listTools()).tools.map(({ name }) => name),
      PUBLIC_TOOL_NAMES,
      'foreign identity damaged the original session',
    );
    assert.equal(seedBodies.length, seedCountBeforeRequest + 1);

    const linkOnOAuthSession = await sessionRequest(
      `${fixture.origin}/mcp/dlt_${'4'.repeat(48)}`,
      { sessionId: transport.sessionId },
    );
    assert.equal(linkOnOAuthSession.status, 401);
    assert.equal(linkBindCalls, 0, 'link mode-switch attempt created a durable binding');

    for (const method of ['POST', 'GET', 'DELETE']) {
      const noBearer = await sessionRequest(fixture.mcpUrl, {
        sessionId: transport.sessionId,
        method,
      });
      assert.equal(noBearer.status, 401, method);
    }
    assert.deepEqual(
      (await client.listTools()).tools.map(({ name }) => name),
      PUBLIC_TOOL_NAMES,
      'unauthorized DELETE damaged the session',
    );

    const unknownSession = '00000000-0000-4000-8000-000000000000';
    assert.equal((await sessionRequest(fixture.mcpUrl, {
      sessionId: unknownSession,
    })).status, 401, 'session existence leaked before OAuth verification');
    assert.equal((await sessionRequest(fixture.mcpUrl, {
      sessionId: unknownSession,
      bearer: refreshedToken,
    })).status, 404);

    const deleted = await sessionRequest(fixture.mcpUrl, {
      sessionId: transport.sessionId,
      bearer: refreshedToken,
      method: 'DELETE',
    });
    assert.equal(deleted.status, 200);
  } finally {
    await closeClient(client);
    await stopChild(fixture.child);
    await closeServer(fixture.dependencyServer);
  }
});

test('issued dlt connectors stay fail-closed and cannot change a session authorization', async () => {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const publicJwk = await exportJWK(publicKey);
  Object.assign(publicJwk, { alg: 'ES256', kid: 'link-runtime', use: 'sig' });
  const oauthToken = await signVaultToken(privateKey, publicJwk.kid, {
    subject: 'oauth-runtime-user',
    surface: 'd'.repeat(64),
  });
  const validLink = `dlt_${'1'.repeat(48)}`;
  const otherValidLink = `dlt_${'2'.repeat(48)}`;
  const revokedLink = `dlt_${'3'.repeat(48)}`;
  const fabricatedLink = `dlt_${'5'.repeat(48)}`;
  const wrongRailLink = `dlt_${'6'.repeat(48)}`;
  const invalidFieldsLink = `dlt_${'7'.repeat(48)}`;
  const liveLinks = new Set([validLink, otherValidLink]);
  const revokedLinks = new Set([revokedLink]);
  const linkBodies = [];
  const linkBySession = new Map();
  let firstLinkBindFinished = false;
  let linkBindMode = 'normal';

  const fixture = await startRuntimeFixture({
    publicJwk,
    handleDependency: async (request, response, url) => {
      if (
        request.method === 'POST'
        && url.pathname === '/api/passkey-vault/pair/link-token/bind'
      ) {
        const body = await readJsonBody(request);
        linkBodies.push(body);
        if (revokedLinks.has(body.link_token)) {
          response.writeHead(404, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: false, error: 'token_revoked' }));
          return true;
        }
        if (body.link_token === fabricatedLink) {
          response.writeHead(404, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: false, error: 'token_not_found' }));
          return true;
        }
        if (body.link_token === wrongRailLink) {
          response.writeHead(400, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: false, error: 'wrong_rail' }));
          return true;
        }
        if (body.link_token === invalidFieldsLink) {
          response.writeHead(400, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: false, error: 'invalid_fields' }));
          return true;
        }
        if (linkBindMode === 'bad_signature') {
          response.writeHead(401, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: false, error: 'bad_signature' }));
          return true;
        }
        if (linkBindMode === 'service_failure') {
          response.writeHead(503, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: false, error: 'service_unavailable' }));
          return true;
        }
        if (linkBindMode === 'network') {
          request.socket.destroy();
          return true;
        }
        if (linkBindMode === 'malformed') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: true }));
          return true;
        }
        if (!liveLinks.has(body.link_token)) {
          response.writeHead(404, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: false, error: 'token_not_found' }));
          return true;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
        const userHandle = linkBindMode === 'identity_mismatch'
          ? 'foreign-link-user'
          : body.link_token === otherValidLink
            ? 'other-link-user'
            : 'link-runtime-user';
        linkBySession.set(body.mcp_session_id, {
          linkToken: body.link_token,
          userHandle,
          tokenScoped: linkBindMode !== 'identity_mismatch',
        });
        firstLinkBindFinished = true;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true, user_handle: userHandle }));
        return true;
      }
      if (
        request.method === 'POST'
        && url.pathname === '/api/passkey-vault/pair/oauth-seed'
      ) {
        await readJsonBody(request);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true, user_handle: 'oauth-runtime-user' }));
        return true;
      }
      return false;
    },
  });

  let pathClient = null;
  let headerClient = null;
  try {
    const bindCallsBeforeSessionless = linkBodies.length;
    for (const linkToken of [validLink, revokedLink, fabricatedLink]) {
      for (const method of ['GET', 'DELETE']) {
        const sessionless = await fetch(`${fixture.origin}/mcp/${linkToken}`, {
          method,
          headers: { Accept: 'application/json, text/event-stream' },
        });
        assert.equal(sessionless.status, 400, `${method} ${linkToken}`);
        assert.equal(
          (await sessionless.json()).error,
          'A sessionless link authorization can only initialize with POST.',
        );
      }
    }
    assert.equal(
      linkBodies.length,
      bindCallsBeforeSessionless,
      'sessionless link requests created a durable binding',
    );

    const revokedInitialize = await initializeRequest(
      `${fixture.origin}/mcp/${revokedLink}`,
    );
    assert.equal(revokedInitialize.status, 401);
    assert.equal(revokedInitialize.headers.get('mcp-session-id'), null);

    for (const rejectedLink of [fabricatedLink, wrongRailLink, invalidFieldsLink]) {
      const rejectedInitialize = await initializeRequest(
        `${fixture.origin}/mcp/${rejectedLink}`,
      );
      assert.equal(rejectedInitialize.status, 401, rejectedLink);
      assert.equal(rejectedInitialize.headers.get('mcp-session-id'), null);
    }

    for (const mode of ['bad_signature', 'service_failure', 'network', 'malformed']) {
      linkBindMode = mode;
      const unavailableInitialize = await initializeRequest(
        `${fixture.origin}/mcp/${validLink}`,
      );
      assert.equal(unavailableInitialize.status, 503, mode);
      assert.equal(unavailableInitialize.headers.get('retry-after'), '1', mode);
      assert.equal(unavailableInitialize.headers.get('mcp-session-id'), null, mode);
    }
    linkBindMode = 'normal';

    const bindCallsBeforeMalformed = linkBodies.length;
    const malformedLinkInitialize = await initializeRequest(
      `${fixture.origin}/mcp/${validLink}`,
      {
        body: { jsonrpc: '2.0', id: 2, method: 'initialize', params: {} },
      },
    );
    assert.equal(malformedLinkInitialize.status, 400);
    assert.equal(
      linkBodies.length,
      bindCallsBeforeMalformed,
      'malformed link initialize created a durable binding',
    );

    const pathTransport = new StreamableHTTPClientTransport(
      new URL(`${fixture.origin}/mcp/${validLink}`),
    );
    pathClient = new Client({ name: 'link-path-runtime-client', version: '1.0.0' });
    await pathClient.connect(pathTransport);
    assert.equal(firstLinkBindFinished, true, 'link bind finished after initialize');
    assert.ok(pathTransport.sessionId);
    let bindCallsBeforeRequest = linkBodies.length;
    assert.deepEqual(
      (await pathClient.listTools()).tools.map(({ name }) => name),
      PUBLIC_TOOL_NAMES,
    );
    assert.ok(
      linkBodies.length >= bindCallsBeforeRequest + 1,
      'established link session did not revalidate provenance',
    );
    assert.deepEqual(linkBySession.get(pathTransport.sessionId), {
      linkToken: validLink,
      userHandle: 'link-runtime-user',
      tokenScoped: true,
    });

    linkBySession.set(pathTransport.sessionId, {
      linkToken: null,
      userHandle: 'foreign-link-user',
      tokenScoped: false,
    });
    bindCallsBeforeRequest = linkBodies.length;
    assert.deepEqual(
      (await pathClient.listTools()).tools.map(({ name }) => name),
      PUBLIC_TOOL_NAMES,
      'null-provenance link overwrite was not repaired',
    );
    assert.equal(linkBodies.length, bindCallsBeforeRequest + 1);
    assert.deepEqual(linkBySession.get(pathTransport.sessionId), {
      linkToken: validLink,
      userHandle: 'link-runtime-user',
      tokenScoped: true,
    });

    bindCallsBeforeRequest = linkBodies.length;
    const foreignLink = await sessionRequest(
      `${fixture.origin}/mcp/${otherValidLink}`,
      { sessionId: pathTransport.sessionId },
    );
    assert.equal(foreignLink.status, 401);
    assert.equal(linkBodies.length, bindCallsBeforeRequest);
    bindCallsBeforeRequest = linkBodies.length;
    assert.deepEqual(
      (await pathClient.listTools()).tools.map(({ name }) => name),
      PUBLIC_TOOL_NAMES,
      'foreign link token damaged the original session',
    );
    assert.equal(linkBodies.length, bindCallsBeforeRequest + 1);

    linkBindMode = 'identity_mismatch';
    bindCallsBeforeRequest = linkBodies.length;
    const returnedLinkIdentityMismatch = await sessionRequest(
      `${fixture.origin}/mcp/${validLink}`,
      { sessionId: pathTransport.sessionId },
    );
    assert.equal(returnedLinkIdentityMismatch.status, 401);
    assert.equal(linkBodies.length, bindCallsBeforeRequest + 1);
    linkBindMode = 'normal';
    bindCallsBeforeRequest = linkBodies.length;
    assert.deepEqual(
      (await pathClient.listTools()).tools.map(({ name }) => name),
      PUBLIC_TOOL_NAMES,
      'returned link identity mismatch damaged the original session',
    );
    assert.equal(linkBodies.length, bindCallsBeforeRequest + 1);

    for (const mode of ['bad_signature', 'service_failure', 'network', 'malformed']) {
      linkBindMode = mode;
      bindCallsBeforeRequest = linkBodies.length;
      const unavailableExisting = await sessionRequest(
        `${fixture.origin}/mcp/${validLink}`,
        { sessionId: pathTransport.sessionId },
      );
      assert.equal(unavailableExisting.status, 503, mode);
      assert.equal(unavailableExisting.headers.get('retry-after'), '1', mode);
      assert.equal(linkBodies.length, bindCallsBeforeRequest + 1, mode);
    }
    linkBindMode = 'normal';

    liveLinks.delete(validLink);
    revokedLinks.add(validLink);
    for (const method of ['GET', 'POST', 'DELETE']) {
      bindCallsBeforeRequest = linkBodies.length;
      const revokedExisting = await sessionRequest(
        `${fixture.origin}/mcp/${validLink}`,
        { sessionId: pathTransport.sessionId, method },
      );
      assert.equal(revokedExisting.status, 401, method);
      assert.equal(linkBodies.length, bindCallsBeforeRequest + 1, method);
    }
    revokedLinks.delete(validLink);
    liveLinks.add(validLink);
    bindCallsBeforeRequest = linkBodies.length;
    assert.deepEqual(
      (await pathClient.listTools()).tools.map(({ name }) => name),
      PUBLIC_TOOL_NAMES,
      'revoked request destroyed the session',
    );
    assert.equal(linkBodies.length, bindCallsBeforeRequest + 1);

    const oauthModeSwitch = await sessionRequest(fixture.mcpUrl, {
      sessionId: pathTransport.sessionId,
      bearer: oauthToken,
    });
    assert.equal(oauthModeSwitch.status, 401);
    assert.deepEqual(
      (await pathClient.listTools()).tools.map(({ name }) => name),
      PUBLIC_TOOL_NAMES,
    );

    const unknownSession = '00000000-0000-4000-8000-000000000001';
    const invalidUnknown = await sessionRequest(
      `${fixture.origin}/mcp/${revokedLink}`,
      { sessionId: unknownSession },
    );
    assert.equal(invalidUnknown.status, 401);
    const validUnknown = await sessionRequest(
      `${fixture.origin}/mcp/${validLink}`,
      { sessionId: unknownSession },
    );
    assert.equal(validUnknown.status, 404);
    assert.ok(
      linkBodies.some(({ link_token: tokenValue, mcp_session_id: sessionId }) => (
        tokenValue === validLink && sessionId === unknownSession
      )),
      'valid link token was not authenticated before the authorized 404',
    );

    const headerTransport = new StreamableHTTPClientTransport(fixture.mcpUrl, {
      requestInit: { headers: { 'x-dexter-link-token': validLink } },
    });
    headerClient = new Client({ name: 'link-header-runtime-client', version: '1.0.0' });
    await headerClient.connect(headerTransport);
    assert.deepEqual(
      (await headerClient.listTools()).tools.map(({ name }) => name),
      PUBLIC_TOOL_NAMES,
    );
  } finally {
    await closeClient(pathClient);
    await closeClient(headerClient);
    await stopChild(fixture.child);
    await closeServer(fixture.dependencyServer);
  }
});

test('dexter_trade is Primary-only and preserves route answers through the HTTP SDK', { timeout: 20_000 }, async t => {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const publicJwk = { ...await exportJWK(publicKey), kid: 'trade-test' };
  const subject = 'trade-test-owner';
  const primaryRun = {
    id: '419f981c-9215-4141-84f2-d89ffe9cbece', leaseGeneration: '1',
    grantId: '819f981c-9215-4141-84f2-d89ffe9cbece', grantRevision: 1,
    grantRevisionDigest: 'b'.repeat(64),
  };
  const primaryToken = await signVaultToken(privateKey, publicJwk.kid, {
    subject, surface: 'a'.repeat(64), primaryRun,
  });
  const ordinaryToken = await signVaultToken(privateKey, publicJwk.kid, {
    subject, surface: 'c'.repeat(64),
  });
  const state = { calls: 0, status: 200, body: {}, disconnect: false, seedDelay: 0, revoked: false };
  const fixture = await startRuntimeFixture({ publicJwk, async handleDependency(request, response, url) {
    if (url.pathname === '/api/passkey-vault/pair/oauth-seed') {
      await readJsonBody(request);
      if (state.seedDelay) await new Promise(resolve => setTimeout(resolve, state.seedDelay));
      response.writeHead(state.revoked ? 400 : 200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(state.revoked
        ? { ok: false, error: 'surface_not_live' } : { ok: true, user_handle: subject }));
      return true;
    }
    if (url.pathname === '/api/passkey-vault/governed-assets/agent/trades') {
      const body = await readJsonBody(request);
      assert.deepEqual(body, { action: 'buy', companyQuery: 'Apple', amountAtomic: '1000000' });
      assert.equal(request.headers['idempotency-key'], 'trade-http-0001');
      state.calls++;
      if (state.disconnect) request.socket.destroy();
      else {
        response.writeHead(state.status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(state.body));
      }
      return true;
    }
    return false;
  } });
  const clients = [];
  t.after(async () => {
    for (const client of clients) await closeClient(client);
    await stopChild(fixture.child);
    await closeServer(fixture.dependencyServer);
  });
  const connect = async token => {
    // A client-supplied Primary name confers no access on ordinary OAuth.
    const client = new Client({ name: 'dexter-primary-runtime', version: '1.0.0' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(fixture.mcpUrl, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
    return client;
  };
  const primary = await connect(primaryToken);
  const ordinary = await connect(ordinaryToken);
  assert.deepEqual((await primary.listTools()).tools.map(tool => tool.name), VAULT_SESSION_TOOL_NAMES);
  assert.deepEqual((await ordinary.listTools()).tools.map(tool => tool.name), PUBLIC_TOOL_NAMES);
  const args = { operationId: 'trade-http-0001', action: 'buy', companyQuery: 'Apple', amountAtomic: '1000000' };
  const request = () => ({ name: 'dexter_trade', arguments: args,
    _meta: { 'dexter/operationDeadlineUnixMs': Date.now() + 50_000 } });
  const denied = await ordinary.callTool(request());
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /governed_trade_primary_required/);
  assert.equal(state.calls, 0);
  for (const [status, outcome] of [[200, 'filled'], [202, 'sending'], [202, 'checking']]) {
    state.status = status;
    state.body = {
      namespace: 'dexter-governed-agent-trade/v1', operationId: args.operationId,
      action: 'buy', outcome, retrySafe: false, intentId: primaryRun.id,
      transactionSignature: null, code: null, explanation: null, requotes: 0,
      chain: [{ requestId: args.operationId, intentId: primaryRun.id, outcome }],
      prepare: { approval: { url: 'https://example.test/approve?token=keep-exact' } },
      execute: { nested: { privateKey: 'verbatim-test-marker', future: [1, null] } },
      status: { outcome, retrySafe: false },
    };
    const before = state.calls;
    const result = await primary.callTool(request());
    assert.equal(result.isError, false);
    assert.deepEqual(result.structuredContent, state.body);
    assert.ok(result.content[0].text.length > 0); // prose for text-only hosts
    assert.equal(state.calls, before + 1);
  }
  for (const status of [409, 503]) {
    state.status = status;
    state.body = {
      namespace: 'dexter-governed-agent-http-refusal/v1', status: 'refused',
      code: 'test_refusal', explanation: 'Test refusal.', executed: false,
      signed: false, submitted: false, settlementFinalized: false,
    };
    const before = state.calls;
    const result = await primary.callTool(request());
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, state.body);
    assert.ok(result.content[0].text.length > 0); // prose for text-only hosts
    assert.equal(state.calls, before + 1);
  }
  // This budget fits before authorization delay, including the 1 s reserve.
  const seedBudgetMs = 40_000;
  const controlCalls = state.calls;
  const control = await primary.callTool({ ...request(),
    _meta: { 'dexter/operationDeadlineUnixMs': Date.now() + seedBudgetMs } });
  assert.deepEqual(control.structuredContent, state.body);
  assert.equal(state.calls, controlCalls + 1);
  const before = state.calls;
  for (const metadata of [undefined, { 'dexter/operationDeadlineUnixMs': Date.now() - 1 }]) {
    const result = await primary.callTool({ name: 'dexter_trade', arguments: args, _meta: metadata });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /governed_trade_deadline/);
  }
  // Authorization work consumes the same deadline rather than resetting it.
  state.seedDelay = 2_000;
  const expiredWhileSeeding = await primary.callTool({ ...request(),
    _meta: { 'dexter/operationDeadlineUnixMs': Date.now() + seedBudgetMs } });
  assert.equal(expiredWhileSeeding.isError, true);
  assert.match(expiredWhileSeeding.content[0].text, /governed_trade_deadline/);
  state.seedDelay = 0;
  assert.equal(state.calls, before);
  state.disconnect = true;
  const uncertain = await primary.callTool(request());
  assert.equal(uncertain.isError, true);
  assert.equal(uncertain.structuredContent, undefined);
  assert.match(uncertain.content[0].text, /governed_trade_result_uncertain/);
  assert.doesNotMatch(JSON.stringify(uncertain), /"(?:executed|submitted)":false/);
  assert.equal(state.calls, before + 1);
  state.revoked = true;
  await assert.rejects(primary.listTools());
  await assert.rejects(primary.callTool(request()));
  assert.equal(state.calls, before + 1);
});
