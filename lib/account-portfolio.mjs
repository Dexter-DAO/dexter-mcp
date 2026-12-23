// Dexter Account rail: the Account's holdings for this agent connection
// (API FEATURE MOVE, GET /api/account/agent/portfolio). The same
// PortfolioSnapshotV1 the Vault's portfolio read returns, from the Account's
// wallet at finalized commitment, plus the principal's custody records.
import { z } from 'zod';
import { fetchInternalApi } from './internal-api-fetch.mjs';
import { buildGovernedBackendRequestAuth } from './governed-asset-client.mjs';
import { ACCOUNT_AGENT_API_PROFILE, ACCOUNT_AGENT_PORTFOLIO_PATH } from './governed-asset-backend-profile.mjs';
import {
  MAX_PORTFOLIO_BYTES,
  modelSafePortfolioSnapshot,
  validateAndBoundPortfolioSnapshotV1,
} from './session-portfolio.mjs';

export const ACCOUNT_PORTFOLIO_TOOL_NAME = 'dexter_account_portfolio';

const ADDRESS = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
const ATOMIC = z.string().regex(/^(?:0|[1-9][0-9]{0,19})$/);
const custody = z.object({
  address: ADDRESS,
  mint: ADDRESS,
  tokenAccount: ADDRESS,
  wallet: ADDRESS,
  profile: z.number().int().min(0).max(255),
  accountedCashAtomic: ATOMIC,
  unusedAtomic: ATOMIC,
  payableAtomic: ATOMIC,
}).strict();
const accountHoldings = z.object({
  principal: ADDRESS,
  walletAddress: ADDRESS,
  custodies: z.array(custody).max(64),
}).strict();

// dexter-api's answers when there is nothing to read; each is final for this read.
const READ_ERRORS = Object.freeze({
  agent_runtime_auth_invalid: 'This session could not prove its Account connection. Reconnect OpenDexter, then read again.',
  live_binding_not_found: 'This session has no live Dexter Account connection, so there are no holdings to read.',
  account_wallet_not_found: 'The Dexter Account that approved this agent has no wallet.',
  portfolio_query_invalid: 'The holdings read was malformed.',
  portfolio_unavailable: 'The Account\'s holdings could not be read just now. Nothing is assumed; read again.',
  portfolio_response_invalid: 'The Account\'s holdings answer did not match the portfolio contract, so OpenDexter withheld it.',
  portfolio_transport_failed: 'The Account\'s holdings could not be read just now. Nothing is assumed; read again.',
  not_signed_in_with_account: 'This session is not signed in with a Dexter Account.',
});
const RETRYABLE = new Set(['portfolio_unavailable', 'portfolio_transport_failed', 'portfolio_response_invalid']);

export function accountPortfolioError(error) {
  const code = Object.hasOwn(READ_ERRORS, error) ? error : 'portfolio_response_invalid';
  return { ok: false, mode: 'account_portfolio', error: code, retryable: RETRYABLE.has(code), message: READ_ERRORS[code] };
}

/**
 * Project one dexter-api answer into the tool's result. The snapshot passes the
 * same validator as the Vault portfolio and the same model-safe projection; its
 * wallet must be the Account's. Nothing missing is filled in.
 */
export function projectAccountPortfolio(httpStatus, body) {
  if (httpStatus !== 200) {
    return accountPortfolioError(body && body.ok === false && typeof body.error === 'string' ? body.error : 'portfolio_unavailable');
  }
  if (!body || body.ok !== true || Object.keys(body).length !== 3) return accountPortfolioError('portfolio_response_invalid');
  const snapshot = validateAndBoundPortfolioSnapshotV1(body.portfolio);
  const account = accountHoldings.safeParse(body.account);
  if (!snapshot || !account.success || snapshot.walletAddress !== account.data.walletAddress
    || account.data.custodies.some((entry) => entry.wallet !== account.data.walletAddress)) {
    return accountPortfolioError('portfolio_response_invalid');
  }
  const holdings = snapshot.holdings.length;
  return {
    ok: true,
    mode: 'account_portfolio',
    message: `The Dexter Account wallet holds ${holdings} ${holdings === 1 ? 'asset' : 'assets'} at finalized commitment. Holdings are not spending permission; dexter_account shows what this agent may spend.`,
    portfolio: accountPresentPortfolio(modelSafePortfolioSnapshot(snapshot)),
    account: account.data,
  };
}

// Each holding lists the actions it has. Actions it lacks are left out rather
// than reported with a reason code: the Account sends USDC, and the
// instructions say so.
function accountPresentPortfolio(portfolio) {
  return {
    ...portfolio,
    holdings: portfolio.holdings.map((holding) => ({
      ...holding,
      capabilities: holding.capabilities.filter((capability) => capability.available === true),
    })),
  };
}

async function readBoundedJson(response) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > MAX_PORTFOLIO_BYTES) throw new Error('oversize');
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_PORTFOLIO_BYTES) throw new Error('oversize');
  return JSON.parse(text);
}

/** GET /api/account/agent/portfolio for this session, signed with the governed runtime binding. */
export async function fetchAccountPortfolio({ sessionId, secret, timeoutMs = 8_000, fetchImpl = fetchInternalApi, now = Date.now }) {
  if (!sessionId) return accountPortfolioError('not_signed_in_with_account');
  let response;
  try {
    response = await fetchImpl(ACCOUNT_AGENT_PORTFOLIO_PATH, {
      method: 'GET',
      headers: buildGovernedBackendRequestAuth({
        secret, method: 'GET', originalUrl: ACCOUNT_AGENT_PORTFOLIO_PATH, body: null,
        mcpSessionId: sessionId, now: now(), profile: ACCOUNT_AGENT_API_PROFILE,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return accountPortfolioError('portfolio_transport_failed');
  }
  let body;
  try {
    body = await readBoundedJson(response);
  } catch {
    return accountPortfolioError(response.status === 200 ? 'portfolio_response_invalid' : 'portfolio_unavailable');
  }
  return projectAccountPortfolio(response.status, body);
}
