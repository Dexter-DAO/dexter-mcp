// Real dexter-api Account x402 responses (API FEATURE MOVE, feat/account-x402-commerce
// 46036c7d, accountX402Commerce.pg.test.ts) replayed through dexter-mcp's builders.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const LOCAL = 'solana:11111111111111111111111111111111';
const LOCAL_MINT = 'AB3FQHskSYuWVw4M9EpGdxNzrAjBNiYGpbH4CVzLFene';
const { states } = JSON.parse(readFileSync(new URL('./fixtures/account-x402-responses.json', import.meta.url), 'utf8'));
const { buildHostedCheckModelResult } = await import('../lib/open-check-result.mjs');
const { sanitizeOpenX402IntentResult, isOpenX402AuthorityRequired, projectOpenX402AuthorizationRequired } = await import('../lib/open-x402-intent-api.mjs');
const { parseTestSolanaAssets } = await import('../lib/open-payment-networks.mjs');

const check = (name) => {
  const { body, httpStatus } = states[name];
  return buildHostedCheckModelResult({ checkResult: { ...body, httpStatus }, url: 'https://seller.test/x', method: 'GET', checkRequestId: body.checkRequestId ?? 'c1' });
};
const intent = (name) => {
  const { body, httpStatus } = states[name];
  return isOpenX402AuthorityRequired(body)
    ? projectOpenX402AuthorizationRequired({ intentId: body.intentId, data: body })
    : sanitizeOpenX402IntentResult(body, { intentId: body.intentId, httpStatus });
};
const fields = (r) => r.structuredContent ?? r;

test('a local-validator quote is refused unless this deployment names that network and mint', () => {
  delete process.env.OPEN_X402_TEST_SOLANA_ASSETS;
  assert.equal(fields(check('check_quote')).error, 'invalid_payment_quote');
  process.env.OPEN_X402_TEST_SOLANA_ASSETS = `${LOCAL}=${LOCAL_MINT}`;
  const quote = fields(check('check_quote'));
  assert.equal(quote.ok, true);
  assert.equal(typeof quote.intentId, 'string');
  assert.equal(quote.paymentOptions[0].network, LOCAL);
  assert.equal(quote.paymentOptions[0].priceFormatted, '0.03 USDC');
});

test('test-network configuration never widens mainnet and ignores malformed entries', () => {
  const pairs = parseTestSolanaAssets(`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp=${LOCAL_MINT}, bad, ${LOCAL}=${LOCAL_MINT}=x, ${LOCAL}=${LOCAL_MINT}`);
  assert.deepEqual([...pairs], [[LOCAL, LOCAL_MINT]]);
});

test('owner-approval answers carry the reason, the plain message and the approval link, on check and fetch', () => {
  process.env.OPEN_X402_TEST_SOLANA_ASSETS = `${LOCAL}=${LOCAL_MINT}`;
  for (const [name, reason] of [
    ['check_per_payment_limit', 'per_payment_limit'],
    ['check_budget_exhausted', 'budget_exhausted'],
    ['check_owner_generation_changed', 'owner-generation-changed'],
    ['check_authorization_required_connection_inactive', 'agent_connection_inactive'],
    ['fetch_owner_generation_changed', 'owner-generation-changed'],
    ['fetch_authorization_required_connection_inactive', 'agent_connection_inactive'],
  ]) {
    const r = fields(name.startsWith('check') ? check(name) : intent(name));
    assert.equal(r.ok, false, name);
    assert.equal(r.reason, reason, name);
    assert.equal(r.message, states[name].body.message, name);
    assert.equal(r.consentUrl, states[name].body.consentUrl, name);
    assert.match(r.consentUrl, /^https:\/\/dexter\.cash\/account\/agents\/new\?request_id=/, name);
    assert.equal(r.retryable, false, name);
  }
});

test('a payee outside the permission says which seller this agent can pay, with the approval link', () => {
  const r = fields(check('check_payee_mismatch'));
  assert.equal(r.message, 'This agent can only pay FR5p…CQzT.');
  assert.deepEqual(r.permittedPayee, { address: 'FR5pWwinRBn35GNhg7bsvw8Q13kRept2pm561DwZCQzT', name: null });
  assert.equal(r.consentUrl, 'https://dexter.cash/account/agents/new?request_id=req-x402-payee');
});

test('refusals and holds keep their retry facts and never invent a payment', () => {
  const interval = fields(check('check_minimum_interval'));
  assert.equal(interval.retryable, true);
  assert.equal(interval.retryAfterMs, 10000);
  assert.equal(fields(check('check_malformed_payment_option')).error, 'malformed_payment_option');
  const unavailable = intent('fetch_payment_unavailable');
  assert.equal(unavailable.error, 'account_payment_unavailable');
  assert.equal(unavailable.retryable, true);
  assert.equal(unavailable.payment.fundsMoved, false);
  const over = intent('fetch_over_ceiling');
  assert.equal(over.error, 'amount_exceeds_approved_ceiling');
  assert.equal(over.retryable, false);
  assert.equal(intent('status_prepared').status, 'prepared');
});
