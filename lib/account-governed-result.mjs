// Dexter Account rail: governed Send results (API FEATURE MOVE, dexter-api
// feat/account-agent-actions 19d63d33, src/routes/accountAgentActions.ts).
//
// The Account answers with the Vault's namespaces and field names, minus what an
// Account can't have (vaultPda, swigAddress, the operation ceremony, stock
// lineage, risk evidence) and plus its own identifiers (operationId,
// operationKey, wallet.principal, and runtime.connectionId with source
// account-agent-connection in place of the Vault's link token; dexter-api
// 19d63d33). These schemas hold exactly those bodies; the Vault's own contract
// in governed-asset-result.mjs is unchanged.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { dateTime, uuidString } from './zod-contract-primitives.mjs';
import {
  GOVERNED_ASSET_OPERATIONS,
  GOVERNED_HISTORY_CURSOR_MAX_LENGTH,
  GOVERNED_POSITIVE_U64_DECIMAL_SCHEMA,
  GOVERNED_U64_DECIMAL_SCHEMA,
} from './governed-asset-contract.mjs';
import {
  GOVERNED_BUSINESS_SCHEMA,
  GOVERNED_HTTP_REFUSAL_SCHEMA,
  GOVERNED_LOCAL_FAILURE_SCHEMA,
  buildGovernedAssetFailure,
} from './governed-asset-result.mjs';
import { canonicalHash } from './governed-canonical-identity.mjs';
import { readOpenX402ConsentUrl } from './open-x402-intent-api.mjs';

const UUID = uuidString();
const BOUNDED_ID = z.string().min(8).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
// The Account names its agent connection (aac_…) where the Vault named a link
// token; its runtime source is account-agent-connection (dexter-api 19d63d33).
const CONNECTION_ID = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const HASH = z.string().regex(/^[a-f0-9]{64}$/);
const U64 = GOVERNED_U64_DECIMAL_SCHEMA;
const POSITIVE_U64 = GOVERNED_POSITIVE_U64_DECIMAL_SCHEMA;
const ADDRESS = z.string().min(32).max(64);
const SIGNATURE = z.string().min(1).max(256);
const TIMESTAMP = dateTime();
const REASON = z.string().min(1).max(128);
const EXPLANATION = z.string().min(1).max(1_024);
const VERSION = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const ACCOUNT_HISTORY_TOOL_NAME = 'dexter_account_history';
// dexter_account_history's input: the governed history read, named for the Account.
export const ACCOUNT_HISTORY_INPUT_SCHEMA = z.object({
  limit: z.number().int().min(1).max(100).optional().describe('Entries per page; the server default is 25.'),
  cursor: z.string().min(1).max(GOVERNED_HISTORY_CURSOR_MAX_LENGTH).optional()
    .describe('Opaque nextCursor from a prior dexter_account_history response.'),
}).strict();

export const ACCOUNT_GOVERNED_ENVELOPE_NAMESPACE = 'opendexter-account-governed-result/v1';
const APPROVAL_ID = /^aap_[0-9a-f]{32}$/;

// A Send over the permission is held for the owner (dexter-api 4b278540): the
// answer asks for approval of this exact intent. amountAtomic and limitAtomic
// come with a new ask; a repeat of the same ask carries the plain message.
const approvalAsk = {
  authorizationRequired: z.literal(true),
  reason: REASON,
  message: EXPLANATION,
  approvalId: z.string().min(1).max(128),
  approvalUrl: z.string().min(1).max(2_048),
  nextAction: z.object({ kind: z.literal('approve'), url: z.string().min(1).max(2_048) }).strict(),
  amountAtomic: U64.optional(),
  limitAtomic: U64.optional(),
};
const LOCAL_FAILURE_NAMESPACE = 'opendexter-governed-backend-failure/v1';

const accountWallet = z.object({
  principal: ADDRESS,
  walletAddress: ADDRESS.nullable(),
}).strict();

const attribution = z.object({
  actor: z.literal('agent'),
  runtime: z.object({
    source: z.literal('account-agent-connection'),
    agentId: CONNECTION_ID,
    connectionId: CONNECTION_ID,
  }).strict(),
  wallet: accountWallet,
  grant: z.object({
    authorityNamespace: z.literal('account-spending-permission'),
    id: HASH,
    expiresAt: TIMESTAMP.nullable(),
  }).strict(),
}).strict().refine((value) => value.runtime.agentId === value.runtime.connectionId,
  'the Account names one connection');

const business = GOVERNED_BUSINESS_SCHEMA.refine(
  (value) => value.action === 'send' && value.assetId === 'usdc'
    && value.requestedCompanyQuery === undefined,
  'an Account business state is a USDC Send',
);

const preview = z.object({
  action: z.literal('send'),
  assetId: z.literal('usdc'),
  symbol: z.literal('USDC'),
  amountAtomic: POSITIVE_U64,
  requestAmountKind: z.literal('input'),
  destinationOwner: ADDRESS,
  mint: ADDRESS,
  perPaymentAtomic: U64.nullable(),
  totalRemainingAtomic: U64.nullable(),
}).strict();

