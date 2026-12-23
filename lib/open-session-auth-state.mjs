export const VAULT_AUTH_MODE_OAUTH = 'oauth';
export const VAULT_AUTH_MODE_LINK_TOKEN = 'link_token';
export const VAULT_AUTH_MODE_LEGACY_BINDING = 'legacy_binding';

const VAULT_AUTH_MODES = new Set([
  VAULT_AUTH_MODE_OAUTH,
  VAULT_AUTH_MODE_LINK_TOKEN,
  VAULT_AUTH_MODE_LEGACY_BINDING,
]);
const SURFACE_HASH_RE = /^[0-9a-f]{64}$/;
const ACCOUNT_CONNECTION_RE = /^aac_[0-9a-f]{48}$/;
export const OAUTH_RAIL_VAULT = 'vault';
export const OAUTH_RAIL_ACCOUNT = 'account';

// A pinned identity names its rail. Vault surfaces are 64-hex hashes; Account
// surfaces are aac_ agent-connection ids and carry the executor actor. An
// identity without a rail is a Vault identity (every token before the Account
// rail). The rail is part of sameness: a session never changes rail.
function normalizeOAuthVaultIdentity(identity) {
  const rail = identity?.rail ?? OAUTH_RAIL_VAULT;
  const account = rail === OAUTH_RAIL_ACCOUNT;
  if (
    !identity
    || typeof identity !== 'object'
    || (rail !== OAUTH_RAIL_VAULT && !account)
    || typeof identity.subject !== 'string'
    || identity.subject.length === 0
    || identity.subject.length > 512
    || typeof identity.surface !== 'string'
    || !(account ? ACCOUNT_CONNECTION_RE : SURFACE_HASH_RE).test(identity.surface)
    || (account && (typeof identity.actor !== 'string' || identity.actor.length === 0 || identity.actor.length > 512))
    || typeof identity.issuer !== 'string'
    || identity.issuer.length === 0
    || identity.issuer.length > 512
    || typeof identity.audience !== 'string'
    || identity.audience.length === 0
    || identity.audience.length > 512
  ) {
    throw new TypeError('invalid_oauth_vault_identity');
  }
  return Object.freeze({
    rail,
    subject: identity.subject,
    surface: identity.surface,
    ...(account ? { actor: identity.actor } : {}),
    issuer: identity.issuer,
    audience: identity.audience,
  });
}

function sameOAuthVaultIdentity(left, right) {
  return left?.rail === right.rail
    && left?.subject === right.subject
    && left?.surface === right.surface
    && left?.actor === right.actor
    && left?.issuer === right.issuer
    && left?.audience === right.audience;
}

export function createOpenSessionMeta(lastActivity = Date.now()) {
  return {
    lastActivity,
    mcpResource: null,
    accountBound: false,
    agentConnection: null,
    vaultBound: false,
    vaultAuthMode: null,
    vaultOAuthIdentity: null,
  };
}

export function touchOpenSessionMeta(meta, lastActivity = Date.now()) {
  const next = meta || createOpenSessionMeta(lastActivity);
  next.lastActivity = lastActivity;
  return next;
}

export function markAccountBound(meta) {
  const next = meta || createOpenSessionMeta();
  next.accountBound = true;
  return next;
}

export function openSessionResourceStatus(meta, resource) {
  if (typeof resource !== 'string' || resource.length === 0) {
    throw new TypeError('invalid_open_session_resource');
  }
  if (!meta?.mcpResource) return 'unpinned';
  return meta.mcpResource === resource ? 'match' : 'mismatch';
}

export function pinOpenSessionResource(meta, resource) {
  const next = meta || createOpenSessionMeta();
  const status = openSessionResourceStatus(next, resource);
  if (status === 'mismatch') {
    throw new Error('open_session_resource_mismatch');
  }
  next.mcpResource = resource;
  return next;
}

export function openSessionResourceOf(meta) {
  return typeof meta?.mcpResource === 'string' && meta.mcpResource.length > 0
    ? meta.mcpResource
    : null;
}

