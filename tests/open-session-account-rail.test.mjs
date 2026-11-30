import test from 'node:test';
import assert from 'node:assert/strict';
import {
  agentConnectionOf, createOpenSessionMeta, isAccountBound, isAnyIdentityBound,
  markAgentConnectionBound, oauthRailOf, oauthVaultIdentityStatus, pinOAuthVaultIdentity,
} from '../lib/open-session-auth-state.mjs';

const CONN = `aac_${'a'.repeat(48)}`;
const vault = { subject: 'user-1', surface: 'f'.repeat(64), issuer: 'https://dexter.cash', audience: 'https://open.dexter.cash/mcp' };
const account = { rail: 'account', subject: 'Principal111', surface: CONN, actor: 'Actor111', connectionId: CONN, principal: 'Principal111', issuer: 'https://dexter.cash', audience: 'https://open.dexter.cash/mcp' };

test('a Vault identity without a rail still pins as vault', () => {
  const meta = pinOAuthVaultIdentity(createOpenSessionMeta(), vault);
  assert.equal(oauthRailOf(meta), 'vault');
  assert.equal(oauthVaultIdentityStatus(meta, { ...vault, rail: 'vault' }), 'match');
});

test('an Account identity pins with its aac_ surface and actor', () => {
  const meta = pinOAuthVaultIdentity(createOpenSessionMeta(), account);
  assert.equal(oauthRailOf(meta), 'account');
  assert.deepEqual({ ...meta.vaultOAuthIdentity }, { rail: 'account', subject: 'Principal111', surface: CONN, actor: 'Actor111', issuer: 'https://dexter.cash', audience: 'https://open.dexter.cash/mcp' });
  assert.equal(oauthVaultIdentityStatus(meta, account), 'match');
  assert.equal(oauthVaultIdentityStatus(meta, { ...account, actor: 'Other' }), 'mismatch');
});

test('a session never changes rail', () => {
  const meta = pinOAuthVaultIdentity(createOpenSessionMeta(), vault);
  assert.throws(() => pinOAuthVaultIdentity(meta, { ...account, subject: vault.subject }), /oauth_vault_identity_mismatch/);
});

test('each rail enforces its own surface shape and the Account actor', () => {
  assert.throws(() => pinOAuthVaultIdentity(null, { ...account, surface: 'f'.repeat(64) }), /invalid_oauth_vault_identity/);
  assert.throws(() => pinOAuthVaultIdentity(null, { ...vault, surface: CONN }), /invalid_oauth_vault_identity/);
  assert.throws(() => pinOAuthVaultIdentity(null, { ...account, actor: '' }), /invalid_oauth_vault_identity/);
  assert.throws(() => pinOAuthVaultIdentity(null, { ...vault, rail: 'other' }), /invalid_oauth_vault_identity/);
});

test('agent connection binding is separate from the legacy account JWT flag', () => {
  const meta = markAgentConnectionBound(createOpenSessionMeta(), { connectionId: CONN, status: 'needs-approval' });
  assert.deepEqual({ ...agentConnectionOf(meta) }, { connectionId: CONN, status: 'needs-approval' });
  assert.equal(isAccountBound(meta), false);
  assert.equal(isAnyIdentityBound(meta), true);
  assert.throws(() => markAgentConnectionBound(meta, { connectionId: 'aac_short', status: 'bound' }), /invalid_agent_connection/);
  assert.throws(() => markAgentConnectionBound(meta, { connectionId: CONN, status: 'revoked' }), /invalid_agent_connection_status/);
});

test('each session lists the tools of its sign-in', async () => {
  const { openToolNamesForRail, OPEN_TOOL_NAMES } = await import('../lib/open-tool-contracts.mjs');
  const account = openToolNamesForRail('account');
  const vault = openToolNamesForRail('vault');
  assert.deepEqual(account, ['dexter_find_assets', 'indexter_discover', 'indexter_search', 'x402_mcp_tools', 'x402_check', 'x402_fetch', 'x402_status', 'x402_access', 'dexter_account']);
  assert.equal(vault.includes('dexter_account'), false);
  assert.deepEqual(vault, OPEN_TOOL_NAMES.filter((name) => name !== 'dexter_account'));
});