const preparedObject = z.object({
  namespace: z.literal('dexter-governed-agent-action/v1'),
  requestId: BOUNDED_ID,
  executed: z.literal(false),
  attribution,
  business,
  status: z.literal('prepared'),
  intentId: UUID,
  planId: BOUNDED_ID,
  replayed: z.boolean(),
  approval: z.union([
    z.object({ status: z.literal('not-required'), reasons: z.tuple([]) }).strict(),
    z.object({ status: z.literal('owner-approval-required'), reasons: z.array(REASON).max(32) }).strict(),
    // The owner approved this held Send; the same request now prepares it.
    z.object({ status: z.literal('approved'), reasons: z.array(REASON).max(32), approvalId: z.string().min(1).max(128) }).strict(),
  ]),
  effectiveExpiresAt: TIMESTAMP,
  authoritySnapshotDigest: HASH,
  preview,
  account: z.null(),
  execution: z.object({
    status: z.literal('not-executed'),
    signed: z.literal(false),
    submitted: z.literal(false),
  }).strict(),
}).strict();
const prepared = preparedObject.superRefine((value, context) => {
  if (
    value.planId !== value.intentId
    || value.business.lifecycle !== 'not-created'
    || value.business.amountAtomic !== value.preview.amountAtomic
    || value.business.destinationOwner !== value.preview.destinationOwner
  ) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'prepared Send terms must agree' });
  }
});

const prepareNeedsApproval = preparedObject.extend({
  status: z.literal('needs-approval'),
  approval: z.object({ status: z.literal('owner-approval-required'), reasons: z.array(REASON).min(1).max(32) }).strict(),
  ...approvalAsk,
}).strict().superRefine((value, context) => {
  if (
    value.planId !== value.intentId
    || value.business.lifecycle !== 'not-created'
    || value.business.amountAtomic !== value.preview.amountAtomic
    || value.business.destinationOwner !== value.preview.destinationOwner
    || !value.approval.reasons.includes(value.reason)
    || !value.business.refusalOrEscalationReasons.includes(value.reason)
    || value.nextAction.url !== value.approvalUrl
  ) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'a held Send must name one ask for its exact terms' });
  }
});

const prepareRefused = z.object({
  namespace: z.literal('dexter-governed-agent-action/v1'),
  requestId: BOUNDED_ID,
  executed: z.literal(false),
  attribution,
  business,
  status: z.literal('refused'),
  code: REASON,
  explanation: EXPLANATION,
  retryable: z.boolean(),
  // An owner's decline names the held intent and its ask.
  intentId: UUID.optional(),
  approvalId: z.string().min(1).max(128).optional(),
}).strict().refine((value) => value.business.refusalOrEscalationReasons.includes(value.code)
  && value.business.lifecycle === 'not-created', 'refusal reason must be recorded');

// Buy and Sell: one typed refusal until the Account program carries the swap fee.
const actionUnavailable = z.object({
  error: z.literal('account_action_unavailable'),
  reason: REASON,
}).strict();

// Every payment-moving route: one payment at a time per Account. While the
// owner's budget raise is in flight, prepare, execute and reconcile answer it
// with reason raise_pending and a message (dexter-api 305db8fb); status reads
// answer normally.
const accountBusy = z.object({
  ok: z.literal(false).optional(),
  error: z.literal('account_busy'),
  reason: REASON.optional(),
  retryable: z.literal(true),
  message: EXPLANATION.optional(),
}).strict();

const executeObject = z.object({
  namespace: z.literal('dexter-governed-agent-execute/v1'),
  status: z.enum(['pending', 'confirmed', 'uncertain', 'refused', 'needs-approval']),
  requestId: BOUNDED_ID,
  intentId: UUID,
  operationId: BOUNDED_ID,
  operationKey: HASH.nullable(),
  attemptId: z.null(),
  transactionSignature: SIGNATURE.nullable(),
  executed: z.boolean(),
  code: REASON.nullable(),
  explanation: EXPLANATION.nullable(),
  attribution,
  business,
  evidenceDigest: HASH.nullable(),
  ...Object.fromEntries(Object.entries(approvalAsk).map(([key, schema]) => [key, schema.optional()])),
}).strict();
const ASK_FIELDS = Object.keys(approvalAsk);
const execute = executeObject.superRefine((value, context) => {
  const state = value.business;
  const consistent = value.operationId === `intent:${value.intentId}` && (
    value.status === 'confirmed'
      ? value.executed === true && value.transactionSignature !== null && value.code === null
        && state.lifecycle === 'confirmed' && state.settlement === 'landed'
        && state.executionSucceeded === true && ['confirmed', 'finalized'].includes(state.finality)
      : value.status === 'pending'
        ? value.executed === true && value.code === null && state.executionSucceeded === null
        : value.status === 'refused'
          ? value.executed === false && value.code !== null && state.executionSucceeded !== true
          : value.status === 'needs-approval'
            ? value.executed === false && value.transactionSignature === null && value.code === value.reason
              && value.approvalUrl !== undefined && value.nextAction?.url === value.approvalUrl
              && state.lifecycle === 'not-created' && state.refusalOrEscalationReasons.includes(value.reason)
            : state.executionSucceeded !== true)
    // Ask fields belong to a held Send only; a decline keeps its approvalId.
    && (value.status === 'needs-approval'
      || ASK_FIELDS.every((key) => value[key] === undefined || (key === 'approvalId' && value.status === 'refused')));
  if (!consistent) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'execute state must agree with its business state' });
  }
});

