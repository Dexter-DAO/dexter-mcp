// The token `opendexter connect` collects from the Account's typed-code door (dexter-api POST
// /api/connector/oauth/token, grant_type device_code) is the browser door's token family
// (dexter-api src/accountAgent/token.ts mintAccountAgentToken): it must bind an Account session exactly as a
// ChatGPT or Claude token does. Nothing here is specific to the door; this pins that it stays so.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { SignJWT, generateKeyPair } from 'jose';

import { VAULT_OAUTH_ISSUER, verifyOpenVaultBearer } from '../lib/open-vault-oauth.mjs';
import { createOpenSessionMeta, oauthVaultIdentityStatus, pinOAuthVaultIdentity } from '../lib/open-session-auth-state.mjs';
import { ACCOUNT_SESSION_BIND_PATH, bindAccountSession } from '../lib/account-session-bind.mjs';

const AUDIENCE = 'https://open.dexter.cash/mcp';
const PRINCIPAL = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const CONNECTION = `aac_${'d'.repeat(48)}`;
const ACTOR = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const SECRET = 'h'.repeat(40);
const { privateKey, publicKey } = await generateKeyPair('ES256');

/** The claims mintAccountAgentToken writes for a code-door connection: no dexter_signer, kid dx-2026-07-a. */
async function codeDoorToken() {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ scope: 'account.payments', dexter_surface: CONNECTION, dexter_actor: ACTOR })
    .setProtectedHeader({ alg: 'ES256', kid: 'dx-2026-07-a', typ: 'JWT' })
    .setIssuer(VAULT_OAUTH_ISSUER).setSubject(PRINCIPAL).setAudience(AUDIENCE)
    .setIssuedAt(now).setExpirationTime(now + 3600)
    .sign(privateKey);
}

test('a code-door token is an Account-rail identity, pinned on the session like the browser door\'s', async () => {
  const token = await codeDoorToken();
  const result = await verifyOpenVaultBearer(token, { verificationKey: publicKey, audience: AUDIENCE });
  assert.equal(result.ok, true);
  assert.deepEqual(result.identity, {
    rail: 'account', subject: PRINCIPAL, surface: CONNECTION, connectionId: CONNECTION, principal: PRINCIPAL, actor: ACTOR,
    issuer: VAULT_OAUTH_ISSUER, audience: AUDIENCE,
  });
  const meta = pinOAuthVaultIdentity(createOpenSessionMeta(), result.identity);
  assert.equal(oauthVaultIdentityStatus(meta, result.identity), 'match');
});

test('its session goes to session-bind with the token and session, signed as dexter-api checks it', async () => {
  const token = await codeDoorToken();
  let seen;
  const fetchImpl = async (path, init) => {
    seen = { path, init };
    // dexter-api's check (src/routes/accountAgentConnections.ts checkHmac): HMAC over `${ts}.${token}.${session}`.
    const ts = init.headers['x-internal-timestamp'];
    const expected = createHmac('sha256', SECRET).update(`${ts}.${token}.mcp-session-7`).digest('hex');
    assert.equal(init.headers['x-internal-signature'], expected);
    return { status: 200, json: async () => ({ ok: true, status: 'bound', connectionId: CONNECTION, principal: PRINCIPAL,
      expiresAt: '9999-12-31T23:59:59.000Z' }) };
  };
  const bound = await bindAccountSession({ token, sessionId: 'mcp-session-7', secret: SECRET, timeoutMs: 1000, fetchImpl });
  assert.equal(seen.path, ACCOUNT_SESSION_BIND_PATH);
  assert.deepEqual(JSON.parse(seen.init.body), { access_token: token, mcp_session_id: 'mcp-session-7' });
  assert.deepEqual(bound, { ok: true, status: 'bound', connectionId: CONNECTION, principal: PRINCIPAL, expiresAt: '9999-12-31T23:59:59.000Z' });
});
