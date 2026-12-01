import { jwtVerify } from 'jose';

export const VAULT_OAUTH_ISSUER = 'https://dexter.cash';
export const VAULT_OAUTH_SCOPE = 'vault';
/** The Dexter Account rail: sub = principal, dexter_surface = agent connection id. */
export const ACCOUNT_OAUTH_SCOPE = 'account.payments';
const ACCOUNT_CONNECTION_ID_RE = /^aac_[0-9a-f]{48}$/;

const SURFACE_HASH_RE = /^[0-9a-f]{64}$/;

export function oauthScopesFromPayload(payload) {
  if (typeof payload?.scope !== 'string') return [];
  return payload.scope.split(/\s+/).map((scope) => scope.trim()).filter(Boolean);
}

export function hasRequiredVaultScope(payload) {
  return oauthScopesFromPayload(payload).includes(VAULT_OAUTH_SCOPE);
}

/**
 * Which rail a token is on. Both rails exist while the Account replaces the
 * Vault; a token carrying both scopes is ambiguous and is refused.
 */
export function oauthRailFromPayload(payload) {
  const scopes = oauthScopesFromPayload(payload);
  const vault = scopes.includes(VAULT_OAUTH_SCOPE);
  const account = scopes.includes(ACCOUNT_OAUTH_SCOPE);
  if (vault === account) return null;
  return account ? 'account' : 'vault';
}

function invalid(reason, detail = null) {
  return {
    ok: false,
    reason,
    ...(detail ? { detail } : {}),
  };
}

function isVerificationInfrastructureFailure(error) {
  return error?.code === 'ERR_JWKS_TIMEOUT'
    || error?.code === 'ERR_JOSE_GENERIC'
    || error?.name === 'TimeoutError'
    || error?.name === 'AbortError'
    || error instanceof TypeError;
}

/**
 * Verify a Dexter vault access token at the MCP resource boundary.
 *
 * This intentionally performs the complete resource-server check on every
 * protected invocation. Session binding is routing state, not a substitute for
 * OAuth authorization. The signed token must prove issuer, audience, lifetime,
 * scope=vault, and a revocable OAuth surface.
 */
export async function verifyOpenVaultBearer(
  token,
  {
    verificationKey,
    audience,
    issuer = VAULT_OAUTH_ISSUER,
    verify = jwtVerify,
  } = {},
) {
  if (typeof token !== 'string' || !token.trim()) {
    return invalid('missing_token');
  }
  if (!verificationKey || !audience) {
    throw new Error('verifyOpenVaultBearer requires verificationKey and audience');
  }

  let payload;
  try {
    ({ payload } = await verify(token.trim(), verificationKey, {
      issuer,
      audience,
      algorithms: ['ES256'],
    }));
  } catch (error) {
    if (error?.code === 'ERR_JWT_EXPIRED') return invalid('token_expired');
    if (error?.code === 'ERR_JWT_CLAIM_VALIDATION_FAILED' && error?.claim === 'nbf') {
      return invalid('token_not_active');
    }
    if (isVerificationInfrastructureFailure(error)) {
      return invalid('verification_unavailable');
    }
    return invalid('invalid_token');
  }

  // `jose` accepts an audience array when any entry matches. OpenDexter binds
  // each access token to one exact MCP resource, so multi-audience tokens must
  // fail even when this resource appears in the array.
  if (payload?.aud !== audience) {
    return invalid('invalid_token', 'audience_must_be_one_exact_resource');
  }

  const rail = oauthRailFromPayload(payload);
  if (!rail) {
    return invalid('insufficient_scope');
  }
  if (typeof payload?.exp !== 'number' || !Number.isFinite(payload.exp)) {
    return invalid('invalid_token', 'missing_or_invalid_expiration');
  }
  if (typeof payload?.sub !== 'string' || !payload.sub) {
    return invalid('invalid_token', 'missing_subject');
  }
  const surfaceRe = rail === 'account' ? ACCOUNT_CONNECTION_ID_RE : SURFACE_HASH_RE;
  if (typeof payload?.dexter_surface !== 'string' || !surfaceRe.test(payload.dexter_surface)) {
    return invalid('invalid_token', 'missing_or_invalid_surface');
  }
  if (rail === 'account' && (typeof payload?.dexter_actor !== 'string' || !payload.dexter_actor)) {
    return invalid('invalid_token', 'missing_actor');
  }

  return {
    ok: true,
    payload,
    identity: Object.freeze({
      rail,
      subject: payload.sub,
      surface: payload.dexter_surface,
      ...(rail === 'account'
        ? { connectionId: payload.dexter_surface, principal: payload.sub, actor: payload.dexter_actor }
        : {}),
      issuer,
      audience,
    }),
  };
}

export function oauthChallengeForVerification(result) {
  // RFC 6750 section 3.1: a request with no authentication information gets
  // a bare Bearer challenge. `invalid_token` is reserved for a supplied token
  // that is expired, revoked, malformed, or otherwise unacceptable.
  if (result?.reason === 'missing_token') return {};
  if (result?.reason === 'insufficient_scope') {
    return {
      error: 'insufficient_scope',
      errorDescription: 'Authorize OpenDexter with the vault scope to continue',
    };
  }
  if (result?.reason === 'token_expired' || result?.reason === 'token_not_active') {
    return {
      error: 'invalid_token',
      errorDescription: 'The OpenDexter access token expired; refresh it and retry',
    };
  }
  return {
    error: 'invalid_token',
    errorDescription: 'Connect OpenDexter with a valid vault authorization to continue',
  };
}