const statusObject = z.object({
  namespace: z.literal('dexter-governed-transaction-status/v1'),
  intentId: UUID.nullable(),
  operationId: BOUNDED_ID,
  operationKey: HASH.nullable(),
  attemptId: z.null(),
  requestId: BOUNDED_ID,
  action: z.literal('send'),
  assetId: z.literal('usdc'),
  assetMint: ADDRESS.nullable(),
  tokenProgram: z.enum(['spl-token', 'token-2022']),
  amountAtomic: POSITIVE_U64.nullable(),
  destinationOwner: ADDRESS.nullable(),
  protocolId: z.literal('spl-transfer'),
  wallet: accountWallet,
  actor: z.literal('agent'),
  runtime: z.object({
    principalSource: z.literal('account-agent-connection'),
    connectionId: CONNECTION_ID,
    surfaceBindingDigest: z.null(),
  }).strict(),
  agentId: CONNECTION_ID,
  grantId: HASH,
  grantRevision: z.null(),
  grantRevisionDigest: z.null(),
  grantRuleId: z.null(),
  authorityIdentity: z.object({
    authorityNamespace: z.literal('account-spending-permission'),
    permissionId: HASH,
  }).strict(),
  policyDecision: z.literal('allowed'),
  escalationReasons: z.array(REASON).max(32),
  authorityExpiresAt: TIMESTAMP.nullable(),
  ownerDecision: z.object({
    required: z.literal(false),
    status: z.literal('not-required'),
    reason: z.null(),
    decidedAt: z.null(),
  }).strict(),
  status: z.enum(['prepared', 'signed', 'submitted', 'confirmed', 'refused', 'ambiguous']),
  ledgerState: z.enum(['prepared', 'signed', 'broadcast', 'confirmed', 'ambiguous', 'provably_not_landed']),
  stateVersion: VERSION.nullable(),
  createdAt: TIMESTAMP.nullable(),
  lastActivityAt: TIMESTAMP.nullable(),
  transactionSignature: SIGNATURE.nullable(),
  submitted: z.boolean(),
  landingProof: z.boolean(),
  definitiveNonlandingProof: z.boolean(),
  executionSucceeded: z.boolean().nullable(),
  confirmationSlot: U64.nullable(),
  confirmationCommitment: z.enum(['confirmed', 'finalized']).nullable(),
  settlementFinalized: z.boolean(),
  reconciliationRequired: z.boolean(),
  canReconcile: z.boolean(),
  reconciliationKind: REASON.nullable(),
  reconciliationEvidenceDigest: HASH.nullable(),
  refusalSource: z.literal('executor').nullable(),
  refusalCode: REASON.nullable(),
  receiptPhases: z.array(REASON).max(32),
  replay: z.object({
    statusReadSafe: z.literal(true),
    reconcileSameAttemptOnly: z.literal(true),
    executeFromStatusForbidden: z.literal(true),
  }).strict(),
}).strict();

function statusConsistent(value) {
  const confirmed = value.status === 'confirmed';
  return (value.intentId === null || value.operationId === `intent:${value.intentId}`)
    && value.agentId === value.runtime.connectionId
    && value.grantId === value.authorityIdentity.permissionId
    && confirmed === value.landingProof
    && confirmed === (value.ledgerState === 'confirmed')
    && (!confirmed || (value.executionSucceeded === true && value.settlementFinalized === true
      && value.transactionSignature !== null && value.confirmationCommitment !== null))
    && (!value.definitiveNonlandingProof || (value.status === 'refused' && value.executionSucceeded === false))
    && (!value.canReconcile || value.reconciliationRequired);
}
const transactionStatus = statusObject.refine(statusConsistent, 'status fields must agree');

const historyObject = z.object({
  namespace: z.literal('dexter-governed-transaction-history/v1'),
  items: z.array(transactionStatus).max(100),
  nextCursor: z.string().min(1).max(GOVERNED_HISTORY_CURSOR_MAX_LENGTH).nullable(),
}).strict();

const reconcileObject = z.object({
  namespace: z.literal('dexter-governed-agent-reconcile/v1'),
  outcome: z.enum(['already-final', 'advanced', 'pending', 'not-required', 'unavailable']),
  phase: z.enum(['none', 'validator-reconciliation', 'final']),
  intentId: UUID,
  operationId: BOUNDED_ID,
  attemptId: z.null(),
  mutated: z.boolean(),
  stateVersionBefore: VERSION.nullable(),
  code: z.enum(['agent_reconciliation_still_uncertain', 'reconciliation_not_required']).nullable(),
  explanation: EXPLANATION,
  statusAfter: transactionStatus,
  digest: HASH,
}).strict();

// dexter-api digests the reconcile answer as sha256(JSON.stringify(answer
// without digest)), in the order it was sent.
function reconcileDigestMatches(value) {
  const { digest, ...identity } = value;
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex') === digest;
}
const reconcile = reconcileObject.superRefine((value, context) => {
  const final = ['confirmed', 'refused'].includes(value.statusAfter.status)
    && (value.statusAfter.landingProof || value.statusAfter.definitiveNonlandingProof);
  const consistent = value.statusAfter.intentId === value.intentId
    && value.statusAfter.operationId === value.operationId
    && (value.phase === 'final') === final
    && (['already-final', 'advanced'].includes(value.outcome) ? final : true)
    && (value.outcome === 'not-required') === (value.code === 'reconciliation_not_required')
    && reconcileDigestMatches(value);
  if (!consistent) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'reconcile outcome must agree with its status' });
  }
});

export const ACCOUNT_GOVERNED_SUCCESS_OBJECTS = Object.freeze({
  prepare: preparedObject,
  execute: executeObject,
  status: statusObject,
  reconcile: reconcileObject,
  history: historyObject,
});

export const ACCOUNT_GOVERNED_SUCCESS_SCHEMAS = Object.freeze({
  prepare: prepared,
  execute,
  status: transactionStatus,
  reconcile,
  history: historyObject,
});

const ACCOUNT_RESPONSE_SCHEMAS = Object.freeze({
  prepare: z.union([prepared, prepareNeedsApproval, prepareRefused, actionUnavailable, accountBusy, GOVERNED_HTTP_REFUSAL_SCHEMA]),
  execute: z.union([execute, accountBusy, GOVERNED_HTTP_REFUSAL_SCHEMA]),
  status: z.union([transactionStatus, GOVERNED_HTTP_REFUSAL_SCHEMA]),
  reconcile: z.union([reconcile, accountBusy, GOVERNED_HTTP_REFUSAL_SCHEMA]),
  history: z.union([historyObject, GOVERNED_HTTP_REFUSAL_SCHEMA]),
});

