// Dexter Account rail: bind an OpenDexter MCP session to an agent connection.
//
// dexter-api (SERVERS) owns the routes; this module only signs and reads them.
// The HMAC envelope is today's oauth-seed one: INTERNAL_DEXTERCARD_HMAC_SECRET
// over `${ts}.${token}.${id}`, with an empty token for the two GET reads.
import { createHmac } from 'node:crypto';
import { fetchInternalApi } from './internal-api-fetch.mjs';
import { buildGovernedBackendRequestAuth } from './governed-asset-client.mjs';
import { ACCOUNT_AGENT_API_PROFILE, ACCOUNT_AGENT_AUTHORITY_PATH } from './governed-asset-backend-profile.mjs';

export const ACCOUNT_SESSION_BIND_PATH = '/api/account/agent-connections/session-bind';
export const accountSessionPath = (sessionId) => `/api/account/agent-connections/session/${encodeURIComponent(sessionId)}`;
export const accountConnectionPath = (connectionId) => `/api/account/agent-connections/${encodeURIComponent(connectionId)}`;
export const ACCOUNT_AUTHORITY_PATH = ACCOUNT_AGENT_AUTHORITY_PATH;

const DEFINITIVE_ERRORS = new Set([
  'connection_revoked', 'connection_expired', 'connection_not_live', 'invalid_fields',
  'invalid_token', 'bad_signature', 'timestamp_out_of_range', 'session_bound_elsewhere',
]);

export function accountHmacHeaders({ secret, token = '', id, now = Date.now }) {
  const ts = String(now());
  return {
    'x-internal-timestamp': ts,
    'x-internal-signature': createHmac('sha256', secret).update(`${ts}.${token}.${id}`).digest('hex'),
  };
}

