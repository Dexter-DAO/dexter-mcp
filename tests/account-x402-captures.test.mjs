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
    // A new permission links to the connection request; a held payment to its approval.
    assert.match(r.consentUrl, /^https:\/\/dexter\.cash\/account\/agents\/(?:new\?request_id=|aac_[0-9a-f]{48}\/approve\/aap_[0-9a-f]{32}$)/, name);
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

// Held payments (dexter-api feat/account-x402-commerce 18afa675): the owner
// approves one payment over the permission; retries with the same intent report
// the approval's state and never imply that money moved.
const APPROVE_URL = /^https:\/\/dexter\.cash\/account\/agents\/aac_[0-9a-f]{48}\/approve\/aap_[0-9a-f]{32}$/;
const held = (r, name) => {
  const body = states[name].body;
  assert.equal(r.ok, false, name);
  assert.equal(r.authorizationRequired, true, name);
  assert.equal(r.approvalId, body.approvalId, name);
  assert.match(r.approvalId, /^aap_[0-9a-f]{32}$/, name);
  assert.equal(r.consentUrl, body.approvalUrl, name);
  assert.match(r.consentUrl, APPROVE_URL, name);
  assert.equal(r.consentUrl.endsWith(`/approve/${body.approvalId}`), true, name);
  assert.equal(r.reason, body.reason, name);
  assert.equal(r.message, body.message, name);
  if (r.payment) assert.equal(r.payment.fundsMoved, false, name);
  else assert.equal(r.paymentDispatched, undefined, name);
  return r;
};