const envelope = z.object({
  namespace: z.literal(ACCOUNT_GOVERNED_ENVELOPE_NAMESPACE),
  operation: z.enum(GOVERNED_ASSET_OPERATIONS),
  operationId: BOUNDED_ID.nullable(),
  intentId: UUID.nullable(),
  httpStatus: z.number().int().min(0).max(599),
  retryAfterMs: z.number().int().min(0).max(86_400_000).nullable(),
  response: z.record(z.string(), z.unknown()),
}).strict();

function expectedHttpStatus(operation, body) {
  if (body.namespace === 'dexter-governed-agent-http-refusal/v1') return (status) => status >= 400 && status <= 599;
  if (body.error === 'account_busy') return (status) => status === 503;
  if (body.error === 'account_action_unavailable') return (status) => status === 422;
  if (operation === 'prepare') return (status) => status === ({ prepared: 200, 'needs-approval': 403 }[body.status] ?? 422);
  if (operation === 'execute') {
    const expected = { confirmed: 200, pending: 202, uncertain: 503, refused: 422, 'needs-approval': 403 }[body.status];
    return (status) => status === expected;
  }
  if (operation === 'reconcile') {
    const expected = { 'already-final': 200, advanced: 200, pending: 202, unavailable: 503, 'not-required': 409 }[body.outcome];
    return (status) => status === expected;
  }
  return (status) => status === 200;
}

function responseMatchesInput(operation, input, body) {
  if (body.namespace === 'dexter-governed-agent-http-refusal/v1') return true;
  if (body.error === 'account_busy') return ['prepare', 'execute', 'reconcile'].includes(operation);
  if (body.error === 'account_action_unavailable') return operation === 'prepare' && ['buy', 'sell'].includes(input.action);
  if (operation === 'prepare') {
    return input.action === 'send'
      && body.requestId === input.operationId
      && body.business.assetId === input.assetId
      && body.business.amountAtomic === input.amountAtomic
      && body.business.destinationOwner === input.destinationOwner;
  }
  if (operation === 'execute') return body.intentId === input.intentId && body.requestId === input.operationId;
  if (operation === 'status' || operation === 'reconcile') return body.intentId === input.intentId;
  if (operation === 'history') return body.items.length <= (input.limit ?? 25);
  return false;
}

function isErrorResponse(operation, httpStatus, body) {
  if (operation === 'reconcile' && httpStatus === 409 && body.outcome === 'not-required') return false;
  if (httpStatus < 200 || httpStatus >= 300) return true;
  if (operation === 'prepare') return body.status !== 'prepared';
  if (operation === 'execute') return body.status !== 'confirmed' && body.status !== 'pending';
  if (operation === 'reconcile') return body.outcome === 'unavailable';
  return false;
}

function requestIds(operation, input) {
  return {
    operationId: operation === 'prepare' || operation === 'execute' ? input?.operationId ?? null : null,
    intentId: ['execute', 'status', 'reconcile'].includes(operation) ? input?.intentId ?? null : null,
  };
}

function wrap(operation, input, httpStatus, retryAfterMs, response) {
  return {
    namespace: ACCOUNT_GOVERNED_ENVELOPE_NAMESPACE,
    operation,
    ...requestIds(operation, input),
    httpStatus,
    retryAfterMs: Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0 ? retryAfterMs : null,
    response,
  };
}

/** A local failure (transport, unreadable answer, configuration) on the Account rail. */
export function buildAccountGovernedFailure({ operation, input, code }) {
  const failure = buildGovernedAssetFailure({ operation, input, code });
  return { body: wrap(operation, input, 0, null, failure.body), httpStatus: 0, isError: true };
}

/**
 * Validate one Account answer for `operation` against the request that produced
 * it. Returns { body: envelope, httpStatus, isError }: the envelope keeps the
 * exact answer with the request ids and Retry-After that its presentation
 * needs. Anything that doesn't fit is a local response_invalid failure.
 */
export function normalizeAccountGovernedResult({ operation, input, httpStatus, body, retryAfterMs = null }) {
  const schema = ACCOUNT_RESPONSE_SCHEMAS[operation];
  if (!schema) throw new TypeError('invalid_governed_operation');
  const parsed = schema.safeParse(body);
  if (
    !parsed.success
    || !Number.isInteger(httpStatus)
    || !expectedHttpStatus(operation, parsed.data)(httpStatus)
    || !responseMatchesInput(operation, input, parsed.data)
  ) {
    return buildAccountGovernedFailure({ operation, input, code: 'governed_backend_response_invalid' });
  }
  return {
    body: wrap(operation, input, httpStatus, retryAfterMs, parsed.data),
    httpStatus,
    isError: isErrorResponse(operation, httpStatus, parsed.data),
  };
}

// ── Presentation ───────────────────────────────────────────────────────────
// The model reads this projection (as text and, for errors, as the only
// structured content). It keeps every fact the answer carries: amounts,
// destination, status, signature, refusal reason, retry timing.

