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
  assert.deepEqual(account, ['dexter_find_assets', 'indexter_discover', 'indexter_search', 'x402_mcp_tools', 'x402_check', 'x402_fetch', 'x402_status', 'x402_access', 'dexter_account', 'dexter_account_portfolio', 'dexter_account_history',
    'dexter_report_work', 'dexter_prepare_asset_action', 'dexter_execute_asset_action', 'dexter_asset_action_status', 'dexter_reconcile_asset_action']);
  // Stock trading has no Account route; Account history is dexter_account_history.
  for (const name of ['dexter_wallet', 'dexter_wallet_portfolio', 'dexter_wallet_history', 'dexter_trade', 'x402_prepare_tab']) {
    assert.equal(account.includes(name), false, name);
  }
  assert.equal(vault.includes('dexter_account'), false);
  assert.equal(vault.includes('dexter_account_portfolio'), false);
  assert.equal(vault.includes('dexter_account_history'), false);
  assert.deepEqual(vault, OPEN_TOOL_NAMES.filter((name) => !name.startsWith('dexter_account')));
});

test('a call outside the session roster is refused before its handler runs', async () => {
  const { installOpenToolContracts, openToolNamesForRail } = await import('../lib/open-tool-contracts.mjs');
  const { registerOpenTool } = await import('../lib/open-tool-auth.mjs');
  const calls = {};
  let ran = 0;
  const server = { registerTool(name, _config, handler) { calls[name] = handler; return {}; } };
  installOpenToolContracts(server, { sessionToolNames: (extra) => openToolNamesForRail(extra?.rail) });
  const ok = { content: [{ type: 'text', text: '{}' }], structuredContent: {} };
  registerOpenTool(server, 'dexter_wallet', { inputSchema: {} }, async () => { ran += 1; return ok; });
  registerOpenTool(server, 'dexter_account', { inputSchema: {} }, async () => { ran += 1; return ok; });
  const walletOnAccount = await calls.dexter_wallet({}, { rail: 'account' });
  assert.equal(walletOnAccount.isError, true);
  assert.equal(walletOnAccount.structuredContent.error, 'tool_not_available_for_this_sign_in');
  const accountOnVault = await calls.dexter_account({}, { rail: 'vault' });
  assert.equal(accountOnVault.structuredContent.error, 'tool_not_available_for_this_sign_in');
  assert.equal(ran, 0);
  await calls.dexter_account({}, { rail: 'account' });
  assert.equal(ran, 1);
});
