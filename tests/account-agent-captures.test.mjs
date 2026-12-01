// Real dexter-api Account agent-tool responses (API FEATURE MOVE,
// feat/account-agent-actions 19d63d33, accountAgentActions.pg.test.ts) replayed
// through dexter-mcp's real clients, normalizers, result policy and MCP SDK.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import {
  ACCOUNT_AGENT_API_PROFILE, ACCOUNT_AGENT_AUTHORITY_PATH, ACCOUNT_AGENT_PORTFOLIO_PATH, ACCOUNT_AGENT_WORK_PATH,
  GOVERNED_AGENT_API_PROFILE, assertGovernedBackendOriginalUrl,
} from '../lib/governed-asset-backend-profile.mjs';
import {
  buildGovernedBackendRequestAuth, callGovernedAssetBackend, verifyGovernedBackendRequestAuth,
} from '../lib/governed-asset-client.mjs';
import { canonicalHash } from '../lib/governed-canonical-identity.mjs';
import { GOVERNED_ASSET_INPUT_SCHEMAS, GOVERNED_ASSET_TOOL_NAMES } from '../lib/governed-asset-contract.mjs';
import { normalizeGovernedAssetResult } from '../lib/governed-asset-result.mjs';
import {
  ACCOUNT_HISTORY_INPUT_SCHEMA, ACCOUNT_PRESENTED_OUTPUT_SCHEMAS, buildAccountGovernedToolResult, normalizeAccountGovernedResult,
} from '../lib/account-governed-result.mjs';
import { fetchAccountPortfolio, projectAccountPortfolio } from '../lib/account-portfolio.mjs';
import { callAgentWorkReportBackend } from '../lib/agent-work-report-client.mjs';
import { buildAgentWorkReportModelResult } from '../lib/agent-work-report-result.mjs';
import {
  OPEN_TOOL_CONTRACTS, OPEN_TOOL_NAMES, applyOpenToolResultPolicy, finalizeOpenToolContracts,
  installOpenToolContracts, openToolContractFor,
} from '../lib/open-tool-contracts.mjs';
import { registerOpenTool } from '../lib/open-tool-auth.mjs';
import { withOpenResultText } from '../lib/open-result-text.mjs';

const { states } = JSON.parse(readFileSync(new URL('./fixtures/account-agent-tools-responses.json', import.meta.url), 'utf8'));
const SECRET = 'account-agent-route-test-secret-at-least-32-bytes';
const SESSION = 'account-session-0001';
const NOW = Date.parse('2026-12-01T03:05:00.000Z');
const API = 'https://api.dexter.test';
const PAYEE = 'FR5pWwinRBn35GNhg7bsvw8Q13kRept2pm561DwZCQzT';
const OTHER = 'AKnL4NNf3DGWZJS6cPknBuEGnVsV4A4m5tgebLHaRSZ9';
// An intent no capture names, for refusals that answer before any lookup.
const SOME_INTENT = '5806a6e4-cf37-4a77-9636-28da189ee79b';
const intentOf = (name) => states[name].body.intentId;
const SENT = intentOf('execute_pending');
const PREPARED_ONLY = intentOf('status_prepared');

const send = (operationId, destinationOwner = PAYEE) => ({ operationId, action: 'send', assetId: 'usdc', amountAtomic: '30000', destinationOwner });
// The request a Send capture answered, read from its own terms.
const prepareFrom = (name) => {
  const { requestId, business } = states[name].body;
  return { ...send(requestId, business.destinationOwner), amountAtomic: business.amountAtomic };
};
const executeFrom = (name) => ({ operationId: states[name].body.requestId, intentId: states[name].body.intentId });