const intentRef = z.object({ intentId: UUID }).strict();
const presentedNextAction = z.union([
  z.object({
    tool: z.literal('dexter_execute_asset_action'),
    arguments: z.object({ operationId: BOUNDED_ID, intentId: UUID }).strict(),
    condition: EXPLANATION,
    reason: EXPLANATION,
  }).strict(),
  z.object({ tool: z.literal('dexter_asset_action_status'), arguments: intentRef, reason: EXPLANATION }).strict(),
  z.object({
    tool: z.literal('dexter_reconcile_asset_action'), arguments: intentRef, condition: EXPLANATION, reason: EXPLANATION,
  }).strict(),
  z.object({ tool: z.enum(['dexter_account_portfolio', 'dexter_account']), arguments: z.object({}).strict(), reason: EXPLANATION }).strict(),
  z.object({ action: z.literal('open_approval'), url: z.string().url().max(2_048), reason: EXPLANATION }).strict(),
  z.object({
    action: z.literal('retry_same_request'),
    operationId: BOUNDED_ID.nullable(),
    intentId: UUID.nullable(),
    retryAfterMs: z.number().int().min(0).max(86_400_000).nullable().optional(),
    reason: EXPLANATION,
  }).strict(),
  z.object({
    action: z.enum(['use_returned_recovery', 'report_not_executed', 'follow_prepare_decision',
      'same_operation_only', 'reconcile_same_intent_only', 'read_again', 'manual_same_intent_only', 'none']),
    reason: EXPLANATION,
  }).strict(),
]);

const usdcAmount = z.object({
  amount: z.string().regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?$/),
  symbol: z.literal('USDC'),
  amountAtomic: U64,
  decimals: z.literal(6),
}).strict();

const presentedSend = z.object({
  amount: usdcAmount.nullable(),
  destinationOwner: ADDRESS.nullable(),
}).strict();

const presentedAction = z.object({
  status: z.enum(['prepared', 'signed', 'submitted', 'confirmed', 'refused', 'ambiguous',
    'pending', 'uncertain', 'unavailable', 'unknown', 'needs-approval']),
  summary: z.string().min(1).max(2_048),
  intentId: UUID.nullable().optional(),
  operationId: BOUNDED_ID.nullable().optional(),
  accountOperationId: BOUNDED_ID.optional(),
  transactionSignature: SIGNATURE.optional(),
  code: REASON.optional(),
  reason: REASON.optional(),
  retryable: z.boolean().optional(),
  retryAfterMs: z.number().int().min(0).max(86_400_000).optional(),
  approvalId: z.string().regex(APPROVAL_ID).optional(),
  approvalUrl: z.string().url().max(2_048).optional(),
  send: presentedSend.optional(),
  limit: usdcAmount.optional(),
  approval: preparedObject.shape.approval.optional(),
  effectiveExpiresAt: TIMESTAMP.optional(),
  preview: z.object({
    basis: z.literal('prepared_terms'),
    action: z.literal('send'),
    assetId: z.literal('usdc'),
    amount: usdcAmount,
    destinationOwner: ADDRESS,
    mint: ADDRESS,
    perPayment: usdcAmount.nullable(),
    totalRemaining: usdcAmount.nullable(),
  }).strict().optional(),
  finality: z.enum(['confirmed', 'finalized']).optional(),
  recoveryOutcome: reconcileObject.shape.outcome.optional(),
  recoveryMessage: EXPLANATION.optional(),
  nextActions: z.array(presentedNextAction).min(1).max(2),
}).strict();

const presentedHistory = z.object({
  items: z.array(presentedAction).max(100),
  nextCursor: z.string().min(1).max(GOVERNED_HISTORY_CURSOR_MAX_LENGTH).nullable(),
}).strict();

export const ACCOUNT_GOVERNED_PRESENTATION_SCHEMAS = Object.freeze({
  action: presentedAction,
  history: presentedHistory,
});

// USDC is a six-decimal asset; the Account sends USDC only.
function usdc(amountAtomic) {
  if (typeof amountAtomic !== 'string' || !/^(?:0|[1-9][0-9]{0,19})$/.test(amountAtomic)) return null;
  const digits = amountAtomic.padStart(7, '0');
  const fraction = digits.slice(-6).replace(/0+$/, '');
  return { amount: `${digits.slice(0, -6)}${fraction ? `.${fraction}` : ''}`, symbol: 'USDC', amountAtomic, decimals: 6 };
}

const sendOf = (amountAtomic, destinationOwner) => ({ amount: usdc(amountAtomic), destinationOwner: destinationOwner ?? null });

const statusStep = (intentId, reason) => ({ tool: 'dexter_asset_action_status', arguments: { intentId }, reason });
const portfolioStep = {
  tool: 'dexter_account_portfolio', arguments: {},
  reason: 'Read the Account\'s holdings to finish the requested task.',
};

// The owner's approval link and id, under the same allowlist as x402 approvals;
// an id is shown only in its exact form and only with its own link.
function approvalOf(body) {
  const url = readOpenX402ConsentUrl({ approvalUrl: body.approvalUrl });
  const approvalId = typeof body.approvalId === 'string' && APPROVAL_ID.test(body.approvalId)
    && (url === undefined || url.endsWith(`/approve/${body.approvalId}`)) ? body.approvalId : undefined;
  return { ...(approvalId ? { approvalId } : {}), ...(url ? { approvalUrl: url } : {}) };
}