test('a held payment carries its approvalId, the approve link, the reason and the plain message, on check and fetch', () => {
  process.env.OPEN_X402_TEST_SOLANA_ASSETS = `${LOCAL}=${LOCAL_MINT}`;
  for (const name of ['check_needs_approval_per_payment_limit', 'check_needs_approval_budget', 'check_per_payment_limit', 'check_budget_exhausted']) {
    const r = held(fields(check(name)), name);
    // The check created the held intent; that same intent pays after approval.
    assert.equal(r.intentId, states[name].body.intentId, name);
    assert.equal(r.quoteOnly, false, name);
    assert.equal(r.executionGuidance.supportedPath, 'owner_approval', name);
    assert.equal(r.executionGuidance.readyForFetch, false, name);
    assert.equal(r.executionGuidance.tool, 'x402_fetch', name);
    assert.match(r.executionGuidance.message, /nothing was paid/, name);
  }
  const waiting = held(intent('fetch_needs_approval_waiting'), 'fetch_needs_approval_waiting');
  assert.equal(waiting.continuation.action, 'complete_authorization');
  assert.equal(waiting.continuation.url, waiting.consentUrl);
  assert.match(waiting.continuation.message, /held for the owner's approval and nothing was paid/);
  assert.equal(waiting.outcome.payment, 'not_started');
});

test('waiting returns the same approvalId; an expired ask returns a new one', () => {
  const first = fields(check('check_needs_approval_per_payment_limit'));
  const waiting = intent('fetch_needs_approval_waiting');
  assert.equal(waiting.intentId, states.check_needs_approval_per_payment_limit.body.intentId);
  assert.equal(waiting.approvalId, first.approvalId);
  const renewed = held(intent('fetch_needs_approval_after_expiry'), 'fetch_needs_approval_after_expiry');
  assert.notEqual(renewed.approvalId, first.approvalId);
  const rose = held(intent('fetch_one_use_price_rose_new_ask'), 'fetch_one_use_price_rose_new_ask');
  assert.notEqual(rose.approvalId, first.approvalId);
  assert.equal(rose.payment.amountAtomic, '45000');
});

test('a declined payment is a refusal with owner_declined and nothing paid', () => {
  const declined = intent('fetch_owner_declined');
  assert.equal(declined.ok, false);
  assert.equal(declined.status, 'refused');
  assert.equal(declined.error, 'owner_declined');
  assert.equal(declined.reason, 'owner_declined');
  assert.equal(declined.message, 'The owner of this Dexter Account declined this payment. Nothing was paid.');
  assert.equal(declined.retryable, false);
  assert.equal(declined.authorizationRequired, undefined);
  assert.equal(declined.approvalId, undefined);
  assert.equal(declined.payment.fundsMoved, false);
  assert.notEqual(declined.continuation?.action, 'complete_authorization');
});

test('an approved payment passes the approval and reaches the payment; these captures stop at the SDK seam unpaid', () => {
  // Approved retries go ahead to pay. In the recorded chain the payment then
  // stops at the SDK's partial-signature seam (503, retryable), so no capture
  // shows funds moving; the result says so.
  const approved = intent('fetch_approved_budget_at_final_seam');
  assert.equal(approved.intentId, states.check_needs_approval_budget.body.intentId);
  assert.equal(approved.authorizationRequired, undefined);
  assert.equal(approved.approvalId, undefined);
  assert.equal(approved.error, 'account_payment_unavailable');
  assert.equal(approved.reason, 'sdk_partial_signature_unsupported');
  assert.equal(approved.retryable, true);
  assert.equal(approved.payment.fundsMoved, false);
  const oneUse = intent('fetch_one_use_payment_at_final_seam');
  assert.equal(oneUse.error, 'account_payment_unavailable');
  assert.equal(oneUse.payment.fundsMoved, false);
  // A lower requote under the approved amount is an ordinary quote.
  const requoted = fields(check('check_one_use_payment_requoted'));
  assert.equal(requoted.ok, true);
  assert.equal(requoted.paymentOptions[0].amountAtomic, '35000');
  // A one-use approval never widens the payee.
  const other = intent('fetch_one_use_other_payee_refused');
  assert.equal(other.error, 'permission_payee_mismatch');
  assert.equal(other.message, 'This agent can only pay FR5p…CQzT.');
});


test('a text-only host reads the approval link, approval id and state, never a sign-in prompt or a payment', async () => {
  process.env.OPEN_X402_TEST_SOLANA_ASSETS = `${LOCAL}=${LOCAL_MINT}`;
  const { buildHostedCheckToolResult } = await import('../lib/open-check-result.mjs');
  const { applyOpenToolResultPolicy } = await import('../lib/open-tool-contracts.mjs');
  const { withOpenResultText } = await import('../lib/open-result-text.mjs');
  const text = (tool, result) => withOpenResultText(tool, applyOpenToolResultPolicy(tool, result)).content[0].text;
  const asTool = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: true });
  const hold = states.check_needs_approval_per_payment_limit.body;
  for (const [tool, result] of [
    ['x402_check', buildHostedCheckToolResult(check('check_needs_approval_per_payment_limit'))],
    ['x402_fetch', asTool(intent('fetch_needs_approval_waiting'))],
  ]) {
    const t = text(tool, result);
    assert.ok(t.includes(hold.message), tool);
    assert.ok(t.includes(`Owner approval link: ${hold.approvalUrl}`), tool);
    assert.ok(t.includes(`Approval ID: ${hold.approvalId}`), tool);
    assert.ok(t.includes(hold.intentId), tool);
    assert.match(t, /nothing was paid/, tool);
    assert.doesNotMatch(t, /Connect or Authorize/, tool);
  }
  const declined = text('x402_fetch', asTool(intent('fetch_owner_declined')));
  assert.match(declined, /declined this payment\. Nothing was paid/);
  assert.match(declined, /continuation, action: report_failure/);
  assert.match(declined, /funds moved: false/);
});