async function readJson(res) {
  try {
    const value = await res.json();
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Normalize a session-bind or session read. Returns one of:
 * { ok: true, status: 'bound', connectionId, principal, expiresAt }
 * { ok: true, status: 'needs-approval', connectionId, principal, approvalUrl }
 * { ok: false, transient: false, reason }  definitive: re-challenge the client
 * { ok: false, transient: true, reason }   retryable: fail closed for now
 */
export function normalizeAccountBinding(httpStatus, body) {
  if (httpStatus === 200 && body && typeof body.connectionId === 'string' && typeof body.principal === 'string') {
    if (body.status === 'bound') {
      return { ok: true, status: 'bound', connectionId: body.connectionId, principal: body.principal, expiresAt: body.expiresAt ?? null };
    }
    if (body.status === 'needs-approval' && typeof body.approvalUrl === 'string') {
      return { ok: true, status: 'needs-approval', connectionId: body.connectionId, principal: body.principal, approvalUrl: body.approvalUrl };
    }
  }
  const reason = typeof body?.error === 'string' ? body.error : `http_${httpStatus}`;
  if (httpStatus === 404) return { ok: false, transient: false, reason: 'session_not_bound' };
  if (DEFINITIVE_ERRORS.has(reason) || httpStatus === 400 || httpStatus === 401 || httpStatus === 409) {
    return { ok: false, transient: false, reason };
  }
  return { ok: false, transient: true, reason: httpStatus === 200 ? 'malformed_success' : reason };
}

export async function bindAccountSession({ token, sessionId, secret, timeoutMs, fetchImpl = fetchInternalApi, now = Date.now }) {
  if (!secret || !token || !sessionId) return { ok: false, transient: true, reason: 'missing_prerequisite' };
  const res = await fetchImpl(ACCOUNT_SESSION_BIND_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...accountHmacHeaders({ secret, token, id: sessionId, now }) },
    body: JSON.stringify({ access_token: token, mcp_session_id: sessionId }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return normalizeAccountBinding(res.status, await readJson(res));
}

export async function readAccountSession({ sessionId, secret, timeoutMs, fetchImpl = fetchInternalApi, now = Date.now }) {
  if (!secret || !sessionId) return { ok: false, transient: true, reason: 'missing_prerequisite' };
  const res = await fetchImpl(accountSessionPath(sessionId), {
    method: 'GET',
    headers: accountHmacHeaders({ secret, id: sessionId, now }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return normalizeAccountBinding(res.status, await readJson(res));
}

/** { ok: true, status: 'granting'|'active'|'revoking'|'revoked', ... } or a transient/definitive failure. */
export async function readAccountConnection({ connectionId, secret, timeoutMs, fetchImpl = fetchInternalApi, now = Date.now }) {
  if (!secret || !connectionId) return { ok: false, transient: true, reason: 'missing_prerequisite' };
  const res = await fetchImpl(accountConnectionPath(connectionId), {
    method: 'GET',
    headers: accountHmacHeaders({ secret, id: connectionId, now }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await readJson(res);
  if (res.status === 200 && body && ['granting', 'active', 'revoking', 'revoked'].includes(body.status)) {
    return { ok: true, status: body.status, expiresAt: body.expiresAt ?? null, grantedAt: body.grantedAt ?? null, revokedAt: body.revokedAt ?? null };
  }
  return { ok: false, transient: res.status >= 500 || res.status === 0, reason: typeof body?.error === 'string' ? body.error : `http_${res.status}` };
}

/**
 * Map GET /api/account/agent/authority (API FEATURE MOVE) into OpenDexter's
 * runtimeAuthority. Numbers stay atomic strings; nothing is invented. A limit
 * the program does not enforce is reported as such, never as on-chain.
 */
export function projectAccountAuthority(body, { manageUrl = null } = {}) {
  if (!body || body.ok !== true) {
    return { namespace: 'opendexter-runtime-authority/v1', runtimeSource: 'account', status: 'unavailable', active: false, reason: 'authority_unavailable' };
  }
  const reasons = Array.isArray(body.reasons) ? body.reasons.filter((r) => typeof r === 'string') : [];
  if (body.active !== true) {
    return {
      namespace: 'opendexter-runtime-authority/v1', runtimeSource: 'account',
      status: reasons.includes('no-live-connection') ? 'not-connected' : 'inactive',
      active: false, reasons, manageUrl,
    };
  }
  const str = (v) => (typeof v === 'string' ? v : null);
  return {
    namespace: 'opendexter-runtime-authority/v1', runtimeSource: 'account', status: 'active', active: true,
    generation: str(body.generation), expiresAt: str(body.expiresAt),
    perPaymentAtomic: str(body.perPaymentAtomic), periodRemainingAtomic: str(body.periodRemainingAtomic),
    totalRemainingAtomic: str(body.totalRemainingAtomic), operationsRemaining: str(body.operationsRemaining),
    payee: str(body.payee), asset: str(body.asset),
    enforcedBy: body.enforcedBy && typeof body.enforcedBy === 'object' ? { ...body.enforcedBy } : null,
    reasons, manageUrl,
  };
}

/**
 * GET /api/account/agent/authority for this session (API FEATURE MOVE). Signed
 * with the governed-agent runtime binding over GOVERNED_AGENT_ACTIONS_HMAC_SECRET;
 * dexter-api resolves the connection from the session, never from a caller id.
 * Returns the projected runtimeAuthority; a failed read is 'unavailable', never
 * a guessed limit.
 */
export async function fetchAccountAuthority({ sessionId, secret, timeoutMs, fetchImpl = fetchInternalApi, now = Date.now, manageUrl = null }) {
  if (!secret || !sessionId) return projectAccountAuthority(null, { manageUrl });
  let res;
  try {
    res = await fetchImpl(ACCOUNT_AUTHORITY_PATH, {
      method: 'GET',
      headers: buildGovernedBackendRequestAuth({ secret, method: 'GET', originalUrl: ACCOUNT_AUTHORITY_PATH, body: null, mcpSessionId: sessionId, now: now(), profile: ACCOUNT_AGENT_API_PROFILE }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return projectAccountAuthority(null, { manageUrl });
  }
  if (res.status !== 200) return projectAccountAuthority(null, { manageUrl });
  return projectAccountAuthority(await readJson(res), { manageUrl });
}