function heldPresentation(body, operation) {
  const approval = approvalOf(body);
  const prepare = operation === 'prepare';
  return {
    status: 'needs-approval',
    code: body.reason,
    reason: body.reason,
    intentId: body.intentId,
    operationId: body.requestId,
    ...approval,
    send: sendOf(body.business.amountAtomic, body.business.destinationOwner),
    ...(body.limitAtomic !== undefined ? { limit: usdc(body.limitAtomic) } : {}),
    ...(prepare ? { effectiveExpiresAt: body.effectiveExpiresAt } : {}),
    summary: `${body.message} This Send is held for the owner's approval, and nothing was sent.`,
    nextActions: [
      ...(approval.approvalUrl ? [{ action: 'open_approval', url: approval.approvalUrl,
        reason: 'Give the user this link; the owner approves or declines this Send there.' }] : []),
      { action: 'retry_same_request', operationId: body.requestId, intentId: body.intentId,
        reason: prepare
          ? 'Once the owner approves, call dexter_prepare_asset_action again with this same operationId and terms; it returns this same intent, prepared. Until the owner decides, the same ask comes back. Never prepare a new Send for this payment.'
          : 'Once the owner approves, call dexter_execute_asset_action again with this same operationId and intentId. Until the owner decides, the same ask comes back. Never prepare a new Send for this payment.' },
    ],
  };
}

const DECLINED_STEP = { action: 'use_returned_recovery',
  reason: 'The owner declined this Send. Tell the user, and do not send it again.' };

function preparedPresentation(body) {
  const covered = body.approval.status === 'not-required' || body.approval.status === 'approved';
  const executeId = `execute:${body.intentId}`;
  return {
    status: 'prepared',
    summary: body.approval.status === 'approved'
      ? 'The owner approved this Send. It is prepared and ready to execute. Nothing has been sent.'
      : covered
      ? 'The Send is prepared under the Account permission and ready to execute. Nothing has been sent.'
      : 'The Send is prepared and needs the owner\'s approval before it can execute. Nothing has been sent.',
    intentId: body.intentId,
    operationId: body.requestId,
    send: sendOf(body.business.amountAtomic, body.business.destinationOwner),
    approval: body.approval,
    effectiveExpiresAt: body.effectiveExpiresAt,
    preview: {
      basis: 'prepared_terms', action: 'send', assetId: 'usdc',
      amount: usdc(body.preview.amountAtomic),
      destinationOwner: body.preview.destinationOwner,
      mint: body.preview.mint,
      perPayment: body.preview.perPaymentAtomic === null ? null : usdc(body.preview.perPaymentAtomic),
      totalRemaining: body.preview.totalRemainingAtomic === null ? null : usdc(body.preview.totalRemainingAtomic),
    },
    nextActions: covered
      ? [{ tool: 'dexter_execute_asset_action',
        arguments: { operationId: executeId === body.requestId ? `${executeId}:execute` : executeId, intentId: body.intentId },
        condition: 'The current task covers this exact Send, and effectiveExpiresAt is still in the future.',
        reason: 'Continue the existing task without another approval question. Keep this Execute operationId; read Status on the same intent after an uncertain answer.' }]
      : [{ action: 'use_returned_recovery',
        reason: 'The owner approves this agent\'s permission on dexter.cash. Keep the task and this intent; Execute cannot grant the missing approval.' }],
  };
}

function executePresentation(body) {
  if (body.status === 'needs-approval') return heldPresentation(body, 'execute');
  const base = {
    status: body.status,
    intentId: body.intentId,
    operationId: body.requestId,
    accountOperationId: body.operationId,
    ...(body.transactionSignature ? { transactionSignature: body.transactionSignature } : {}),
    ...(body.code ? { code: body.code } : {}),
    send: sendOf(body.business.amountAtomic, body.business.destinationOwner),
  };
  if (body.status === 'confirmed') {
    return { ...base, finality: body.business.finality,
      summary: `Send ${body.business.finality}.`, nextActions: [portfolioStep] };
  }
  if (body.status === 'pending') {
    return { ...base,
      summary: 'The Send is submitted and not final. Do not execute it again.',
      nextActions: [statusStep(body.intentId, 'Read this same intent for its outcome. Reconcile only when that status requires it.')] };
  }
  if (body.status === 'refused') {
    const declined = body.code === 'owner_declined';
    return { ...base, retryable: false, ...(declined ? approvalOf(body) : {}),
      summary: body.explanation ?? 'The Account refused the Send. Nothing was sent.',
      nextActions: [declined ? DECLINED_STEP : { action: 'use_returned_recovery',
        reason: 'Report the refusal reason. A new Send needs a new Prepare within the Account permission.' }] };
  }
  return { ...base,
    summary: body.explanation ?? 'The Send\'s outcome is unknown. Do not execute it again.',
    nextActions: [statusStep(body.intentId, 'Read this same intent before any further action; never execute a new intent for the same payment.')] };
}

function statusPresentation(body) {
  const base = {
    status: body.status,
    intentId: body.intentId,
    operationId: body.requestId,
    accountOperationId: body.operationId,
    ...(body.transactionSignature ? { transactionSignature: body.transactionSignature } : {}),
    ...(body.refusalCode ? { code: body.refusalCode } : {}),
    send: sendOf(body.amountAtomic, body.destinationOwner),
  };
  const recovery = body.intentId === null
    ? { action: 'use_returned_recovery',
      reason: 'This payment has no Send intent; its outcome is final once the Account records it. Keep its operation id for the record.' }
    : null;
  if (body.status === 'confirmed') {
    return { ...base, finality: body.confirmationCommitment,
      summary: `Send ${body.confirmationCommitment}.`, nextActions: [portfolioStep] };
  }
  if (body.status === 'prepared') {
    return { ...base, summary: 'The Send is prepared. Nothing has been sent.',
      nextActions: [{ action: 'follow_prepare_decision',
        reason: 'Execute this intent only if the current task still calls for it and its preparation has not expired.' }] };
  }
  if (body.definitiveNonlandingProof) {
    return { ...base, summary: 'The Send did not land. Nothing was sent.',
      nextActions: [{ action: 'report_not_executed', reason: 'This attempt is proven not to have landed. A replacement is a new Prepare.' }] };
  }
  if (body.reconciliationRequired && body.canReconcile && body.intentId !== null) {
    return { ...base, summary: 'The Send is submitted and not final.',
      nextActions: [{ tool: 'dexter_reconcile_asset_action', arguments: { intentId: body.intentId },
        condition: 'The original task covers finishing this same Send. A status-only request does not.',
        reason: 'Reconcile proves this attempt\'s outcome from the chain; it never sends a new payment.' }] };
  }
  return { ...base,
    summary: body.status === 'submitted' ? 'The Send is submitted and not final.' : 'The Send\'s outcome is unknown.',
    nextActions: [recovery ?? statusStep(body.intentId, 'Read this same intent again later. Do not execute it again.')] };
}