// The request each capture answered, from accountAgentActions.pg.test.ts.
const GOVERNED = {
  prepare_send_prepared: ['prepare', send('req-prepare-0001')],
  prepare_send_replayed: ['prepare', send('req-prepare-0001')],
  prepare_idempotency_conflict: ['prepare', { ...send('req-prepare-0001'), amountAtomic: '20000' }],
  prepare_buy_refused: ['prepare', { operationId: 'req-prepare-0002', action: 'buy', assetId: 'tesla-xstock', amountAtomic: '1000000' }],
  prepare_sell_refused: ['prepare', { operationId: 'req-prepare-0003', action: 'sell', assetId: 'tesla-xstock', amountAtomic: '1000000' }],
  prepare_destination_refused: ['prepare', send('req-prepare-0004', OTHER)],
  prepare_memo_refused: ['prepare', send('req-prepare-0005')],
  prepare_unauthenticated: ['prepare', send('req-prepare-0006')],
  prepare_no_connection: ['prepare', send('req-prepare-0007')],
  prepare_identity_field: ['prepare', send('req-prepare-0008')],
  prepare_asset_not_supported: ['prepare', { ...send('req-prepare-0051'), assetId: 'solana' }],
  execute_pending: ['execute', { operationId: 'req-execute-0001', intentId: SENT }],
  execute_repeat: ['execute', { operationId: 'req-execute-0002', intentId: SENT }],
  execute_confirmed: ['execute', { operationId: 'req-execute-0003', intentId: SENT }],
  execute_busy_pending: ['execute', { operationId: 'req-execute-0021', intentId: SOME_INTENT }],
  execute_busy_locked: ['execute', { operationId: 'req-execute-0022', intentId: SOME_INTENT }],
  prepare_authority_expired: ['prepare', prepareFrom('prepare_authority_expired')],
  execute_refused_authority_expired: ['execute', executeFrom('execute_refused_authority_expired')],
  // A Send over the permission is held for the owner (dexter-api 4b278540).
  prepare_needs_approval_payment: ['prepare', prepareFrom('prepare_needs_approval_payment')],
  prepare_needs_approval_budget: ['prepare', prepareFrom('prepare_needs_approval_budget')],
  execute_needs_approval_budget: ['execute', executeFrom('execute_needs_approval_budget')],
  prepare_needs_approval_waiting: ['prepare', prepareFrom('prepare_needs_approval_waiting')],
  execute_needs_approval_waiting: ['execute', executeFrom('execute_needs_approval_waiting')],
  prepare_needs_approval_after_expiry: ['prepare', prepareFrom('prepare_needs_approval_after_expiry')],
  execute_needs_approval_after_expiry: ['execute', executeFrom('execute_needs_approval_after_expiry')],
  prepare_owner_declined: ['prepare', prepareFrom('prepare_owner_declined')],
  execute_owner_declined: ['execute', executeFrom('execute_owner_declined')],
  prepare_approved_payment: ['prepare', prepareFrom('prepare_approved_payment')],
  execute_approved_payment: ['execute', executeFrom('execute_approved_payment')],
  execute_one_use_other_payee_asks_again: ['execute', executeFrom('execute_one_use_other_payee_asks_again')],
  prepare_approved_budget: ['prepare', prepareFrom('prepare_approved_budget')],
  execute_approved_budget: ['execute', executeFrom('execute_approved_budget')],
  // The owner's budget raise in flight (dexter-api 305db8fb).
  prepare_raise_pending: ['prepare', send('req-prepare-0060')],
  execute_raise_pending: ['execute', { operationId: 'req-execute-0060', intentId: SOME_INTENT }],
  reconcile_raise_pending: ['reconcile', { intentId: SOME_INTENT }],
  // /sends is not an OpenDexter route; its answer has the same shape as Execute's.
  sends_raise_pending: ['execute', { operationId: 'req-execute-0061', intentId: SOME_INTENT }],
  execute_after_expired_pending: ['execute', { operationId: 'req-execute-0031', intentId: intentOf('execute_after_expired_pending') }],
  execute_unauthenticated: ['execute', { operationId: 'req-execute-0041', intentId: SOME_INTENT }],
  execute_intent_not_found: ['execute', { operationId: 'req-execute-0042', intentId: SOME_INTENT }],
  execute_intent_expired: ['execute', { operationId: 'req-execute-0043', intentId: SOME_INTENT }],
  status_submitted: ['status', { intentId: SENT }],
  status_confirmed: ['status', { intentId: SENT }],
  status_prepared: ['status', { intentId: PREPARED_ONLY }],
  status_intent_not_found: ['status', { intentId: SOME_INTENT }],
  reconcile_advanced: ['reconcile', { intentId: SENT }],
  reconcile_already_final: ['reconcile', { intentId: SENT }],
  reconcile_not_required: ['reconcile', { intentId: PREPARED_ONLY }],
  history: ['history', {}],
  history_page_1: ['history', { limit: 1 }],
  history_page_2: ['history', { limit: 1, cursor: states.history_page_1.body.nextCursor }],
  history_invalid_cursor: ['history', { limit: 1, cursor: 'not-a-cursor' }],
};

const WORK = {
  work_accepted: { operationId: '11111111-1111-4111-8111-111111111111', expectedRevision: 0, state: 'working', summary: 'Pricing a refill' },
  work_replayed: { operationId: '11111111-1111-4111-8111-111111111111', expectedRevision: 0, state: 'working', summary: 'Pricing a refill' },
  work_revision_conflict: { operationId: '22222222-2222-4222-8222-222222222222', expectedRevision: 0, state: 'waiting', summary: 'Waiting on a quote' },
  work_idempotency_conflict: { operationId: '11111111-1111-4111-8111-111111111111', expectedRevision: 0, state: 'working', summary: 'Different text' },
  work_unauthenticated: { operationId: '33333333-3333-4333-8333-333333333333', expectedRevision: 0, state: 'idle' },
  work_no_connection: { operationId: '33333333-3333-4333-8333-333333333333', expectedRevision: 0, state: 'idle' },
  work_invalid: { operationId: '33333333-3333-4333-8333-333333333333', expectedRevision: 0, state: 'idle' },
};
const PORTFOLIO = ['portfolio', 'portfolio_unauthenticated', 'portfolio_no_connection'];

test('every capture is replayed by exactly one test below', () => {
  assert.deepEqual([...Object.keys(GOVERNED), ...Object.keys(WORK), ...PORTFOLIO].sort(), Object.keys(states).sort());
});

function captured(name, seen = []) {
  const { httpStatus, headers = {}, body } = states[name];
  return async (url, init) => {
    seen.push({ url, init });
    return new Response(JSON.stringify(body), { status: httpStatus, headers: { 'content-type': 'application/json', ...headers } });
  };
}

function signatureOver(method, originalUrl, idempotencyKey, body, timestamp = String(NOW)) {
  const payload = ['dexter-governed-agent-internal/v1', timestamp, SESSION, method, originalUrl, idempotencyKey, canonicalHash(body ?? null)].join('\n');
  return createHmac('sha256', SECRET).update(payload, 'utf8').digest('hex');
}

// ── Signing ──────────────────────────────────────────────────────────────────

