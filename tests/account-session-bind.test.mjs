import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  ACCOUNT_SESSION_BIND_PATH, accountHmacHeaders, bindAccountSession, normalizeAccountBinding,
  projectAccountAuthority, readAccountConnection, readAccountSession,
} from '../lib/account-session-bind.mjs';

const SECRET = 's'.repeat(40);
const CONN = `aac_${'c'.repeat(48)}`;
const reply = (status, body) => async () => ({ status, json: async () => body });

test('signs `${ts}.${token}.${id}` and uses an empty token for reads', () => {
  const h = accountHmacHeaders({ secret: SECRET, token: 'tok', id: 'sess', now: () => 1700000000000 });
  assert.equal(h['x-internal-timestamp'], '1700000000000');
  assert.equal(h['x-internal-signature'], createHmac('sha256', SECRET).update('1700000000000.tok.sess').digest('hex'));
  const r = accountHmacHeaders({ secret: SECRET, id: 'sess', now: () => 1 });
  assert.equal(r['x-internal-signature'], createHmac('sha256', SECRET).update('1..sess').digest('hex'));
});

test('session-bind posts access_token and mcp_session_id and normalizes bound', async () => {
  let seen;
  const fetchImpl = async (path, init) => { seen = { path, init }; return { status: 200, json: async () => ({ ok: true, status: 'bound', connectionId: CONN, principal: 'P', expiresAt: 9 }) }; };
  const result = await bindAccountSession({ token: 'tok', sessionId: 'sess', secret: SECRET, timeoutMs: 1000, fetchImpl });
  assert.equal(seen.path, ACCOUNT_SESSION_BIND_PATH);
  assert.equal(seen.init.method, 'POST');
  assert.deepEqual(JSON.parse(seen.init.body), { access_token: 'tok', mcp_session_id: 'sess' });
  assert.deepEqual(result, { ok: true, status: 'bound', connectionId: CONN, principal: 'P', expiresAt: 9 });
});

test('needs-approval, definitive and transient answers stay distinct', () => {
  assert.deepEqual(normalizeAccountBinding(200, { status: 'needs-approval', connectionId: CONN, principal: 'P', approvalUrl: 'https://dexter.cash/x' }),
    { ok: true, status: 'needs-approval', connectionId: CONN, principal: 'P', approvalUrl: 'https://dexter.cash/x' });
  for (const [s, e] of [[400, 'connection_revoked'], [401, 'invalid_token'], [409, 'session_bound_elsewhere'], [401, 'bad_signature']]) {
    assert.deepEqual(normalizeAccountBinding(s, { error: e }), { ok: false, transient: false, reason: e });
  }
  assert.deepEqual(normalizeAccountBinding(503, { error: 'temporarily_unavailable' }), { ok: false, transient: true, reason: 'temporarily_unavailable' });
  assert.deepEqual(normalizeAccountBinding(200, { status: 'bound' }), { ok: false, transient: true, reason: 'malformed_success' });
  assert.deepEqual(normalizeAccountBinding(404, { error: 'session_not_bound' }), { ok: false, transient: false, reason: 'session_not_bound' });
});

test('reads the session and the connection with GET', async () => {
  const s = await readAccountSession({ sessionId: 'sess', secret: SECRET, timeoutMs: 1000, fetchImpl: reply(200, { status: 'bound', connectionId: CONN, principal: 'P', expiresAt: 1 }) });
  assert.equal(s.status, 'bound');
  const c = await readAccountConnection({ connectionId: CONN, secret: SECRET, timeoutMs: 1000, fetchImpl: reply(200, { status: 'active', expiresAt: 5, grantedAt: 1, revokedAt: null }) });
  assert.deepEqual(c, { ok: true, status: 'active', expiresAt: 5, grantedAt: 1, revokedAt: null });
  assert.equal((await readAccountConnection({ connectionId: CONN, secret: SECRET, timeoutMs: 1000, fetchImpl: reply(503, {}) })).transient, true);
});

test('missing prerequisites fail closed without a request', async () => {
  const never = async () => { throw new Error('no request expected'); };
  assert.deepEqual(await bindAccountSession({ token: '', sessionId: 's', secret: SECRET, timeoutMs: 1, fetchImpl: never }), { ok: false, transient: true, reason: 'missing_prerequisite' });
});

test('projects API FEATURE MOVE authority bodies without inventing fields', () => {
  const live = projectAccountAuthority({ ok: true, active: true, reasons: [], generation: '1', expiresAt: '1796077295', perPaymentAtomic: '7000', periodRemainingAtomic: '7000', totalRemainingAtomic: '7000', operationsRemaining: '1', payee: 'FR5p', asset: 'AB3F', enforcedBy: { amount: 'program', payee: 'program', expiry: 'program', perJob: 'none' } });
  assert.equal(live.active, true);
  assert.equal(live.perPaymentAtomic, '7000');
  assert.equal(live.manageUrl, null);
  assert.deepEqual(live.enforcedBy, { amount: 'program', payee: 'program', expiry: 'program', perJob: 'none' });
  assert.deepEqual(projectAccountAuthority({ ok: true, active: false, reasons: ['no-live-connection'] }).status, 'not-connected');
  const spent = projectAccountAuthority({ ok: true, active: false, reasons: ['amount-exhausted'] });
  assert.equal(spent.status, 'inactive');
  assert.deepEqual(spent.reasons, ['amount-exhausted']);
  assert.equal(projectAccountAuthority(null).status, 'unavailable');
});