function reconcilePresentation(body) {
  const presentation = statusPresentation(body.statusAfter);
  if (body.outcome === 'pending' || body.outcome === 'unavailable') {
    presentation.nextActions = [statusStep(body.intentId,
      'The chain proves no outcome for this Send. Read this same intent later; never execute a new intent for the same payment.')];
  }
  return { ...presentation, ...(body.code ? { code: body.code } : {}),
    recoveryOutcome: body.outcome, recoveryMessage: body.explanation };
}

const HTTP_REFUSAL_STEPS = Object.freeze({
  idempotency_conflict: 'This operationId already belongs to a request with different terms. Use a new operationId for a different request.',
  intent_expired: 'This preparation expired before it executed. Prepare the Send again if the task still calls for it.',
  transaction_intent_not_found: 'No prepared Send has this intent id for this connection. Keep the original identifiers; do not invent another.',
  agent_connection_inactive: 'This session has no live Account connection. The owner manages the connection on dexter.cash.',
  authenticated_runtime_binding_required: 'This session could not prove its Account connection. Reconnect OpenDexter, then retry the original request.',
});

function errorPresentation(envelope) {
  const { operation, operationId, intentId, httpStatus, retryAfterMs, response } = envelope;
  const timing = retryAfterMs === null ? {} : { retryAfterMs };
  if (response.namespace === LOCAL_FAILURE_NAMESPACE) {
    return { status: response.status, code: response.code, operationId: response.operationId, intentId: response.intentId,
      summary: response.explanation,
      nextActions: response.intentId
        ? [statusStep(response.intentId, 'Read this same request before any further action.')]
        : [{ action: response.retry, reason: 'Keep the original request and its returned recovery limits.' }] };
  }
  if (response.error === 'account_busy') {
    const raise = response.reason === 'raise_pending';
    return { status: 'unavailable', code: 'account_busy', ...(response.reason ? { reason: response.reason } : {}),
      retryable: true, ...timing, operationId, intentId,
      summary: `${raise ? 'The owner is changing this agent\'s budget' : 'Another payment from this Account is in flight'}, so this ${
        { prepare: 'Prepare', execute: 'Send', reconcile: 'Reconcile' }[operation]} waits and nothing was sent. OpenDexter does not retry a payment by itself.`,
      nextActions: [{ action: 'retry_same_request', operationId, intentId, retryAfterMs,
        reason: {
          prepare: 'After retryAfterMs, the same Prepare (same operationId and terms) may be sent again if the task still calls for it.',
          execute: 'After retryAfterMs, the same Execute (same operationId and intentId) may be sent again if the task still calls for it.',
          reconcile: 'After retryAfterMs, Reconcile on the same intent may be sent again if the task still calls for it.',
        }[operation] }] };
  }
  if (response.error === 'account_action_unavailable') {
    return { status: 'refused', code: 'account_action_unavailable', reason: response.reason, retryable: false, operationId,
      summary: `A Dexter Account agent sends USDC; buying and selling assets is refused (${response.reason}). Nothing was prepared or sent.`,
      nextActions: [{ action: 'use_returned_recovery',
        reason: 'Tell the user this Account permission covers USDC Sends only. Do not retry this Buy or Sell.' }] };
  }
  if (response.namespace === 'dexter-governed-agent-http-refusal/v1') {
    const retryable = httpStatus === 503;
    const step = retryable && intentId && operation !== 'status'
      ? statusStep(intentId, 'The Account could not be reached. Read this same intent before any further action.')
      : retryable
        ? { action: 'retry_same_request', operationId, intentId, retryAfterMs,
          reason: 'The Account could not be reached. After retryAfterMs, the same request may be sent again unchanged.' }
        : { action: 'use_returned_recovery', reason: HTTP_REFUSAL_STEPS[response.code] ?? response.explanation };
    // A refused Prepare never creates an intent or moves money.
    return { status: 'refused', code: response.code, retryable, ...timing, operationId, intentId,
      summary: operation === 'prepare' ? `${response.explanation} Nothing was prepared or sent.` : response.explanation,
      nextActions: [step] };
  }
  if (response.namespace === 'dexter-governed-agent-action/v1' && response.status === 'needs-approval') {
    return heldPresentation(response, 'prepare');
  }
  if (response.namespace === 'dexter-governed-agent-action/v1') {
    const declined = response.code === 'owner_declined';
    return { status: 'refused', code: response.code, retryable: response.retryable, operationId: response.requestId,
      ...(response.intentId ? { intentId: response.intentId } : {}), ...(declined ? approvalOf(response) : {}),
      send: sendOf(response.business.amountAtomic, response.business.destinationOwner),
      summary: /Nothing was (?:prepared|sent)/.test(response.explanation)
        ? response.explanation : `${response.explanation} Nothing was prepared or sent.`,
      nextActions: [declined ? DECLINED_STEP : { action: 'use_returned_recovery',
        reason: 'Report the refusal. dexter_account shows this agent\'s permission; the owner changes it on dexter.cash.' }] };
  }
  if (response.namespace === 'dexter-governed-agent-execute/v1') return executePresentation(response);
  if (response.namespace === 'dexter-governed-agent-reconcile/v1') return reconcilePresentation(response);
  return statusPresentation(response);
}