test('the Account profile signs every Account agent path with the governed runtime binding', () => {
  assert.deepEqual(ACCOUNT_AGENT_API_PROFILE.routes, {
    prepare: '/api/account/agent/actions/prepare',
    execute: '/api/account/agent/transactions/{intentId}/execute',
    status: '/api/account/agent/transactions/{intentId}/status',
    reconcile: '/api/account/agent/transactions/{intentId}/reconcile',
    history: '/api/account/agent/transactions/history',
  });
  assert.equal(ACCOUNT_AGENT_API_PROFILE.authPurpose, GOVERNED_AGENT_API_PROFILE.authPurpose);
  for (const [method, path, key, body] of [
    ['POST', '/api/account/agent/actions/prepare', 'req-prepare-0001', { action: 'send', assetId: 'usdc', amountAtomic: '30000', destinationOwner: PAYEE }],
    ['POST', `/api/account/agent/transactions/${SOME_INTENT}/execute`, 'req-execute-0001', {}],
    ['GET', `/api/account/agent/transactions/${SOME_INTENT}/status`, '', null],
    ['POST', `/api/account/agent/transactions/${SOME_INTENT}/reconcile`, '', {}],
    ['GET', '/api/account/agent/transactions/history?limit=1&cursor=abc', '', null],
    ['GET', ACCOUNT_AGENT_PORTFOLIO_PATH, '', null],
    ['GET', ACCOUNT_AGENT_AUTHORITY_PATH, '', null],
  ]) {
    const headers = buildGovernedBackendRequestAuth({ secret: SECRET, method, originalUrl: path, body, mcpSessionId: SESSION,
      idempotencyKey: key, now: NOW, profile: ACCOUNT_AGENT_API_PROFILE });
    assert.equal(headers['x-internal-signature'], signatureOver(method, path, key, body), path);
    assert.equal(headers['mcp-session-id'], SESSION);
    assert.equal(headers['idempotency-key'], key || undefined);
    assert.equal(verifyGovernedBackendRequestAuth({ secret: SECRET, method, originalUrl: path, body, headers, now: NOW,
      profile: ACCOUNT_AGENT_API_PROFILE }), true, path);
  }
});

test('each profile admits only its own sign-in\'s paths', () => {
  for (const path of ['/api/account/agent/actions/prepare', ACCOUNT_AGENT_PORTFOLIO_PATH, ACCOUNT_AGENT_AUTHORITY_PATH, ACCOUNT_AGENT_WORK_PATH]) {
    assert.throws(() => assertGovernedBackendOriginalUrl(GOVERNED_AGENT_API_PROFILE, path), /invalid_governed_backend_original_url/, path);
  }
  for (const path of ['/api/passkey-vault/governed-assets/agent/actions/prepare', '/api/passkey-vault/governed-assets/agent/trades', ACCOUNT_AGENT_WORK_PATH]) {
    assert.throws(() => assertGovernedBackendOriginalUrl(ACCOUNT_AGENT_API_PROFILE, path), /invalid_governed_backend_original_url/, path);
  }
});

test('governed calls on the Account profile go to /api/account/agent with the request\'s idempotency key', async () => {
  for (const [name, path, key, body] of [
    ['prepare_send_prepared', '/api/account/agent/actions/prepare', 'req-prepare-0001', { action: 'send', assetId: 'usdc', amountAtomic: '30000', destinationOwner: PAYEE }],
    ['execute_pending', `/api/account/agent/transactions/${SENT}/execute`, 'req-execute-0001', {}],
    ['status_submitted', `/api/account/agent/transactions/${SENT}/status`, '', null],
    ['reconcile_advanced', `/api/account/agent/transactions/${SENT}/reconcile`, '', {}],
    ['history_page_1', '/api/account/agent/transactions/history?limit=1', '', null],
  ]) {
    const [operation, input] = GOVERNED[name];
    const seen = [];
    await callGovernedAssetBackend({ apiBase: API, secret: SECRET, operation, input, mcpSessionId: SESSION, now: NOW,
      fetchImpl: captured(name, seen), profile: ACCOUNT_AGENT_API_PROFILE, normalize: normalizeAccountGovernedResult });
    assert.equal(seen.length, 1, name);
    assert.equal(seen[0].url, `${API}${path}`, name);
    assert.equal(seen[0].init.headers['idempotency-key'], key || undefined, name);
    assert.equal(seen[0].init.headers['x-internal-signature'], signatureOver(seen[0].init.method, path, key, body), name);
    assert.equal(seen[0].init.body, body === null ? undefined : JSON.stringify(body), name);
  }
});

test('the work report posts to /api/account/agent/work for Account sessions, signed over that path', async () => {
  const input = WORK.work_accepted;
  const seen = [];
  await callAgentWorkReportBackend({ apiBase: API, secret: SECRET, input, mcpSessionId: SESSION, now: NOW, rail: 'account', fetchImpl: captured('work_accepted', seen) });
  assert.equal(seen[0].url, `${API}${ACCOUNT_AGENT_WORK_PATH}`);
  const parsed = { ...input, summary: input.summary };
  assert.equal(seen[0].init.headers['x-internal-signature'], signatureOver('POST', ACCOUNT_AGENT_WORK_PATH, input.operationId, parsed));
  assert.equal(seen[0].init.headers['idempotency-key'], input.operationId);
  const vault = [];
  await callAgentWorkReportBackend({ apiBase: API, secret: SECRET, input, mcpSessionId: SESSION, now: NOW, fetchImpl: captured('work_accepted', vault) });
  assert.equal(vault[0].url, `${API}/api/passkey-vault/agents/self/work`);
  await assert.rejects(callAgentWorkReportBackend({ apiBase: API, secret: SECRET, input, mcpSessionId: SESSION, now: NOW, rail: 'other' }), /invalid_agent_work_report_rail/);
});

test('the Account portfolio read is a signed GET of /api/account/agent/portfolio', async () => {
  const seen = [];
  await fetchAccountPortfolio({ sessionId: SESSION, secret: SECRET, now: () => NOW, fetchImpl: async (path, init) => { seen.push({ path, init }); return captured('portfolio')(path, init); } });
  assert.equal(seen[0].path, ACCOUNT_AGENT_PORTFOLIO_PATH);
  assert.equal(seen[0].init.method, 'GET');
  assert.equal(seen[0].init.headers['x-internal-signature'], signatureOver('GET', ACCOUNT_AGENT_PORTFOLIO_PATH, '', null));
});