export function markVaultAuthMode(meta, authMode) {
  if (!VAULT_AUTH_MODES.has(authMode)) {
    throw new Error(`Unsupported vault auth mode: ${String(authMode)}`);
  }
  const next = meta || createOpenSessionMeta();
  next.vaultAuthMode = authMode;
  return next;
}

export function markVaultBound(meta, authMode = null) {
  const next = authMode
    ? markVaultAuthMode(meta, authMode)
    : (meta || createOpenSessionMeta());
  next.vaultBound = true;
  // Old personal connector and phone bindings can be discovered by a state
  // lookup before this process sees the raw link token. Preserve those
  // sessions as legacy-compatible, but never overwrite a known OAuth mode.
  if (!next.vaultAuthMode) next.vaultAuthMode = VAULT_AUTH_MODE_LEGACY_BINDING;
  return next;
}

export function clearVaultBound(meta) {
  const next = meta || createOpenSessionMeta();
  next.vaultBound = false;
  // Keep the mode. An OAuth binding can disappear after surface revocation or
  // a transient seed failure; the same MCP session must still require a fresh
  // valid Bearer instead of silently downgrading to legacy session auth.
  return next;
}

/**
 * Dexter Account rail: the session is bound to an agent connection through
 * SERVERS' session-bind. Separate from `accountBound`, which is the legacy
 * Dexter login JWT used only for card metadata.
 */
export function markAgentConnectionBound(meta, { connectionId, status }) {
  if (typeof connectionId !== 'string' || !ACCOUNT_CONNECTION_RE.test(connectionId)) {
    throw new TypeError('invalid_agent_connection');
  }
  if (status !== 'bound' && status !== 'needs-approval') throw new TypeError('invalid_agent_connection_status');
  const next = meta || createOpenSessionMeta();
  next.agentConnection = Object.freeze({ connectionId, status });
  return next;
}

export function clearAgentConnection(meta) {
  if (meta) meta.agentConnection = null;
  return meta;
}

export function agentConnectionOf(meta) {
  return meta?.agentConnection || null;
}

export function oauthRailOf(meta) {
  return meta?.vaultOAuthIdentity?.rail || null;
}

export function isAccountBound(meta) {
  return meta?.accountBound === true;
}

export function isVaultBound(meta) {
  return meta?.vaultBound === true;
}

export function vaultAuthModeOf(meta) {
  return VAULT_AUTH_MODES.has(meta?.vaultAuthMode) ? meta.vaultAuthMode : null;
}

export function isOAuthVaultSession(meta) {
  return vaultAuthModeOf(meta) === VAULT_AUTH_MODE_OAUTH;
}

export function oauthVaultIdentityStatus(meta, identity) {
  const normalized = normalizeOAuthVaultIdentity(identity);
  if (!meta?.vaultOAuthIdentity) return 'unpinned';
  return sameOAuthVaultIdentity(meta.vaultOAuthIdentity, normalized)
    ? 'match'
    : 'mismatch';
}

export function pinOAuthVaultIdentity(meta, identity) {
  const next = meta || createOpenSessionMeta();
  const normalized = normalizeOAuthVaultIdentity(identity);
  if (
    next.vaultOAuthIdentity
    && !sameOAuthVaultIdentity(next.vaultOAuthIdentity, normalized)
  ) {
    throw new Error('oauth_vault_identity_mismatch');
  }
  next.vaultOAuthIdentity = normalized;
  next.vaultAuthMode = VAULT_AUTH_MODE_OAUTH;
  return next;
}

export function oauthVaultIdentityOf(meta) {
  return meta?.vaultOAuthIdentity || null;
}

export function isLegacyVaultSession(meta) {
  const mode = vaultAuthModeOf(meta);
  return mode === VAULT_AUTH_MODE_LINK_TOKEN || mode === VAULT_AUTH_MODE_LEGACY_BINDING;
}

export function isAnyIdentityBound(meta) {
  return isAccountBound(meta) || isVaultBound(meta) || agentConnectionOf(meta) !== null;
}