/** The model-facing projection of one Account result envelope. */
export function presentAccountGovernedResult(envelopeValue) {
  const response = envelopeValue.response;
  const success = !response.error && response.namespace !== LOCAL_FAILURE_NAMESPACE
    && response.namespace !== 'dexter-governed-agent-http-refusal/v1';
  if (success && response.namespace === 'dexter-governed-transaction-history/v1') {
    return { items: response.items.map(statusPresentation), nextCursor: response.nextCursor };
  }
  if (success && response.namespace === 'dexter-governed-agent-action/v1' && response.status === 'prepared') {
    return preparedPresentation(response);
  }
  if (success && response.namespace === 'dexter-governed-agent-execute/v1') return executePresentation(response);
  if (success && response.namespace === 'dexter-governed-agent-reconcile/v1') return reconcilePresentation(response);
  if (success && response.namespace === 'dexter-governed-transaction-status/v1') return statusPresentation(response);
  return errorPresentation(envelopeValue);
}

const json = (value) => JSON.parse(JSON.stringify(value));

export function accountPresentationMatchesEnvelope(presentation, envelopeValue) {
  try {
    return canonicalHash(presentation) === canonicalHash(json(presentAccountGovernedResult(envelopeValue)));
  } catch {
    return false;
  }
}

/** A valid Account error envelope for `operation`: local failure, refusal, busy or unavailable. */
export function isAccountGovernedErrorEnvelope(operation, value) {
  if (!envelope.safeParse(value).success || value.operation !== operation) return false;
  if (value.response.namespace === LOCAL_FAILURE_NAMESPACE) {
    return GOVERNED_LOCAL_FAILURE_SCHEMA.safeParse(value.response).success && value.response.operation === operation;
  }
  return ACCOUNT_RESPONSE_SCHEMAS[operation].safeParse(value.response).success
    && isErrorResponse(operation, value.httpStatus, value.response);
}

// Success results keep the exact answer beside its presentation, as the Vault does.
function presentedSuccess(operation) {
  const base = ACCOUNT_GOVERNED_SUCCESS_OBJECTS[operation];
  const presentation = operation === 'history' ? presentedHistory : presentedAction;
  const registration = z.object(base.shape).extend({ presentation }).strict();
  const exact = registration.superRefine((value, context) => {
    const { presentation: shown, ...body } = value;
    if (!ACCOUNT_GOVERNED_SUCCESS_SCHEMAS[operation].safeParse(body).success) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Account result evidence is inconsistent' });
      return;
    }
    const wrapped = { namespace: ACCOUNT_GOVERNED_ENVELOPE_NAMESPACE, operation, operationId: null, intentId: null,
      httpStatus: 200, retryAfterMs: null, response: body };
    if (!accountPresentationMatchesEnvelope(shown, wrapped)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['presentation'],
        message: 'Account presentation must match the detailed result' });
    }
  });
  return { registration, exact };
}

const presentedSchemas = Object.fromEntries(GOVERNED_ASSET_OPERATIONS.map((operation) => [operation, presentedSuccess(operation)]));

export const ACCOUNT_PRESENTED_REGISTRATION_SCHEMAS = Object.freeze(Object.fromEntries(
  GOVERNED_ASSET_OPERATIONS.map((operation) => [operation, presentedSchemas[operation].registration])));
export const ACCOUNT_PRESENTED_SUCCESS_SCHEMAS = Object.freeze(Object.fromEntries(
  GOVERNED_ASSET_OPERATIONS.map((operation) => [operation, presentedSchemas[operation].exact])));
export const ACCOUNT_PRESENTED_ERROR_SCHEMAS = Object.freeze(Object.fromEntries(
  GOVERNED_ASSET_OPERATIONS.map((operation) => [operation, z.object({ presentation: presentedAction }).strict()])));
export const ACCOUNT_PRESENTED_OUTPUT_SCHEMAS = Object.freeze(Object.fromEntries(
  GOVERNED_ASSET_OPERATIONS.map((operation) => [operation,
    z.union([presentedSchemas[operation].exact, ACCOUNT_PRESENTED_ERROR_SCHEMAS[operation]])])));

export const ACCOUNT_GOVERNED_RESULT_META_KEY = 'dexter/accountGovernedResult';

/**
 * The MCP tool result for one Account governed call. Success keeps the exact
 * answer beside its presentation; an error shows only the presentation, with
 * the validated envelope in _meta for the result policy to check.
 */
export function buildAccountGovernedToolResult(result, meta = {}) {
  let body = result?.body;
  if (body?.namespace === LOCAL_FAILURE_NAMESPACE) {
    body = wrap(body.operation, { operationId: body.operationId, intentId: body.intentId }, 0, null, body);
  }
  if (!envelope.safeParse(body).success) throw new TypeError('invalid_account_governed_result');
  const presentation = json(presentAccountGovernedResult(body));
  (Array.isArray(presentation.items) ? presentedHistory : presentedAction).parse(presentation);
  const isError = result.isError === true;
  return {
    content: [{ type: 'text', text: JSON.stringify(presentation, null, 2) }],
    structuredContent: isError ? { presentation } : { ...body.response, presentation },
    isError,
    _meta: { ...meta, ...(isError ? { [ACCOUNT_GOVERNED_RESULT_META_KEY]: body } : {}) },
  };
}