// ── Governed Send through the real MCP SDK ─────────────────────────────────

async function connectAccount(t, fetchImpl) {
  const server = new McpServer({ name: 'account-agent-captures', version: '1.0.0' });
  installOpenToolContracts(server, { rail: 'account' });
  for (const [operation, name] of Object.entries(GOVERNED_ASSET_TOOL_NAMES)) {
    if (operation === 'authorize') continue;
    registerOpenTool(server, name, { inputSchema: GOVERNED_ASSET_INPUT_SCHEMAS[operation] }, async (args) =>
      buildAccountGovernedToolResult(await callGovernedAssetBackend({ apiBase: API, secret: SECRET, operation, input: args,
        mcpSessionId: SESSION, now: NOW, fetchImpl: fetchImpl.current, profile: ACCOUNT_AGENT_API_PROFILE,
        normalize: normalizeAccountGovernedResult })));
  }
  registerOpenTool(server, 'dexter_account_history', { inputSchema: ACCOUNT_HISTORY_INPUT_SCHEMA }, async (args) =>
    buildAccountGovernedToolResult(await callGovernedAssetBackend({ apiBase: API, secret: SECRET, operation: 'history', input: args,
      mcpSessionId: SESSION, now: NOW, fetchImpl: fetchImpl.current, profile: ACCOUNT_AGENT_API_PROFILE,
      normalize: normalizeAccountGovernedResult })));
  const governed = new Set([...Object.values(GOVERNED_ASSET_TOOL_NAMES), 'dexter_account_history']);
  for (const name of OPEN_TOOL_NAMES.filter((tool) => !governed.has(tool))) {
    registerOpenTool(server, name, { inputSchema: {} }, async () => ({ content: [{ type: 'text', text: '{}' }] }));
  }
  finalizeOpenToolContracts(server);
  const client = new Client({ name: 'account-agent-captures-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const listed = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
  return { client, listed };
}

const factsOf = (name) => {
  const body = states[name].body;
  const business = body.business ?? body.statusAfter ?? body.items?.[0] ?? body;
  return [
    body.status ?? body.statusAfter?.status, body.code, body.error, body.reason, body.transactionSignature,
    body.statusAfter?.transactionSignature, ...(body.items ?? []).map((item) => item.transactionSignature),
    business.amountAtomic ? `${Number(business.amountAtomic) / 1e6} USDC` : null,
    business.destinationOwner, body.intentId,
  ].filter((fact) => typeof fact === 'string');
};

test('every governed capture answers through the real SDK with its facts, validated against the listed schema', async (t) => {
  const fetchImpl = { current: null };
  const { client, listed } = await connectAccount(t, fetchImpl);
  for (const [name, [operation, input]] of Object.entries(GOVERNED)) {
    fetchImpl.current = captured(name);
    // Account sessions read history with dexter_account_history.
    const tool = operation === 'history' ? 'dexter_account_history' : GOVERNED_ASSET_TOOL_NAMES[operation];
    const result = await client.callTool({ name: tool, arguments: input });
    const text = result.content.map((block) => block.text).join('\n');
    assert.ok(result.structuredContent?.presentation, `${name} keeps its presentation`);
    assert.doesNotMatch(text, /governed_backend_response_invalid/, `${name} fits the Account contract`);
    for (const fact of factsOf(name)) assert.ok(text.includes(fact), `${name} text lacks ${fact}:\n${text}`);
    // Present tense: say what exists and what happened.
    assert.doesNotMatch(text, /\byet\b|not available|coming soon/i, name);
    const validate = new AjvJsonSchemaValidator().getValidator(listed.get(tool).outputSchema);
    const validation = validate(result.structuredContent);
    assert.equal(validation.valid, true, `${name}: ${validation.errorMessage}`);
    const success = !states[name].body.error && states[name].httpStatus < 300 || name === 'reconcile_not_required';
    if (success) {
      const { presentation: _shown, ...detail } = result.structuredContent;
      assert.deepEqual(detail, states[name].body, `${name} keeps the exact answer`);
    } else {
      assert.deepEqual(Object.keys(result.structuredContent), ['presentation'], name);
    }
    assert.equal(result.isError === true, !success, name);
  }
});

test('a busy Account is retryable with retryAfterMs, nothing was sent, and nothing retries it', async (t) => {
  const fetchImpl = { current: null };
  const { client } = await connectAccount(t, fetchImpl);
  for (const name of ['execute_busy_pending', 'execute_busy_locked']) {
    const seen = [];
    fetchImpl.current = captured(name, seen);
    const [, input] = GOVERNED[name];
    const result = await client.callTool({ name: 'dexter_execute_asset_action', arguments: input });
    assert.equal(seen.length, 1, 'one request, no automatic retry');
    const shown = result.structuredContent.presentation;
    assert.equal(result.isError, true);
    assert.equal(shown.code, 'account_busy');
    assert.equal(shown.retryable, true);
    assert.equal(shown.retryAfterMs, 2000);
    assert.match(shown.summary, /waits and nothing was sent/);
    assert.deepEqual(shown.nextActions[0], { action: 'retry_same_request', operationId: input.operationId, intentId: input.intentId,
      retryAfterMs: 2000, reason: shown.nextActions[0].reason });
  }
});

test('Buy and Sell on the Account return the plain refusal and nothing else', async (t) => {
  const fetchImpl = { current: null };
  const { client } = await connectAccount(t, fetchImpl);
  for (const name of ['prepare_buy_refused', 'prepare_sell_refused']) {
    fetchImpl.current = captured(name);
    const result = await client.callTool({ name: 'dexter_prepare_asset_action', arguments: GOVERNED[name][1] });
    const shown = result.structuredContent.presentation;
    assert.equal(result.isError, true);
    assert.equal(shown.status, 'refused');
    assert.equal(shown.code, 'account_action_unavailable');
    assert.equal(shown.reason, 'swap_fee_not_in_program');
    assert.equal(shown.retryable, false);
    assert.equal(shown.intentId, undefined);
  }
});

test('prepared Send leads to one Execute of the same intent; confirmed leads to the Account holdings', async (t) => {
  const fetchImpl = { current: captured('prepare_send_prepared') };
  const { client } = await connectAccount(t, fetchImpl);
  const prepared = (await client.callTool({ name: 'dexter_prepare_asset_action', arguments: GOVERNED.prepare_send_prepared[1] })).structuredContent.presentation;
  const preparedIntent = intentOf('prepare_send_prepared');
  assert.deepEqual(prepared.nextActions[0].arguments, { operationId: `execute:${preparedIntent}`, intentId: preparedIntent });
  assert.deepEqual(prepared.preview.amount, { amount: '0.03', symbol: 'USDC', amountAtomic: '30000', decimals: 6 });
  assert.equal(prepared.preview.totalRemaining.amount, '0.05');
  fetchImpl.current = captured('execute_confirmed');
  const confirmed = (await client.callTool({ name: 'dexter_execute_asset_action', arguments: GOVERNED.execute_confirmed[1] })).structuredContent.presentation;
  assert.equal(confirmed.finality, 'finalized');
  assert.equal(confirmed.nextActions[0].tool, 'dexter_account_portfolio');
});

test('answers that do not fit the Account contract are withheld, and the Vault contract stays unchanged', () => {
  const [operation, input] = GOVERNED.execute_confirmed;
  const fit = (body, httpStatus = 200) => normalizeAccountGovernedResult({ operation, input, httpStatus, body }).body.response.namespace;
  const base = states.execute_confirmed.body;
  assert.equal(fit(base), 'dexter-governed-agent-execute/v1');
  for (const [label, body, status] of [
    ['wrong status code', base, 202],
    ['confirmed without a successful execution', { ...base, business: { ...base.business, executionSucceeded: null } }, 200],
    ['other intent', { ...base, intentId: SOME_INTENT, operationId: `intent:${SOME_INTENT}` }, 200],
    ['Vault field', { ...base, attribution: { ...base.attribution, wallet: { ...base.attribution.wallet, vaultPda: PAYEE } } }, 200],
    ['missing field', (({ evidenceDigest: _drop, ...rest }) => rest)(base), 200],
  ]) {
    assert.equal(fit(body, status), 'opendexter-governed-backend-failure/v1', label);
  }
  const { digest: _digest, ...reconcileUnsigned } = states.reconcile_advanced.body;
  assert.equal(normalizeAccountGovernedResult({ operation: 'reconcile', input: GOVERNED.reconcile_advanced[1], httpStatus: 200,
    body: { ...reconcileUnsigned, digest: 'a'.repeat(64) } }).body.response.namespace, 'opendexter-governed-backend-failure/v1');
  // The Vault normalizer still refuses an Account answer.
  for (const name of ['prepare_send_prepared', 'execute_confirmed', 'status_confirmed', 'history']) {
    const [op, args] = GOVERNED[name];
    assert.equal(normalizeGovernedAssetResult({ operation: op, input: args, httpStatus: 200, body: states[name].body }).body.namespace,
      'opendexter-governed-backend-failure/v1', name);
  }
});

test('Account sessions register the governed tools with Account contracts; Vault sessions keep theirs', () => {
  for (const [operation, name] of Object.entries(GOVERNED_ASSET_TOOL_NAMES)) {
    if (operation === 'authorize') continue;
    assert.equal(openToolContractFor(name, 'account').outputSchema, ACCOUNT_PRESENTED_OUTPUT_SCHEMAS[operation]);
    assert.equal(openToolContractFor(name, 'vault'), OPEN_TOOL_CONTRACTS[name]);
  }
  const description = openToolContractFor('dexter_prepare_asset_action', 'account').description;
  assert.match(description, /USDC Send/);
  assert.doesNotMatch(description, /\b(?:Buy|Sell|stock|dexter_wallet)/);
  assert.throws(() => installOpenToolContracts({ registerTool() {} }, { rail: 'other' }), /invalid_open_tool_rail/);
});

test('an Account answer on a Vault session fails the Vault result policy, and the reverse', () => {
  const [operation, input] = GOVERNED.execute_confirmed;
  const account = buildAccountGovernedToolResult(normalizeAccountGovernedResult({ operation, input, httpStatus: 200, body: states.execute_confirmed.body }));
  assert.throws(() => applyOpenToolResultPolicy('dexter_execute_asset_action', account));
  assert.equal(applyOpenToolResultPolicy('dexter_execute_asset_action', account, { rail: 'account' }).isError, false);
});

// ── Work report ──────────────────────────────────────────────────────────────

test('every work-report capture keeps its acknowledgement or error through the real client and builder', async () => {
  for (const [name, input] of Object.entries(WORK)) {
    // The client refuses a report observed in its future, so read at the recording's time.
    const recordedAt = Date.parse(states.work_accepted.body.report.observedAt);
    const body = await callAgentWorkReportBackend({ apiBase: API, secret: SECRET, input, mcpSessionId: SESSION, now: recordedAt, rail: 'account', fetchImpl: captured(name) });
    assert.deepEqual(body, states[name].body, name);
    const result = buildAgentWorkReportModelResult({ input, result: body });
    assert.equal(result.isError === true, states[name].httpStatus !== 200, name);
    if (body.code) assert.equal(result.structuredContent.code, body.code, name);
  }
});

// ── Portfolio ────────────────────────────────────────────────────────────────

test('the Account portfolio keeps every holding and custody record; failures say why', async () => {
  const portfolio = projectAccountPortfolio(200, states.portfolio.body);
  assert.equal(portfolio.ok, true);
  assert.deepEqual(portfolio.account, states.portfolio.body.account);
  assert.equal(portfolio.portfolio.walletAddress, states.portfolio.body.account.walletAddress);
  assert.deepEqual(portfolio.portfolio.holdings.map((h) => [h.mint, h.amountRaw, h.displayAmount]),
    states.portfolio.body.portfolio.holdings.map((h) => [h.mint, h.amountRaw, h.displayAmount]));
  // Recorded on a local cluster, the snapshot still reads solana-mainnet (API FEATURE MOVE's known issue).
  assert.equal(portfolio.portfolio.network, 'solana-mainnet');
  const call = async (result) => {
    let handler;
    const server = { registerTool(_name, _config, fn) { handler = fn; return {}; } };
    installOpenToolContracts(server, { rail: 'account' });
    registerOpenTool(server, 'dexter_account_portfolio', { inputSchema: {} }, async () => result);
    return handler({}, { requestId: 'r1' });
  };
  const ok = await call({ content: [{ type: 'text', text: JSON.stringify(portfolio) }], structuredContent: portfolio });
  const text = ok.content[0].text;
  for (const fact of ['0.001', 'SOL', '2.5', 'Cust111111111111111111111111111111111111111', 'accounted cash 2500000', states.portfolio.body.account.principal]) {
    assert.ok(text.includes(fact), `portfolio text lacks ${fact}`);
  }
  assert.ok(OPEN_TOOL_CONTRACTS.dexter_account_portfolio.outputSchema.safeParse(ok.structuredContent).success);
  for (const [name, error] of [['portfolio_unauthenticated', 'agent_runtime_auth_invalid'], ['portfolio_no_connection', 'live_binding_not_found']]) {
    const failed = projectAccountPortfolio(states[name].httpStatus, states[name].body);
    assert.equal(failed.ok, false);
    assert.equal(failed.error, error);
    assert.equal(failed.retryable, false);
  }
  const mismatched = structuredClone(states.portfolio.body);
  mismatched.account.walletAddress = PAYEE;
  assert.equal(projectAccountPortfolio(200, mismatched).error, 'portfolio_response_invalid');
  assert.equal(withOpenResultText('dexter_account_portfolio', { content: [], structuredContent: projectAccountPortfolio(503, null) }).content[0].text.includes('could not be read'), true);
});

test('the hosted server for an Account session lists Account governed contracts without the Vault widgets', async (t) => {
  const { createOpenMcpServer } = await import('../open-mcp-server.mjs');
  const { openToolNamesForRail } = await import('../lib/open-tool-contracts.mjs');
  const list = async (rail) => {
    const server = createOpenMcpServer({ includeResources: false, rail, listedToolNames: () => openToolNamesForRail(rail) });
    const client = new Client({ name: `hosted-${rail}`, version: '1.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    t.after(async () => { await client.close(); await server.close(); });
    await Promise.all([client.connect(a), server.connect(b)]);
    return new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
  };
  const account = await list('account');
  const vault = await list('vault');
  assert.equal(account.has('dexter_account_portfolio'), true);
  assert.equal(account.get('dexter_account_portfolio').title, 'Dexter Account Portfolio');
  assert.equal(vault.has('dexter_account_portfolio'), false);
  const prepare = account.get('dexter_prepare_asset_action');
  assert.equal(prepare.description, openToolContractFor('dexter_prepare_asset_action', 'account').description);
  assert.equal(prepare._meta['openai/outputTemplate'], undefined);
  assert.notEqual(vault.get('dexter_prepare_asset_action')._meta['openai/outputTemplate'], undefined);
  assert.equal(vault.get('dexter_prepare_asset_action').description, OPEN_TOOL_CONTRACTS.dexter_prepare_asset_action.description);
  assert.notDeepEqual(prepare.outputSchema, vault.get('dexter_prepare_asset_action').outputSchema);
});

test('dexter_account_history is Account-only, reads the Account history route and names itself for more pages', async (t) => {
  const fetchImpl = { current: null };
  const { client, listed } = await connectAccount(t, fetchImpl);
  const tool = listed.get('dexter_account_history');
  assert.equal(tool.title, 'Dexter Account History');
  assert.deepEqual(tool.securitySchemes ?? tool._meta.securitySchemes, [{ type: 'oauth2', scopes: ['account.payments'] }]);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.doesNotMatch(tool.description, /\b(?:not available|yet|coming soon|Wallet)\b/i);
  const seen = [];
  fetchImpl.current = captured('history_page_1', seen);
  const result = await client.callTool({ name: 'dexter_account_history', arguments: { limit: 1 } });
  assert.equal(seen[0].url, `${API}/api/account/agent/transactions/history?limit=1`);
  const text = result.content.map((block) => block.text).join('\n');
  assert.ok(text.includes(`More history: dexter_account_history with cursor ${states.history_page_1.body.nextCursor}`));
  assert.doesNotMatch(text, /dexter_wallet_history/);
  const { openToolNamesForRail, OPEN_ACCOUNT_SESSION_ONLY_TOOL_NAMES } = await import('../lib/open-tool-contracts.mjs');
  assert.equal(OPEN_ACCOUNT_SESSION_ONLY_TOOL_NAMES.includes('dexter_account_history'), true);
  assert.equal(openToolNamesForRail('vault').includes('dexter_account_history'), false);
  assert.equal(openToolNamesForRail('account').includes('dexter_wallet_history'), false);
});


test('the Account portfolio says what each holding can do, never what it cannot', async () => {
  // SOL's capture has send: governed_asset_rail_not_live (Account Send moves USDC).
  const data = projectAccountPortfolio(200, states.portfolio.body);
  let handler;
  const server = { registerTool(_name, _config, fn) { handler = fn; return {}; } };
  installOpenToolContracts(server, { rail: 'account' });
  registerOpenTool(server, 'dexter_account_portfolio', { inputSchema: {} }, async () =>
    ({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data }));
  const result = await handler({}, { requestId: 'r1' });
  const text = result.content.map((block) => block.text).join('\n');
  const everything = `${text}\n${JSON.stringify(result.structuredContent)}`;
  const banned = /can['’]?t send|cannot send|not available|unavailable|\byet\b|not[_ ]live|rail_not_live|coming soon|has not been checked/i;
  assert.doesNotMatch(everything, banned);
  assert.match(text, /SOL actions: view, receive\./);
  assert.match(text, /UNKNOWN actions: view\./);
  const sol = result.structuredContent.portfolio.holdings.find((h) => h.mint === 'native:SOL');
  assert.deepEqual(sol.availableActions, ['view', 'receive']);
  assert.deepEqual(sol.capabilities.map((c) => c.action), ['view', 'receive']);
});

test('refusals keep their plain reason and message, and nothing was prepared or sent', async (t) => {
  const fetchImpl = { current: null };
  const { client } = await connectAccount(t, fetchImpl);
  for (const [name, tool, code] of [
    ['prepare_asset_not_supported', 'dexter_prepare_asset_action', 'asset_not_supported'],
    ['prepare_authority_expired', 'dexter_prepare_asset_action', 'agent_authority_unavailable'],
    ['execute_refused_authority_expired', 'dexter_execute_asset_action', 'WALLET_SEND_PERMISSION_UNAVAILABLE'],
  ]) {
    const seen = [];
    fetchImpl.current = captured(name, seen);
    const result = await client.callTool({ name: tool, arguments: GOVERNED[name][1] });
    const shown = result.structuredContent.presentation;
    const text = result.content.map((block) => block.text).join('\n');
    assert.equal(seen.length, 1, name);
    assert.equal(result.isError, true, name);
    assert.deepEqual(Object.keys(result.structuredContent), ['presentation'], name);
    assert.equal(shown.status, 'refused', name);
    assert.equal(shown.code, code, name);
    assert.equal(shown.retryable, false, name);
    assert.equal(shown.transactionSignature, undefined, name);
    assert.ok(text.includes(states[name].body.explanation), `${name} keeps the API's message`);
    assert.doesNotMatch(text, /\b(?:paid|submitted|confirmed|finalized)\b|\byet\b|not available|coming soon/i, name);
    assert.notEqual(shown.nextActions[0].tool, 'dexter_execute_asset_action', name);
  }
});

test('during the owner\'s budget raise, Prepare, Execute, Reconcile and the send wait: nothing sent, same request after retryAfterMs', async (t) => {
  const fetchImpl = { current: null };
  const { client } = await connectAccount(t, fetchImpl);
  for (const [name, tool, label] of [
    ['prepare_raise_pending', 'dexter_prepare_asset_action', 'Prepare'],
    ['execute_raise_pending', 'dexter_execute_asset_action', 'Send'],
    ['reconcile_raise_pending', 'dexter_reconcile_asset_action', 'Reconcile'],
    ['sends_raise_pending', 'dexter_execute_asset_action', 'Send'],
  ]) {
    const seen = [];
    fetchImpl.current = captured(name, seen);
    const input = GOVERNED[name][1];
    const result = await client.callTool({ name: tool, arguments: input });
    const shown = result.structuredContent.presentation;
    const text = result.content.map((block) => block.text).join('\n');
    assert.equal(seen.length, 1, `${name}: one request, no automatic retry`);
    assert.equal(result.isError, true, name);
    assert.equal(shown.code, 'account_busy', name);
    assert.equal(shown.reason, 'raise_pending', name);
    assert.equal(shown.retryable, true, name);
    assert.equal(shown.retryAfterMs, 2000, name);
    assert.equal(shown.summary, `The owner is changing this agent's budget, so this ${label} waits and nothing was sent. OpenDexter does not retry a payment by itself.`, name);
    assert.deepEqual(shown.nextActions[0], { action: 'retry_same_request', operationId: input.operationId ?? null,
      intentId: input.intentId ?? null, retryAfterMs: 2000, reason: shown.nextActions[0].reason }, name);
    assert.doesNotMatch(text, /\byet\b|coming soon|confirmed|finalized|\bpaid\b/i, name);
  }
});

test('a status read answers normally during a raise', async (t) => {
  const fetchImpl = { current: captured('status_confirmed') };
  const { client } = await connectAccount(t, fetchImpl);
  const result = await client.callTool({ name: 'dexter_asset_action_status', arguments: GOVERNED.status_confirmed[1] });
  assert.equal(result.isError, false);
  // No raise answer exists for status: the Account schema refuses one.
  assert.equal(normalizeAccountGovernedResult({ operation: 'status', input: { intentId: SOME_INTENT }, httpStatus: 503,
    body: states.execute_raise_pending.body }).body.response.namespace, 'opendexter-governed-backend-failure/v1');
});

// ── Owner approval of a held Send (dexter-api 4b278540) ─────────────────────

const APPROVE = /^https:\/\/dexter\.cash\/account\/agents\/aac_[0-9a-f]{48}\/approve\/aap_[0-9a-f]{32}$/;

async function callCapture(client, fetchImpl, name) {
  const [operation, input] = GOVERNED[name];
  fetchImpl.current = captured(name);
  const result = await client.callTool({ name: GOVERNED_ASSET_TOOL_NAMES[operation], arguments: input });
  return { result, shown: result.structuredContent.presentation, text: result.content.map((block) => block.text).join('\n'), input };
}

test('a held Send asks the owner with the approve link and id, and resumes the same request, nothing sent', async (t) => {
  const fetchImpl = { current: null };
  const { client } = await connectAccount(t, fetchImpl);
  for (const [name, reason, limit] of [
    ['prepare_needs_approval_payment', 'per_payment_limit', '0.03'],
    ['prepare_needs_approval_budget', 'budget_exhausted', '0.02'],
    ['execute_needs_approval_budget', 'budget_exhausted', '0.02'],
  ]) {
    const body = states[name].body;
    const { result, shown, text, input } = await callCapture(client, fetchImpl, name);
    assert.equal(result.isError, true, name);
    assert.equal(shown.status, 'needs-approval', name);
    assert.equal(shown.reason, reason, name);
    assert.equal(shown.code, reason, name);
    assert.equal(shown.intentId, body.intentId, name);
    assert.equal(shown.approvalId, body.approvalId, name);
    assert.match(shown.approvalUrl, APPROVE, name);
    assert.equal(shown.approvalUrl, body.approvalUrl, name);
    assert.equal(shown.limit.amount, limit, name);
    assert.ok(text.includes(body.message), name);
    assert.ok(text.includes(`Owner approval link: ${body.approvalUrl}`), name);
    assert.ok(text.includes(`Approval ID: ${body.approvalId}`), name);
    assert.match(shown.summary, /held for the owner's approval, and nothing was sent/, name);
    assert.deepEqual(shown.nextActions.map((step) => step.action), ['open_approval', 'retry_same_request'], name);
    assert.equal(shown.nextActions[1].operationId, input.operationId, name);
    assert.equal(shown.nextActions[1].intentId, body.intentId, name);
    assert.match(shown.nextActions[1].reason, /same operationId/, name);
    assert.doesNotMatch(text, /\b(?:paid|confirmed|finalized)\b|\byet\b|coming soon/i, name);
  }
});

test('waiting returns the same ask; after expiry the same intent gets a new ask; another payee asks again', async (t) => {
  const fetchImpl = { current: null };
  const { client } = await connectAccount(t, fetchImpl);
  const prepareWaiting = (await callCapture(client, fetchImpl, 'prepare_needs_approval_waiting')).shown;
  const executeWaiting = (await callCapture(client, fetchImpl, 'execute_needs_approval_waiting')).shown;
  assert.equal(prepareWaiting.intentId, executeWaiting.intentId);
  assert.equal(prepareWaiting.approvalId, executeWaiting.approvalId);
  assert.match(prepareWaiting.summary, /^This send is waiting for your approval\./);
  const prepareExpired = (await callCapture(client, fetchImpl, 'prepare_needs_approval_after_expiry')).shown;
  const executeExpired = (await callCapture(client, fetchImpl, 'execute_needs_approval_after_expiry')).shown;
  assert.equal(prepareExpired.intentId, prepareWaiting.intentId);
  assert.notEqual(prepareExpired.approvalId, prepareWaiting.approvalId);
  assert.notEqual(executeExpired.approvalId, prepareWaiting.approvalId);
  assert.equal(executeExpired.limit.amount, '0.03');
  const other = (await callCapture(client, fetchImpl, 'execute_one_use_other_payee_asks_again')).shown;
  assert.equal(other.status, 'needs-approval');
  assert.match(other.approvalUrl, APPROVE);
});

test('a declined Send is final: the reason, the ask it answered, nothing sent and no retry', async (t) => {
  const fetchImpl = { current: null };
  const { client } = await connectAccount(t, fetchImpl);
  for (const name of ['prepare_owner_declined', 'execute_owner_declined']) {
    const { result, shown, text } = await callCapture(client, fetchImpl, name);
    assert.equal(result.isError, true, name);
    assert.equal(shown.status, 'refused', name);
    assert.equal(shown.code, 'owner_declined', name);
    assert.equal(shown.retryable, false, name);
    assert.equal(shown.intentId, states[name].body.intentId, name);
    assert.equal(shown.approvalId, states[name].body.approvalId, name);
    assert.equal(shown.summary, 'The owner of this Dexter Account declined this send. Nothing was sent.', name);
    assert.deepEqual(shown.nextActions, [{ action: 'use_returned_recovery', reason: 'The owner declined this Send. Tell the user, and do not send it again.' }], name);
    assert.doesNotMatch(text, /\b(?:paid|confirmed|finalized)\b|\byet\b/i, name);
  }
});

test('an approved Send prepares the same request and executes the same intent', async (t) => {
  const fetchImpl = { current: null };
  const { client } = await connectAccount(t, fetchImpl);
  for (const [prepare, execute, label] of [
    ['prepare_approved_payment', 'execute_approved_payment', 'payment'],
    ['prepare_approved_budget', 'execute_approved_budget', 'budget'],
  ]) {
    const prepared = await callCapture(client, fetchImpl, prepare);
    const body = states[prepare].body;
    assert.equal(prepared.result.isError, false, label);
    assert.equal(prepared.shown.status, 'prepared', label);
    assert.equal(prepared.shown.approval.status, 'approved', label);
    assert.equal(prepared.shown.summary, 'The owner approved this Send. It is prepared and ready to execute. Nothing has been sent.', label);
    assert.equal(body.replayed, true, `${label}: the same Prepare request returns the held intent`);
    assert.deepEqual(prepared.shown.nextActions[0].arguments, { operationId: `execute:${body.intentId}`, intentId: body.intentId }, label);
    const executed = await callCapture(client, fetchImpl, execute);
    assert.equal(executed.shown.intentId, body.intentId, label);
    assert.equal(executed.shown.status, 'pending', label);
    assert.equal(executed.shown.transactionSignature, states[execute].body.transactionSignature, label);
  }
});