// The owner's budget raise in flight (dexter-api feat/account-x402-commerce
// ccdbebb4): a short wait on the same intent, before any payment.
test('raise_pending on fetch says to try the same intent again shortly, with nothing paid and no new check', async () => {
  const { applyOpenToolResultPolicy } = await import('../lib/open-tool-contracts.mjs');
  const { withOpenResultText } = await import('../lib/open-result-text.mjs');
  const body = states.fetch_raise_pending.body;
  const r = intent('fetch_raise_pending');
  assert.equal(r.intentId, body.intentId);
  assert.equal(r.error, 'account_payment_unavailable');
  assert.equal(r.reason, 'raise_pending');
  assert.equal(r.retryable, true);
  assert.equal(r.retryAfterMs, 2000);
  assert.equal(r.retryWithSameIntentOnly, true);
  assert.deepEqual(r.continuation, { action: 'retry_same_intent', arguments: { intentId: body.intentId }, retryAfterMs: 2000,
    message: r.continuation.message });
  assert.equal(r.outcome.payment, 'not_started');
  assert.equal(r.outcome.delivery, 'not_started');
  const text = withOpenResultText('x402_fetch', applyOpenToolResultPolicy('x402_fetch',
    { content: [{ type: 'text', text: JSON.stringify(r) }], structuredContent: r, isError: true })).content[0].text;
  assert.match(text, /owner is changing this agent's budget, so this payment waits and nothing was paid/);
  assert.match(text, /same call again with this same intent/);
  assert.match(text, /Do not start a new check or another payment/);
  assert.doesNotMatch(text, /\byet\b|coming soon|\b(?:paid|payment) (?:confirmed|settled)\b|funds moved: true/i);
});

test('raise_pending on check waits on the same saved check, never a new one', async () => {
  const { buildHostedCheckToolResult } = await import('../lib/open-check-result.mjs');
  const { applyOpenToolResultPolicy } = await import('../lib/open-tool-contracts.mjs');
  const { withOpenResultText } = await import('../lib/open-result-text.mjs');
  const r = fields(check('check_raise_pending'));
  assert.equal(r.checkRequestId, 'req-x402-raise');
  assert.equal(r.reason, 'raise_pending');
  assert.equal(r.retryable, true);
  assert.equal(r.retryAfterMs, 2000);
  assert.equal(r.intentId, null);
  assert.deepEqual(r.recovery, { checkRequestId: 'req-x402-raise', tool: 'x402_status', arguments: { checkRequestId: 'req-x402-raise' },
    retryAfterMs: 2000, message: r.recovery.message });
  assert.equal(r.executionGuidance.nextAction, 'read_status');
  assert.equal(r.executionGuidance.reprobeAllowed, false);
  const text = withOpenResultText('x402_check', applyOpenToolResultPolicy('x402_check',
    buildHostedCheckToolResult(check('check_raise_pending')))).content[0].text;
  assert.match(text, /^The owner is changing this agent's budget, so this check waits and nothing was paid\./);
  assert.match(text, /read x402_status with this checkRequestId\. Do not start a new check or another payment/);
  assert.doesNotMatch(text, /\byet\b|coming soon|Connect or Authorize/i);
});

test('once the raise lands, x402_status on the same checkRequestId re-runs the saved check and hands the model its intent', async () => {
  process.env.OPEN_X402_TEST_SOLANA_ASSETS = `${LOCAL}=${LOCAL_MINT}`;
  const { buildHostedCheckStatusModelResult } = await import('../lib/open-check-result.mjs');
  // The waiting check points at x402_status on its own checkRequestId.
  const waiting = fields(check('check_raise_pending'));
  assert.deepEqual(waiting.recovery.arguments, { checkRequestId: waiting.checkRequestId });
  // dexter-api's check/status re-runs the saved request after the raise (check_status_after_raise).
  const { body, httpStatus } = states.check_status_after_raise;
  const recovered = buildHostedCheckStatusModelResult({ checkRequestId: body.checkRequestId, checkResult: { ...body, httpStatus } });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.checkRequestId, body.checkRequestId);
  assert.equal(recovered.intentId, body.intentId);
  assert.equal(recovered.quoteOnly, false);
  assert.equal(recovered.executionGuidance.supportedPath, 'fetch_by_intent');
  assert.equal(recovered.executionGuidance.readyForFetch, true);
  assert.deepEqual(recovered.executionGuidance.fetchArguments, ['intentId', 'maxAmountAtomic']);
  assert.equal(recovered.paymentOptions[0].amountAtomic, '30000');
  assert.equal(recovered.paymentOptions[0].priceFormatted, '0.03 USDC');
});

test('a different request under a saved check ID is a 409 conflict: nothing checked or paid, no automatic retry', async () => {
  const { buildHostedCheckStatusModelResult } = await import('../lib/open-check-result.mjs');
  const { applyOpenToolResultPolicy } = await import('../lib/open-tool-contracts.mjs');
  const { withOpenResultText } = await import('../lib/open-result-text.mjs');
  const { body, httpStatus } = states.check_raise_pending_request_conflict;
  for (const r of [
    buildHostedCheckStatusModelResult({ checkRequestId: body.checkRequestId, checkResult: { ...body, httpStatus } }),
    fields(check('check_raise_pending_request_conflict')),
  ]) {
    assert.equal(r.ok, false);
    assert.equal(r.error, 'check_request_conflict');
    assert.equal(r.retryable, false);
    assert.equal(r.intentId, null);
    assert.equal(r.executionGuidance.nextAction, 'stop');
    assert.equal(r.message, 'This check ID belongs to a different request, so nothing was checked or paid.');
    const text = withOpenResultText('x402_status', applyOpenToolResultPolicy('x402_status',
      { content: [{ type: 'text', text: JSON.stringify(r) }], structuredContent: r, isError: true })).content[0].text;
    assert.match(text, /^This check ID belongs to a different request, so nothing was checked or paid\./);
    assert.doesNotMatch(text, /could not be confirmed|\byet\b/);
  }
});
