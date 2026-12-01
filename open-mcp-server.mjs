import { urlString } from './lib/zod-contract-primitives.mjs';
// Sentry instrumentation (must be before all other imports)
import './instrument.open-mcp.mjs';
import { TAB_CONSENT_INPUT, createTabConsentHandler } from './lib/open-tab-consent.mjs';
import { GOVERNED_TRADE_TOOL_NAME, GOVERNED_TRADE_INPUT_SCHEMA } from './lib/governed-trade-contract.mjs';
import { ASSET_SEARCH_TOOL, ASSET_SEARCH_INPUT_SCHEMA } from './lib/asset-search-contract.mjs';
import { assetSearchTool } from './lib/asset-search-client.mjs';
import { PORTFOLIO_READ_INPUT_SHAPE, PORTFOLIO_READ_INPUT_SCHEMA, portfolioReady } from './lib/portfolio-read-contract.mjs';
import { fetchSessionPortfolioSelection } from './lib/session-portfolio-selection.mjs';
import { AGENT_WORK_REPORT_TOOL_NAME, AGENT_WORK_REPORT_INPUT_SCHEMA } from './lib/agent-work-report-contract.mjs';
import { callAgentWorkReportBackend, buildAgentWorkReportLocalError } from './lib/agent-work-report-client.mjs';
import { buildAgentWorkReportModelResult } from './lib/agent-work-report-result.mjs';
import { nativeMcpServerUrlSchema, NATIVE_MCP_DISCOVERY_DESCRIPTION, OPEN_X402_CHECK_DESCRIPTION, openX402CheckSchema } from './lib/native-mcp-contract.mjs';
import { discoverHostedMcpTools } from './lib/hosted-native-mcp.mjs';

/**
 * OpenDexter MCP Server — x402 Gateway
 *
 * Hosted x402 gateway (see ALL_TOOLS for the full roster). The advertised
 * canonical MCP resource requires Dexter vault OAuth before initialization
 * (RFC 9728 PRM at /.well-known/oauth-protected-resource[/mcp]). Already-issued
 * durable-link connectors retain their explicitly labeled legacy credential.
 *
 * Deployed independently from the private MCP server (http-server-oauth.mjs).
 * The processes share no in-memory state or sessions.
 *
 * Usage:
 *   OPEN_MCP_PORT=3931 node open-mcp-server.mjs
 */

import http from 'node:http';
import { randomUUID, randomBytes, createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { createRemoteJWKSet } from 'jose';
import dotenv from 'dotenv';
if (process.env.NODE_ENV !== 'production') {
  dotenv.config();
  dotenv.config({ path: '.env.local' });
}
import { extractMcpSessionId } from './lib/mcp-session-id.mjs';
import { readOAuthSeedTimeoutMs } from './lib/open-oauth-seed-budget.mjs';
import { bindAccountSession, fetchAccountAuthority, projectAccountAuthority, readAccountSession } from './lib/account-session-bind.mjs';
import { createOpenRequestCorrelation } from './lib/open-request-correlation.mjs';
import {
  DEXTER_WALLET_WIDGET_URIS,
  INDEXTER_WIDGET_URIS,
  X402_WIDGET_URIS,
  DIAGNOSTIC_WIDGET_URIS,
  PASSKEY_WIDGET_URIS,
  PORTFOLIO_WIDGET_URIS,
  GOVERNED_ASSET_WIDGET_URIS,
} from './apps-sdk/widget-uris.mjs';
// Card TOOLS are gone (runbook Jul 23); createRemoteCardOperations remains the
// HMAC client for the wallet widget's read-only card summary + frame-only rail.
import { createRemoteCardOperations } from '@dexterai/x402-mcp-tools';
import { fetchVaultStateBySession, fetchVaultStateByUserHandle } from './lib/pairing-mint.mjs';
import { applyRailTabOffer } from './lib/rail-tab-offer.mjs';
import {
  PURCHASE_CONTRACT_VERSION,
  PURCHASE_MODES,
  attachPurchaseReceipt,
  buildPurchaseIntegrationRequired,
  validatePurchaseExecution,
} from './lib/open-purchase-contract.mjs';
import { buildHostedCheckModelResult, buildHostedCheckStatusModelResult, buildHostedCheckToolResult } from './lib/open-check-result.mjs';
import { buildVaultReadError } from './lib/wallet-read-recovery.mjs';
import { purchaseResultText, portfolioResultText } from './lib/customer-result-presentation.mjs';
import { buildX402AccessModelResult } from './lib/open-x402-access-result.mjs';
import {
  buildX402CheckBindingUnavailable,
  classifyMcpBindingLookupResponse,
} from './lib/open-x402-binding-state.mjs';
import {
  OPEN_X402_INTENT_API_PATHS,
  OPEN_X402_INTENT_ID_RE,
  OPEN_INDEXTER_RESOURCE_ID_RE,
  callOpenX402IntentApi,
  isOpenX402AuthorityRequired,
  projectOpenX402AuthorizationRequired,
  sanitizeOpenX402IntentResult,
} from './lib/open-x402-intent-api.mjs';
import {
  fetchSessionPortfolio,
  modelSafePortfolioSnapshot,
  numericPortfolioSummary,
} from './lib/session-portfolio.mjs';
import {
  callGovernedAssetBackend,
  callGovernedTradeBackend,
} from './lib/governed-asset-client.mjs';
import {
  readGovernedAgentActionsHmacSecret,
  requireGovernedAgentActionsHmacSecret,
} from './lib/governed-asset-service-config.mjs';
import {
  readExpectedOpenReleaseRoster,
  readOpenReleaseIdentity,
} from './lib/open-release-identity.mjs';
import {
  requireSealedOpenReleaseRuntime,
} from './lib/open-release-runtime-preflight.mjs';
import {
  GOVERNED_ASSET_INPUT_SCHEMAS,
  GOVERNED_ASSET_TOOL_NAMES,
} from './lib/governed-asset-contract.mjs';
import {
  buildGovernedAssetToolResult,
  buildGovernedAssetFailure,
} from './lib/governed-asset-result.mjs';
import {
  ACCOUNT_HISTORY_INPUT_SCHEMA,
  ACCOUNT_HISTORY_TOOL_NAME,
  buildAccountGovernedFailure,
  buildAccountGovernedToolResult,
  normalizeAccountGovernedResult,
} from './lib/account-governed-result.mjs';
import { ACCOUNT_AGENT_API_PROFILE } from './lib/governed-asset-backend-profile.mjs';
import { ACCOUNT_PORTFOLIO_TOOL_NAME, fetchAccountPortfolio } from './lib/account-portfolio.mjs';
import { fetchSessionActivity } from './lib/session-activity.mjs';
import { projectWalletResultForModel } from './lib/wallet-result-visibility.mjs';
import {
  buildAnonVaultToolResult,
  normalizeAnonVaultFetchResponse,
} from './lib/anon-vault-response.mjs';
import { createLegacyIntentBridge } from './lib/open-legacy-intent-bridge.mjs';
import {
  DEFAULT_MULTIPART_MAX_BYTES,
  loadSafeUploadFiles,
} from './lib/safe-upload-files.mjs';
import {
  createLogRef,
  safeErrorLabel,
  safeUrlOrigin,
} from './lib/safe-log-fields.mjs';
import {
  isOpenMcpConnectionTraceEnabled,
  summarizeFreshMcpRequest,
} from './lib/open-request-trace.mjs';
import { isWebauthnProbeTelemetryEnabled } from './lib/webauthn-probe-telemetry.mjs';
import {
  OPEN_MCP_VAULT_AUDIENCE,
  assertOpenToolAuthPolicyCoverage,
  buildVaultAuthenticationRequired,
  buildVaultWwwAuthenticate,
  installCanonicalSecuritySchemeProjection,
  isOpenMcpProtectedResourceMetadataPath,
  isVaultAuthenticationRequired,
  openMcpProtectedResourceMetadataForPath,
  registerOpenTool,
  vaultAuthenticationReason,
  vaultAuthenticationResult,
} from './lib/open-tool-auth.mjs';
import {
  OPEN_TOOL_CONTRACTS,
  OPEN_TOOL_NAMES,
  OPEN_PRIMARY_ONLY_TOOL_NAMES,
  openToolNamesForRail,
  PROVIDER_DATA_POLICY,
  finalizeOpenToolContracts,
  installOpenToolContracts,
} from './lib/open-tool-contracts.mjs';
import {
  fetchInternalApi,
  normalizeInternalApiOrigin,
  resolveInternalApiOrigin,
} from './lib/internal-api-fetch.mjs';
import {
  OPEN_MCP_VERSION,
  buildOpenMcpManifest,
} from './lib/open-mcp-manifest.mjs';
import { buildOpenServerInstructions } from './lib/open-server-instructions.mjs';
import { IndexterDeadlineError, withIndexterDeadline } from './lib/indexter-deadline.mjs';
import {
  getIndexterProviderCandidate,
  getIndexterPublishedNameCandidate,
  matchesIndexterPublishedName,
  INDEXTER_MAX_QUERY_CODE_UNITS,
  classifyIndexterRequest,
  hasIndexterTaskConstraints,
} from './lib/indexter-request-router.mjs';
import {
  INDEXTER_RESULT_LIMIT,
  INDEXTER_TOOL_RESULT_MAX_JSON_BYTES,
  buildIndexterToolResult,
  buildIndexterInputContractResult,
  completeIndexterToolResultBytes,
  projectIndexterDiscoveryEndpointActions,
} from './lib/indexter-tool-result.mjs';
import {
  INDEXTER_DISCOVERY_MAX_JSON_BYTES,
  IndexterDiscoveryPayloadError,
  indexterJsonBytes,
  readBoundedIndexterDiscoveryJson,
} from './lib/indexter-discovery-policy.mjs';
import { getVaultReceiveAddress } from './lib/passkey-wallet-result.mjs';
import {
  VAULT_AUTH_MODE_LINK_TOKEN,
  VAULT_AUTH_MODE_OAUTH,
  clearVaultBound,
  createOpenSessionMeta,
  isAnyIdentityBound,
  isVaultBound,
  markAccountBound,
  markAgentConnectionBound,
  agentConnectionOf,
  oauthRailOf,
  OAUTH_RAIL_ACCOUNT,
  markVaultBound,
  openSessionResourceStatus,
  oauthVaultIdentityOf,
  oauthVaultIdentityStatus,
  pinOpenSessionResource,
  pinOAuthVaultIdentity,
  touchOpenSessionMeta,
} from './lib/open-session-auth-state.mjs';
import {
  oauthChallengeForVerification,
  verifyOpenVaultBearer,
} from './lib/open-vault-oauth.mjs';
import {
  capabilitySearch as coreCapabilitySearch,
  buildSearchResponse,
  buildSearchErrorResponse,
  assertPublicExternalUrl,
  checkEndpointPricing,
  fetchPublicExternalUrl,
} from '@dexterai/x402-core';
import { assertInstructionRosterParity } from '@dexterai/mcp-instructions';
import { applyOutboundDefaults } from './lib/outbound-defaults.mjs';

const PORT = parseInt(process.env.OPEN_MCP_PORT || '3931', 10);
// Agent-facing server name. Single source of truth — referenced by the MCP
// serverInfo, the /tools + root JSON payloads, and the startup log. Renaming
// the server (e.g. "Dexter x402 Gateway" → "OpenDexter", 2026-06) is a
// one-line change here instead of hunting literals across the file.
const SERVER_NAME = 'OpenDexter';
const DEXTER_API = normalizeInternalApiOrigin(
  process.env.X402_API_URL || 'https://x402.dexter.cash',
);
const API_BASE_FALLBACK = resolveInternalApiOrigin(process.env);
const LOG_CORRELATION_KEY =
  String(process.env.OPEN_MCP_LOG_REDACTION_KEY || '').trim() || randomUUID();
const logRef = createLogRef(LOG_CORRELATION_KEY);
const OPEN_MCP_CONNECTION_TRACE_ENABLED =
  isOpenMcpConnectionTraceEnabled(process.env);
const WEBAUTHN_PROBE_TELEMETRY_ENABLED =
  isWebauthnProbeTelemetryEnabled(process.env);
const legacyIntentBridge = createLegacyIntentBridge();
/**
 * Capability search endpoint — semantic vector search over the x402 corpus
 * with synonym expansion, similarity floor, strong/related tiering, and
 * cross-encoder LLM rerank. Replaces the legacy substring ranker at
 * `/api/facilitator/marketplace/resources` which was removed from dexter-api
 * on 2026-04-15. The new endpoint handles synonym expansion and ranking
 * server-side, so the local fuzzy-broad fallback + tokenize + levenshtein
 * scoring we used to need is gone.
 */
const INDEXTER_SEARCH_PATH = '/api/x402gle/capability';
const INDEXTER_DISCOVERY_PATH = '/api/x402gle/indexter/discovery';
const WIDGET_DOMAIN = 'https://dexter.cash';
// Tool and resource metadata share the same per-widget CSP builder. Cache by
// exact template URI; one broad global allowlist would grant every widget the
// union of every other widget's network capabilities.
const widgetCspByTemplate = new Map();
function getWidgetCsp(templateUri) {
  if (!widgetCspByTemplate.has(templateUri)) {
    const assetBase = String(
      process.env.TOKEN_AI_APPS_SDK_ASSET_BASE || 'https://dexter.cash/mcp/app-assets/assets',
    ).trim();
    widgetCspByTemplate.set(templateUri, buildWidgetCsp(assetBase, templateUri));
  }
  return widgetCspByTemplate.get(templateUri);
}

function widgetMeta(templateUri, invoking, invoked, description) {
  const csp = getWidgetCsp(templateUri);
  const standardCsp = buildStandardWidgetCsp(csp, WIDGET_DOMAIN);
  return {
    ui: {
      resourceUri: templateUri,
      csp: standardCsp,
      domain: WIDGET_DOMAIN,
      // The host owns the only content plane. The renderer stays transparent,
      // so another rounded wrapper would create the double-container failure.
      prefersBorder: false,
    },
    // Deprecated flat key alongside the nested `ui.resourceUri` — the official
    // ext-apps registerAppTool emits BOTH for backward compat. Older MCP Apps
    // hosts (e.g. some Claude Code versions) look for the flat key; newer ones
    // (claude.ai web) read the nested one. Emit both so every client renders.
    'ui/resourceUri': templateUri,
    'openai/outputTemplate': templateUri,
    'openai/resultCanProduceWidget': true,
    'openai/widgetDomain': WIDGET_DOMAIN,
    'openai/widgetPrefersBorder': false,
    'openai/widgetCSP': csp,
    'openai/toolInvocation/invoking': invoking,
    'openai/toolInvocation/invoked': invoked,
    'openai/widgetDescription': description,
  };
}

function readOnlyResultWidgetMeta(templateUri, invoking, invoked, description) {
  const csp = getWidgetCsp(templateUri);
  const standardCsp = buildStandardWidgetCsp(csp, WIDGET_DOMAIN);
  return Object.freeze({
    ui: {
      resourceUri: templateUri,
      csp: standardCsp,
      domain: WIDGET_DOMAIN,
      prefersBorder: false,
    },
    'ui/resourceUri': templateUri,
    'openai/outputTemplate': templateUri,
    'openai/resultCanProduceWidget': true,
    'openai/widgetDomain': WIDGET_DOMAIN,
    'openai/widgetPrefersBorder': false,
    'openai/widgetCSP': csp,
    'openai/toolInvocation/invoking': invoking,
    'openai/toolInvocation/invoked': invoked,
    'openai/widgetDescription': description,
  });
}

const DISCOVERY_META_BASE = widgetMeta(
  INDEXTER_WIDGET_URIS.search,
  'Exploring Indexter…',
  'Indexter overview ready',
  'Shows the curated Indexter provider catalog, grouped capabilities, and current evidence labels. It makes no payment and reads no wallet data.',
);
const DISCOVERY_META = Object.freeze({
  ...DISCOVERY_META_BASE,
  ui: {
    ...DISCOVERY_META_BASE.ui,
    visibility: ['app'],
  },
  'openai/widgetAccessible': true,
});
const SEARCH_META = widgetMeta(INDEXTER_WIDGET_URIS.search, 'Opening Indexter…', 'Indexter results ready', 'Shows a curated overview, one provider\'s catalog, or task matches and can open a current-terms check without authorizing a purchase.');
const FETCH_META = readOnlyResultWidgetMeta(X402_WIDGET_URIS.fetch, 'Waiting for OpenDexter…', 'OpenDexter result received', 'Shows returned dispatch, delivery, payment, and reconciliation evidence without inferring finality.');
const ACCESS_META = readOnlyResultWidgetMeta(X402_WIDGET_URIS.pricing, 'Checking access…', 'Access checked', 'Shows the exact request classification, current seller terms when present, or wallet sign-in availability. It never reports that a payment occurred.');
const CHECK_META = readOnlyResultWidgetMeta(X402_WIDGET_URIS.pricing, 'Checking access terms…', 'Access terms ready', 'Shows current access requirements and exact seller terms for the checked request without making a payment.');
const WALLET_META = readOnlyResultWidgetMeta(DEXTER_WALLET_WIDGET_URIS.wallet, 'Loading wallet…', 'Wallet loaded', 'Shows Dexter Wallet cash, reported credit, assets, Solana receive address, and recent activity.');
const PORTFOLIO_META = readOnlyResultWidgetMeta(
  PORTFOLIO_WIDGET_URIS.overview,
  'Loading portfolio…',
  'Portfolio loaded',
  'Shows current Dexter Wallet holdings and keeps governed discovery targets separate from balances and authority.',
);
const STATUS_META = readOnlyResultWidgetMeta(
  X402_WIDGET_URIS.fetch,
  'Checking this intent...',
  'Intent status ready',
  'Shows returned dispatch, provider delivery, payment, reservation, and reconciliation evidence for the same purchase intent.',
);
const GOVERNED_ACTION_WIDGET_DESCRIPTION =
  'Shows exact economics, authority, execution state, finality, and recovery evidence for a governed Send, Buy, or Sell action. It cannot create or repeat an action.';
const GOVERNED_ASSET_META = Object.freeze({
  prepare: readOnlyResultWidgetMeta(
    GOVERNED_ASSET_WIDGET_URIS.action,
    'Preparing governed action…',
    'Action preview ready',
    GOVERNED_ACTION_WIDGET_DESCRIPTION,
  ),
  execute: readOnlyResultWidgetMeta(
    GOVERNED_ASSET_WIDGET_URIS.action,
    'Sending approved action…',
    'Action update ready',
    GOVERNED_ACTION_WIDGET_DESCRIPTION,
  ),
  status: readOnlyResultWidgetMeta(
    GOVERNED_ASSET_WIDGET_URIS.action,
    'Checking governed action…',
    'Action status ready',
    GOVERNED_ACTION_WIDGET_DESCRIPTION,
  ),
  reconcile: readOnlyResultWidgetMeta(
    GOVERNED_ASSET_WIDGET_URIS.action,
    'Reconciling governed action…',
    'Reconciliation update ready',
    GOVERNED_ACTION_WIDGET_DESCRIPTION,
  ),
  history: readOnlyResultWidgetMeta(
    GOVERNED_ASSET_WIDGET_URIS.history,
    'Loading wallet history…',
    'Wallet history ready',
    'Shows durable governed Send, Buy, and Sell history without implying new authority or execution.',
  ),
});

// Card and compatibility tools are retired from the hosted MCP. The strict
// contract finalizer registers the canonical 13-tool server roster; host
// visibility metadata keeps indexter_discover app-only, leaving 12 tools for
// the model.
const ALL_TOOLS = OPEN_TOOL_NAMES;

// Every tool that requests an outside URL reads this list at call time.
const OUTBOUND_BLOCKED_ADDRESSES = applyOutboundDefaults();

// Set env vars required by registerAppsSdkResources before importing it
if (!process.env.TOKEN_AI_MCP_PUBLIC_URL) process.env.TOKEN_AI_MCP_PUBLIC_URL = 'https://open.dexter.cash/mcp';
if (!process.env.TOKEN_AI_WIDGET_DOMAIN) process.env.TOKEN_AI_WIDGET_DOMAIN = 'https://dexter.cash';
if (!process.env.TOKEN_AI_APPS_SDK_ASSET_BASE) process.env.TOKEN_AI_APPS_SDK_ASSET_BASE = 'https://dexter.cash/mcp/app-assets/assets';

import {
  buildStandardWidgetCsp,
  buildWidgetCsp,
  registerAppsSdkResources,
} from './apps-sdk/register.mjs';

// ─── Helpers ────────────────────────────────────────────────────────────────

const SESSION_SUPPORTED_NETWORKS = new Set([
  'solana', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  'base', 'eip155:8453',
  'polygon', 'eip155:137',
  'arbitrum', 'eip155:42161',
  'optimism', 'eip155:10',
  'avalanche', 'eip155:43114',
]);

function isSessionSupportedNetwork(network) {
  if (!network) return true;
  return SESSION_SUPPORTED_NETWORKS.has(network.toLowerCase().trim());
}

function formatPrice(r) {
  if (r.priceLabel) return r.priceLabel;
  if (r.priceUsdc != null) return `$${Number(r.priceUsdc).toFixed(2)}`;
  return 'free';
}

function encodeMarketplaceResourceId(payTo, resourceUrl) {
  return Buffer.from(`${payTo}:${resourceUrl}`).toString('base64');
}

function formatChainOptions(r) {
  const accepts = Array.isArray(r.accepts) ? r.accepts : [];
  if (!accepts.length) {
    return [{
      network: r.priceNetwork || null,
      asset: r.priceAsset || null,
      priceAtomic: r.priceAtomic ?? null,
      priceUsdc: r.priceUsdc ?? null,
      priceLabel: r.priceLabel ?? formatPrice(r),
    }];
  }

  return accepts.map((accept) => {
    const atomic = accept?.maxAmountRequired ?? accept?.amount ?? null;
    const numericAtomic = atomic != null ? Number(atomic) : null;
    const derivedPriceUsdc = numericAtomic != null && Number.isFinite(numericAtomic)
      ? numericAtomic / 1_000_000
      : null;
    return {
      network: accept?.network || null,
      asset: accept?.asset || r.priceAsset || null,
      priceAtomic: atomic != null ? String(atomic) : null,
      priceUsdc: derivedPriceUsdc ?? r.priceUsdc ?? null,
      priceLabel: derivedPriceUsdc != null
        ? `$${derivedPriceUsdc.toFixed(derivedPriceUsdc < 0.01 ? 4 : 2)}`
        : (r.priceLabel ?? formatPrice(r)),
    };
  });
}

// formatResource now comes from @dexterai/x402-core — the canonical shared package.
// See import at top of file. The Open MCP's old 40-field version had consumer-specific
// fields (sellerMeta, sellerReputation, authRequired, sessionCompatible, priceAtomic,
// verificationNotes, verificationFixInstructions) that are now all part of the canonical
// FormattedResource type in x402-core.

function buildMerchantSettlement(requirements) {
  const accepts = requirements?.accepts;
  if (!Array.isArray(accepts)) return [];
  return accepts.map((entry) => ({
    network: entry?.network || null,
    asset: entry?.asset || null,
    amountAtomic: String(entry?.maxAmountRequired ?? entry?.amount ?? ''),
    payTo: entry?.payTo || null,
  }));
}

function logIndexterDebug(operation, stage, details = {}) {
  try {
    console.log(`[${operation}] ${stage} ${JSON.stringify(details)}`);
  } catch {
    console.log(`[${operation}] ${stage}`);
  }
}

function logX402SearchDebug(stage, details = {}) {
  logIndexterDebug('indexter_search', stage, details);
}

function buildIndexterDiscoveryError({
  mode,
  requestedProvider,
  pageLimit,
  error,
  message,
}) {
  const providerMode = mode === 'provider';
  return {
    discoveryResultSetId: randomUUID(),
    ok: false,
    mode,
    generatedAt: new Date().toISOString(),
    requestedProvider,
    summary: {
      endpointCatalog: {
        featuredProviderCount: 0,
        providerCount: 0,
        endpointCount: 0,
      },
      returnedProviderCount: 0,
    },
    providers: [],
    featuredOfferings: [],
    page: {
      version: 2,
      namespace: providerMode
        ? 'indexter.endpoint.provider-capabilities.v1'
        : 'indexter.endpoint.providers.v1',
      scope: providerMode ? 'provider_capabilities' : 'providers',
      order: providerMode
        ? 'curated_capability_breadth_v1'
        : 'featured_provider_curation_v1',
      limit: pageLimit,
      returned: 0,
      hasMore: false,
      nextCursor: null,
    },
    error,
    message,
    source: 'Indexter',
  };
}

async function indexterDiscover({
  provider,
  limit,
  capabilityPageSize,
  cursor,
  actorPageSize,
  actorCursor,
}, { timeoutMs = 20_000, speculativeName = false, signal } = {}) {
  const requestedProvider = typeof provider === 'string'
    ? provider.trim()
    : '';
  const mode = requestedProvider ? 'provider' : 'overview';
  const searchParams = new URLSearchParams({ mode, contractVersion: '3' });
  if (!requestedProvider && Number.isInteger(limit)) {
    searchParams.set('limit', String(limit));
  }
  if (requestedProvider && Number.isInteger(capabilityPageSize)) {
    searchParams.set('capabilityPageSize', String(capabilityPageSize));
  }
  if (requestedProvider && Number.isInteger(actorPageSize)) {
    searchParams.set('actorPageSize', String(actorPageSize));
  }
  if (requestedProvider) searchParams.set('provider', requestedProvider);
  if (typeof cursor === 'string' && cursor.length > 0) {
    searchParams.set('cursor', cursor);
  }
  if (requestedProvider && typeof actorCursor === 'string' && actorCursor.length > 0) {
    searchParams.set('actorCursor', actorCursor);
  }
  logIndexterDebug('indexter_discover', 'start', {
    mode,
    providerRef: requestedProvider ? logRef(requestedProvider) : null,
    limit: limit ?? null,
    capabilityPageSize: capabilityPageSize ?? null,
    continuing: typeof cursor === 'string' && cursor.length > 0,
    actorPageSize: actorPageSize ?? null,
    continuingActors: typeof actorCursor === 'string' && actorCursor.length > 0,
  });

  let response;
  let payload;
  try {
    payload = await withIndexterDeadline(async (readSignal) => {
      response = await fetchInternalApi(
        `${INDEXTER_DISCOVERY_PATH}?${searchParams.toString()}`,
        {
          // The x402 edge has emitted a malformed gzip representation for this
          // JSON route: headers arrive, but Node cannot finish decoding the body.
          // Discovery needs deterministic bounded reads, so request the original
          // bytes instead of negotiating compression.
          headers: {
            accept: 'application/json',
            'accept-encoding': 'identity',
          },
          signal: readSignal,
        },
        { origin: API_BASE_FALLBACK },
      );
      return readBoundedIndexterDiscoveryJson(response);
    }, { timeoutMs, signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    const rejectedPayload = error instanceof IndexterDiscoveryPayloadError;
    logIndexterDebug('indexter_discover', 'failed', {
      mode,
      providerRef: requestedProvider ? logRef(requestedProvider) : null,
      reason: rejectedPayload ? error.code : null,
      error: safeErrorLabel(error),
    });
    return buildIndexterDiscoveryError({
      mode,
      requestedProvider: requestedProvider || null,
      pageLimit: requestedProvider ? (capabilityPageSize ?? 16) : (limit ?? 8),
      error: speculativeName && error instanceof IndexterDeadlineError
        ? 'provider_lookup_timeout'
        : rejectedPayload
        ? 'indexter_discovery_invalid'
        : 'indexter_discovery_unavailable',
      message: rejectedPayload
        ? 'Indexter returned an inconsistent result, so OpenDexter withheld it.'
        : 'Indexter discovery is unavailable right now.',
    });
  }

  if (!response.ok || payload?.ok !== true || payload?.mode !== mode) {
    const providerNotFound = response.status === 404
      && payload?.error === 'provider_not_found';
    const providerAmbiguous = response.status === 409 && payload?.error === 'provider_ambiguous';
    const invalidCursor = response.status === 400
      && payload?.error === 'invalid_discovery_cursor';
    const invalidActorCursor = (response.status === 400 || response.status === 409)
      && payload?.error === 'invalid_actor_cursor';
    logIndexterDebug('indexter_discover', 'rejected', {
      mode,
      providerRef: requestedProvider ? logRef(requestedProvider) : null,
      status: response.status,
      error: typeof payload?.error === 'string' ? payload.error : null,
    });
    return buildIndexterDiscoveryError({
      mode,
      requestedProvider: requestedProvider || null,
      pageLimit: requestedProvider ? (capabilityPageSize ?? 16) : (limit ?? 8),
      error: providerNotFound
        ? 'provider_not_found'
        : providerAmbiguous
          ? 'provider_ambiguous'
        : invalidCursor
          ? 'invalid_discovery_cursor'
          : invalidActorCursor
            ? 'invalid_actor_cursor'
        : 'indexter_discovery_unavailable',
      message: providerNotFound
        ? `Indexter could not find a provider matching "${requestedProvider}".`
        : providerAmbiguous
          ? 'More than one provider uses this name. Use a provider key or host to choose one.'
        : invalidCursor
          ? 'This Indexter page is no longer current. Open the provider again.'
          : invalidActorCursor
            ? 'This Actor page is no longer current. Open the provider again.'
        : 'Indexter discovery is unavailable right now.',
    });
  }

  const projectedPayload = projectIndexterDiscoveryEndpointActions(payload);
  const result = {
    ...projectedPayload,
    discoveryResultSetId: randomUUID(),
    requestedProvider: requestedProvider || null,
    error: null,
    message: null,
    source: 'Indexter',
  };
  const policyCandidate = {
    ...result,
    providerDataPolicy: PROVIDER_DATA_POLICY,
  };
  if (
    indexterJsonBytes(policyCandidate) > INDEXTER_DISCOVERY_MAX_JSON_BYTES
    || !OPEN_TOOL_CONTRACTS.indexter_discover.outputSchema.safeParse(policyCandidate).success
  ) {
    logIndexterDebug('indexter_discover', 'rejected', {
      mode,
      providerRef: requestedProvider ? logRef(requestedProvider) : null,
      status: response.status,
      error: 'invalid_output_contract',
    });
    return buildIndexterDiscoveryError({
      mode,
      requestedProvider: requestedProvider || null,
      pageLimit: requestedProvider ? (capabilityPageSize ?? 16) : (limit ?? 8),
      error: 'indexter_discovery_invalid',
      message: 'Indexter returned an inconsistent result, so OpenDexter withheld it.',
    });
  }
  logIndexterDebug('indexter_discover', 'result', {
    mode,
    providerRef: requestedProvider ? logRef(requestedProvider) : null,
    providerCount: Array.isArray(result.providers) ? result.providers.length : null,
    hasMore: result.page?.hasMore ?? null,
    hasNextCursor: typeof result.page?.nextCursor === 'string',
  });
  return result;
}

// fetchCapabilitySearch + x402Search now use @dexterai/x402-core

// ─── Tool: indexter_search ──────────────────────────────────────────────────

// Payability filter (2026-07-20): a chain-bound wallet (phone, anon vault —
// Solana-only) must never be handed results it cannot pay. Discovery keeps
// network as a soft signal (capability ≠ payment rail); PAYING surfaces pass
// `network` and get a hard filter over each result's declared accepts.
// Aliases resolve to CAIP-2 prefixes; unknown-network results are dropped
// when the filter is on — strict payability is what the caller asked for.
// Envelope-schema unwrap (2026-07-20, same investigation as the network
// filter above). Some sellers publish their bazaar schema AS the HTTP-call
// envelope — {type, method, bodyType, body: {...real fields}} — the source
// of truth for "how to call me," not "the payload." @dexterai/x402-core's
// checkEndpointPricing (used below) inherits that shape verbatim when a
// seller declares it that way. Confirmed live: an agent shown this schema
// correctly filled every required top-level field — including type/method/
// bodyType alongside the real payload — and sent the whole envelope as the
// body (stableenrich.dev, 2026-07-20 call). Local copy of the dexter-api fix
// (src/services/x402/sanitizeSellerResponse.ts) — same logic, no cross-repo
// import boundary.
function unwrapEnvelopeSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema;
  const required = Array.isArray(schema.required) ? schema.required : [];
  const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
  if (!properties || (!required.includes('body') && !required.includes('queryParams'))) return schema;
  const looksLikeEnvelope = required.includes('type') || required.includes('method') || required.includes('bodyType');
  if (!looksLikeEnvelope) return schema;
  const inner = properties.body ?? properties.queryParams;
  return inner && typeof inner === 'object' ? inner : schema;
}

const NETWORK_PREFIXES = {
  solana: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  base: 'eip155:8453',
  ethereum: 'eip155:1',
  polygon: 'eip155:137',
  arbitrum: 'eip155:42161',
  optimism: 'eip155:10',
  avalanche: 'eip155:43114',
};

function resolveNetworkPrefix(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (!v) return null;
  if (NETWORK_PREFIXES[v]) return NETWORK_PREFIXES[v];
  if (v.includes(':')) return v; // raw CAIP-2 (or prefix) passthrough
  return null;
}

function payableOn(result, prefix) {
  // Exact CAIP-2 match, NOT startsWith — "eip155:10" (Optimism) startsWith
  // "eip155:1" (Ethereum), so a raw prefix test would wrongly keep Optimism/
  // Polygon/etc. for network:"ethereum" and hand the wallet unpayable results
  // (review 2026-07-20). A chain id may carry a trailing "/asset" segment, so
  // accept an exact id OR the id followed by "/".
  const want = prefix.toLowerCase();
  const chains = Array.isArray(result?.chains) ? result.chains : [];
  return chains.some((c) => {
    const net = String(c?.network || '').toLowerCase();
    return net === want || net.startsWith(want + '/');
  });
}

/**
 * Semantic capability search via @dexterai/x402-core.
 * All HTTP logic, formatting, and response building comes from the shared package.
 */
async function x402Search({
  query,
  limit,
  unverified,
  testnets,
  rerank,
  network,
  maxPriceUsdc,
  minPriceUsdc,
  paidOnly,
  sortBy,
}, { signal } = {}) {
  const rawQuery = typeof query === 'string' ? query.trim() : '';
  logX402SearchDebug('start', {
    queryRef: logRef(rawQuery),
    queryLength: rawQuery.length,
    limit: limit ?? 20,
    unverified: Boolean(unverified),
    testnets: Boolean(testnets),
    rerank: rerank !== false,
    maxPriceUsdc: maxPriceUsdc ?? null,
    minPriceUsdc: minPriceUsdc ?? null,
    paidOnly: paidOnly ?? null,
    sortBy: sortBy ?? null,
  });

  if (!rawQuery) {
    const empty = buildSearchErrorResponse('Query was empty — pass a natural-language capability description.');
    logX402SearchDebug('result', {
      queryRef: logRef(rawQuery),
      queryLength: rawQuery.length,
      mode: 'empty',
      count: 0,
    });
    return empty;
  }

  const endpoint = `${DEXTER_API}${INDEXTER_SEARCH_PATH}`;
  const searchResult = await coreCapabilitySearch({
    query: rawQuery,
    limit,
    unverified,
    testnets,
    rerank,
    maxPriceUsdc,
    minPriceUsdc,
    paidOnly,
    sortBy,
    endpoint,
    signal,
  });

  // Hard payability filter — applied AFTER ranking so relevance is untouched;
  // we only remove what the caller's wallet cannot pay.
  const prefix = resolveNetworkPrefix(network);
  let filteredSearchResult = searchResult;
  let dropped = 0;
  if (prefix) {
    const strongResults = searchResult.strongResults.filter((result) =>
      payableOn(result, prefix));
    const relatedResults = searchResult.relatedResults.filter((result) =>
      payableOn(result, prefix));
    const beforeCount =
      searchResult.strongResults.length + searchResult.relatedResults.length;
    dropped = beforeCount - strongResults.length - relatedResults.length;
    if (dropped > 0) {
      // Confidence and triangulation describe the pre-filter ranking set.
      // Omit them when that set changes instead of attaching stale evidence
      // to a different visible top result.
      const {
        confidence: _staleConfidence,
        triangulate: _staleTriangulate,
        ...stableSearchResult
      } = searchResult;
      filteredSearchResult = {
        ...stableSearchResult,
        strongResults,
        relatedResults,
        strongCount: strongResults.length,
        relatedCount: relatedResults.length,
        topSimilarity:
          strongResults[0]?.similarity
          ?? relatedResults[0]?.similarity
          ?? null,
        noMatchReason: strongResults.length > 0
          ? null
          : relatedResults.length > 0
            ? 'below_strong_threshold'
            : null,
      };
    }
  }

  const response = buildSearchResponse(filteredSearchResult);

  if (network && !prefix) {
    response.searchMeta.note = `${response.searchMeta.note} (network "${network}" not recognized — filter skipped; use "solana", "base", or a CAIP-2 id)`;
  } else if (prefix) {
    if (dropped > 0) {
      if (response.count === 0) {
        response.searchMeta.note =
          `${dropped} match${dropped === 1 ? '' : 'es'} found, but none accept payment on ${network}`;
        response.tip =
          `No visible match accepts ${network}. Retry without the network filter or choose another network.`;
      } else {
        response.searchMeta.note =
          `${response.searchMeta.note}; ${dropped} other-network result${dropped === 1 ? '' : 's'} hidden by the ${network} filter`;
      }
    }
  }

  logX402SearchDebug('result', {
    queryRef: logRef(rawQuery),
    queryLength: rawQuery.length,
    mode: response.searchMeta.mode,
    network: network ?? null,
    strongCount: response.strongCount,
    relatedCount: response.relatedCount,
    topSimilarity: response.topSimilarity,
    rerankApplied: response.rerank.applied,
  });

  return response;
}

// ─── Tool: x402_fetch (auto-pay) ─────────────────────────────────────────────

// Multipart cap matches the dexter-api side (see x402Pay.ts MULTIPART_MAX_BYTES).
const MCP_MULTIPART_MAX_BYTES = DEFAULT_MULTIPART_MAX_BYTES;
const MCP_MULTIPART_CONTROL_KEYS = new Set([
  'sessionToken',
  'url',
  'method',
  'requestId',
  'maxAmountAtomic',
  'purchase',
]);

/**
 * Read files for a multipart request and validate sizes. Returns a list of
 * { fieldName, filename, mimeType, data: Buffer } descriptors. Throws on
 * missing/oversized files.
 */
async function readMultipartFiles(files) {
  return loadSafeUploadFiles(files, { maxBytes: MCP_MULTIPART_MAX_BYTES });
}

/**
 * Ask the durable binding table whether an MCP session resolves to a vault.
 * Same HMAC-gated lookup x402Fetch uses to find who's paying. Returns:
 *   { ok: true,  bound: true  } — session resolves to a vault user_handle
 *   { ok: true,  bound: false } — session is definitively NOT bound
 *   { ok: false, bound: false } — the lookup itself failed (can't prove either)
 * Callers use `ok` to avoid mistaking an outage for a missing wallet.
 */
async function checkSessionVaultBinding(sessionId) {
  if (!sessionId) return { ok: true, bound: false };
  try {
    const res = await fetchInternalApi(
      `/api/passkey-anon/mcp-binding/${encodeURIComponent(sessionId)}`,
      { headers: signedInternalHeaders(sessionId), signal: AbortSignal.timeout(2000) },
    );
    return classifyMcpBindingLookupResponse(res);
  } catch (err) {
    console.warn(`[open-mcp] binding lookup failed (${safeErrorLabel(err)})`);
    return { ok: false, bound: false };
  }
}

/**
 * Response when vault state cannot be read. `user_bound` is true only when the
 * durable binding was independently proven; otherwise it stays null. Either
 * way this is never converted into enrollment or a fabricated zero balance.
 */
function buildVaultPaymentTransportError(requestId = null) {
  return {
    status: 503,
    mode: 'vault_payment_unconfirmed',
    phase: 'transport',
    paySource: 'anon_vault',
    user_bound: true,
    vault_status: 'ready',
    retryable: false,
    error: 'payment_transport_unconfirmed',
    payment: { dispatched: 'unknown', settled: 'unknown' },
    message:
      'The wallet service stopped responding during the payment attempt. The payment may have settled. Do not retry automatically; check the wallet or merchant first.',
    instructions:
      'Do NOT retry this payment automatically. Check the wallet balance or merchant result before starting a new payment.',
    reason: 'payment_transport_unconfirmed',
    ...(requestId
      ? {
          requestId,
          correlation: { requestId },
        }
      : {}),
  };
}

// dexter-api requires a clean session id or none at all: a PRESENT-but-
// malformed mcp_session_id on the pay endpoints 400s `invalid_mcp_session_id`
// (no silent downgrade to handle mode). Mirror of dexter-api's SESSION_ID_RE.
const PAY_SESSION_ID_RE = /^[A-Za-z0-9_.\-]{1,256}$/;
const MAX_AMOUNT_ATOMIC_RE = /^[1-9]\d{0,19}$/;
// Internal-auth headers for dexter-api's HMAC-gated lookups (same scheme as
// /pair/link-token/bind: HMAC-SHA256 over `${ts}.${value}` with the shared
// INTERNAL_DEXTERCARD_HMAC_SECRET). Returns {} when the secret is absent so
// pre-gate environments keep working; the gate 401s us if it flips without
// the secret provisioned here — fail closed on the money path, loudly.
function signedInternalHeaders(value) {
  if (!INTERNAL_HMAC_SECRET) return {};
  const ts = String(Date.now());
  const sig = createHmac('sha256', INTERNAL_HMAC_SECRET)
    .update(`${ts}.${value}`)
    .digest('hex');
  return { 'x-internal-timestamp': ts, 'x-internal-signature': sig };
}

function markSessionAgentConnection(sessionId, binding) {
  if (!sessionId) return;
  sessionMeta.set(sessionId, markAgentConnectionBound(sessionMeta.get(sessionId), binding));
}

// An Account-rail session (pinned at OAuth time) never consults the Vault
// binding table: dexter-api resolves its Account from mcp_session_id through
// SERVERS' agent-connection binding. Its durable fallback is SERVERS' own
// session read, used only when this process lost the in-memory binding.
async function resolveAccountIntentSession(sessionId) {
  if (!ACCOUNT_RAIL_ENABLED) return { sessionId, authenticated: false, lookupFailed: false, rail: OAUTH_RAIL_ACCOUNT };
  let read;
  try {
    read = await readAccountSession({ sessionId, secret: INTERNAL_HMAC_SECRET, timeoutMs: 2000 });
  } catch (err) {
    console.warn(`[open-mcp] account session read failed (${safeErrorLabel(err)})`);
    read = { ok: false, transient: true };
  }
  if (read.ok) {
    markSessionAgentConnection(sessionId, read);
    return { sessionId, authenticated: true, lookupFailed: false, rail: OAUTH_RAIL_ACCOUNT };
  }
  return { sessionId, authenticated: false, lookupFailed: read.transient === true, rail: OAUTH_RAIL_ACCOUNT };
}

async function resolveIntentSession(extra) {
  const sessionId = extra ? extractMcpSessionId(extra) : null;
  if (!sessionId || !PAY_SESSION_ID_RE.test(sessionId)) {
    return { sessionId: null, authenticated: false, lookupFailed: false };
  }
  const meta = sessionMeta.get(sessionId);
  if (agentConnectionOf(meta)) {
    return { sessionId, authenticated: true, lookupFailed: false, rail: OAUTH_RAIL_ACCOUNT };
  }
  if (oauthRailOf(meta) === OAUTH_RAIL_ACCOUNT) return resolveAccountIntentSession(sessionId);
  if (isVaultBound(meta)) {
    return { sessionId, authenticated: true, lookupFailed: false };
  }
  const binding = await checkSessionVaultBinding(sessionId);
  if (binding.bound) {
    markSessionVaultBound(sessionId);
    return { sessionId, authenticated: true, lookupFailed: false };
  }
  return {
    sessionId,
    authenticated: false,
    lookupFailed: !binding.ok,
  };
}

async function x402IntentFetch(
  { intentId, maxAmountAtomic },
  extra,
) {
  const session = await resolveIntentSession(extra);
  if (!session.sessionId || !session.authenticated) {
    if (session.lookupFailed) {
      return sanitizeOpenX402IntentResult({
        ok: false,
        intentId,
        status: 'binding_unavailable',
        error: 'vault_state_unavailable',
        delivery: { state: 'not_dispatched' },
        payment: { state: 'not_built', confirmed: false },
        reconciliation: { required: false, performed: false },
        retryable: false,
        retryWithSameIntentOnly: true,
      });
    }
    return sanitizeOpenX402IntentResult({
      ok: false,
      intentId,
      status: 'authentication_required',
      authorizationRequired: true,
      error: 'authentication_required',
      reason: 'no_vault_bound',
      delivery: { state: 'not_dispatched' },
      payment: { state: 'not_built', confirmed: false },
      reconciliation: { required: false, performed: false },
      retryable: false,
      retryWithSameIntentOnly: true,
    });
  }
  const response = await callOpenX402IntentApi('fetch', {
    sessionId: session.sessionId,
    intentId,
    maxAmountAtomic,
  });
  if (isOpenX402AuthorityRequired(response.data)) {
    return projectOpenX402AuthorizationRequired({
      intentId,
      maxAmountAtomic,
      data: response.data,
    });
  }
  return sanitizeOpenX402IntentResult(response.data, {
    intentId,
    httpStatus: response.httpStatus,
  });
}

async function x402IntentStatus({ intentId, checkRequestId }, extra) {
  if (checkRequestId !== undefined) {
    const session = await resolveIntentSession(extra);
    if (!session.sessionId || !session.authenticated) {
      return buildHostedCheckStatusModelResult({ checkRequestId, checkResult: {
        ok: false, status: session.lookupFailed ? 'binding_unavailable' : 'authentication_required',
        error: session.lookupFailed ? 'vault_state_unavailable' : 'authentication_required',
        httpStatus: session.lookupFailed ? 503 : 401,
        retryable: false,
      } });
    }
    const response = await callOpenX402IntentApi('checkStatus', { sessionId: session.sessionId, checkRequestId });
    if (response.data?.delivery || response.data?.payment) {
      return { ...sanitizeOpenX402IntentResult(response.data, { httpStatus: response.httpStatus, includeData: false }), checkRequestId };
    }
    return buildHostedCheckStatusModelResult({ checkRequestId, checkResult: { ...response.data, httpStatus: response.httpStatus } });
  }
  const session = await resolveIntentSession(extra);
  if (!session.sessionId || !session.authenticated) {
    if (session.lookupFailed) {
      return sanitizeOpenX402IntentResult({
        ok: false,
        intentId,
        status: 'binding_unavailable',
        error: 'vault_state_unavailable',
        retryable: false,
        retryWithSameIntentOnly: true,
      });
    }
    return sanitizeOpenX402IntentResult({
      ok: false,
      intentId,
      status: 'authentication_required',
      authorizationRequired: true,
      error: 'authentication_required',
      reason: 'no_vault_bound',
      retryable: false,
      retryWithSameIntentOnly: true,
    });
  }
  const response = await callOpenX402IntentApi('status', {
    sessionId: session.sessionId,
    intentId,
  });
  if (isOpenX402AuthorityRequired(response.data)) {
    return projectOpenX402AuthorizationRequired({
      intentId,
      data: response.data,
    });
  }
  return sanitizeOpenX402IntentResult(response.data, {
    intentId,
    httpStatus: response.httpStatus,
    includeData: false,
  });
}

async function x402Fetch(
  { url, method, body, multipart, sessionToken, sessionKey, tab, maxAmountAtomic, purchase },
  extra,
) {
  // The public schema requires this field, and dexter-api independently checks
  // it immediately before build/dispatch. Keep a direct-call guard here so
  // callers cannot bypass the user's exact approved ceiling by skipping MCP
  // input validation.
  if (
    typeof maxAmountAtomic !== 'string' ||
    !MAX_AMOUNT_ATOMIC_RE.test(maxAmountAtomic)
  ) {
    return {
      status: 400,
      mode: 'approval_required',
      error: 'max_amount_atomic_required',
      retryable: false,
      message:
        'A user-approved maxAmountAtomic ceiling is required before any x402 call can proceed.',
    };
  }

  let validatedPurchase = null;
  if (purchase !== undefined) {
    if (multipart) {
      return {
        status: 400,
        mode: 'purchase_contract_error',
        phase: 'pre_dispatch',
        retryable: false,
        error: 'prepared_purchase_multipart_not_supported',
        message:
          'A multipart purchase needs a prepared manifest containing file hashes. Nothing was dispatched.',
        payment: { dispatched: false, settled: false },
      };
    }
    const validation = validatePurchaseExecution({
      purchase,
      url,
      method: method || 'GET',
      payload: body ?? null,
      approvedAmountCeilingAtomic: maxAmountAtomic,
      allowedModes: PURCHASE_MODES,
    });
    if (!validation.ok) {
      return {
        status: 400,
        mode: 'purchase_contract_error',
        phase: 'pre_dispatch',
        retryable: false,
        error: validation.code,
        message: validation.message,
        payment: { dispatched: false, settled: false },
      };
    }
    validatedPurchase = validation.value;
    // The current legacy vault-payment endpoint does not claim or enforce
    // opendexter.purchase.v1 before dispatch. Sending an explicit purchase to
    // it could let that backend reselect another rail, asset, or offer and
    // only reveal the mismatch after money moved. Every explicit hosted mode
    // therefore stops here until A3 supplies the durable prepare/execute
    // contract documented in docs/contracts/OPENDXTER-PURCHASE-V1.md.
    return buildPurchaseIntegrationRequired(
      purchase,
      maxAmountAtomic,
      `${validatedPurchase.mode}_durable_backend_required`,
    );
  }

  const withPurchaseReceipt = (result, backendReceipt = null) => {
    if (!validatedPurchase) return result;
    const continuationBeforeDispatch = new Set([
      'authentication_required',
      'vault_not_activated',
      'vault_read_error',
    ]).has(result?.mode);
    const normalizedResult =
      continuationBeforeDispatch
        ? {
            ...result,
            payment: {
              ...(result?.payment && typeof result.payment === 'object'
                ? result.payment
                : {}),
              dispatched: false,
              settled: false,
            },
          }
        : result;
    return attachPurchaseReceipt(normalizedResult, validatedPurchase, {
      correlationId:
        normalizedResult?.merchantCorrelationId
        || normalizedResult?.requestId
        || validatedPurchase.preparedId,
      backendReceipt,
      preDispatchRetry:
        continuationBeforeDispatch
          ? 'same_prepared_only'
          : 'new_prepare_required',
    });
  };

  // This preflight prevents local/private destinations from reaching either
  // the direct probe or the paid backend. dexter-api must repeat the same check
  // at connection time to close its own DNS-rebinding window.
  await assertPublicExternalUrl(url);

  // Rail-tab offer gate (T4-5b): when dexter-api attaches a `railTabOffer`
  // to a pay response, render it in-band (lib/rail-tab-offer.mjs). Absent or
  // unknown offer → the legacy object below passes through UNTOUCHED (same
  // reference — the mode-gate that lets this deploy before the api side).
  // `tab: false` suppresses all offer rendering (x402-mcp-tools parity).
  const tabEnabled = !validatedPurchase && tab !== false;
  const offerCall = {
    url,
    method,
    body,
    ...(multipart ? { multipart } : {}),
    maxAmountAtomic,
    ...(purchase ? { purchase } : {}),
  };
  // ── Non-custodial passkey-vault path (the ONLY way to pay here) ───────────
  // The remote MCP URL holds NO funds of its own. The buyer's identity is the
  // MCP session's live vault binding: we resolve user_handle through the
  // durable mcp-binding table at /api/passkey-anon/mcp-binding/<sessionId>
  // (HMAC-signed — the raw handle is never dispensed unauthenticated), and the
  // pay calls below also pass mcp_session_id so dexter-api re-authenticates
  // spend against the LIVE binding (per-surface revocation bites the spend).
  // The old `x-dexter-user-handle` header path (dexter-phone) is RETIRED — a
  // raw handle is a lookup key, never a bearer credential. Phone re-onboards
  // via durable link tokens (x-dexter-link-token) when it exits Twilio limbo.
  // If no binding resolves, we return the host-native OAuth challenge. There
  // is no Dexter-held key to fall back to, by design. No session funding, no
  // caller-supplied wallet identity, no custodial keys, ever.
  const sessionIdForAnon = extra ? extractMcpSessionId(extra) : null;
  // Sent on pay calls only when clean — dexter-api 400s a malformed id.
  const paySessionId =
    sessionIdForAnon && PAY_SESSION_ID_RE.test(sessionIdForAnon) ? sessionIdForAnon : null;
  let user_handle = null;
  let bindingLookupFailed = false;
  if (sessionIdForAnon) {
    try {
      const bindRes = await fetchInternalApi(
        `/api/passkey-anon/mcp-binding/${encodeURIComponent(sessionIdForAnon)}`,
        {
          headers: signedInternalHeaders(sessionIdForAnon),
          signal: AbortSignal.timeout(2000),
        },
      );
      if (bindRes.ok) {
        const binding = await bindRes.json();
        user_handle = binding?.user_handle || null;
        if (!user_handle) clearSessionVaultBinding(sessionIdForAnon);
      } else if (bindRes.status !== 404) {
        bindingLookupFailed = true;
      } else {
        clearSessionVaultBinding(sessionIdForAnon);
      }
    } catch (err) {
      console.warn(`[x402Fetch] bind lookup failed (${safeErrorLabel(err)})`);
      bindingLookupFailed = true;
    }
  }
  if (user_handle) {
    if (sessionIdForAnon) markSessionVaultBound(sessionIdForAnon);
    console.log(`[x402Fetch] resolved user binding ref=${logRef(user_handle)}`);

    // Check vault activation state before attempting payment. A vault in
    // "initialized_not_active" state has a receive address but no Swig deployed —
    // any settlement attempt will fail on-chain. Tell the agent to send the user
    // to dexter.cash/wallet to activate (one passkey tap) before retrying.
    try {
      const vaultState = await fetchVaultStateByUserHandle(user_handle);
      if (vaultState.vault && vaultState.vault.isActivated === false) {
        // NEVER fall back to swigAddress: it is the Swig CONFIG PDA and cannot
        // own a USDC ATA — funds sent there strand. dexter-api emits null for an
        // undeployed swig on purpose; honor that fail-safe (deposit address is
        // "unavailable until activated"), never substitute the config address.
        const receiveAddress = vaultState.vault.receiveAddress ?? null;
        const onchainPending = vaultState.onchain || null;
        const pendingUsdc = Number(String(onchainPending?.usdcAtomic ?? '0')) / 1e6;
        console.log(`[x402Fetch] vault not activated ref=${logRef(user_handle)}`);
        return withPurchaseReceipt({
          status: 402,
          mode: 'vault_not_activated',
          paySource: 'anon_vault',
          vault_status: 'initialized_not_active',
          address: receiveAddress,
          solanaAddress: receiveAddress,
          activate_url: 'https://dexter.cash/wallet',
          vault: {
            vaultPda: vaultState.vault.vaultPda,
            swigAddress: vaultState.vault.swigAddress,
            receiveAddress,
            isActivated: false,
          },
          balances: { usdc: pendingUsdc },
          // Retry-preserving shape — once activated the agent can replay
          retry: {
            tool: 'x402_fetch',
            url,
            method: method || 'GET',
            body: body ?? null,
            maxAmountAtomic,
            ...(purchase ? { purchase } : {}),
          },
          message:
            pendingUsdc > 0
              ? `You have $${pendingUsdc.toFixed(2)} USDC in your wallet but it isn't activated yet. ` +
                'Open dexter.cash/wallet and tap any action to activate (one passkey tap). Then I\'ll complete this payment automatically.'
              : 'Your wallet isn\'t activated yet. Open dexter.cash/wallet and tap any action to activate with your passkey, then retry this payment.',
          instructions:
            'Show the user activate_url and ask them to open dexter.cash/wallet and tap any action (withdraw, pay) to activate. ' +
            'Once activated, re-run this exact x402_fetch (see retry) to complete payment.',
          reason: 'vault_not_activated',
        });
      }
    } catch (activationCheckErr) {
      // Non-fatal: if the status check fails, proceed to the pay attempt and let
      // it fail naturally rather than blocking on a transient status check outage.
      console.warn(`[x402Fetch] vault activation check failed, proceeding (${safeErrorLabel(activationCheckErr)})`);
    }

    const requestId = validatedPurchase?.preparedId || randomUUID();
    try {
      const anonStart = Date.now();

      // Multipart branch — POST a multipart/form-data body to
      // /v2/pay/anon/x402/fetch/multipart. The vault swig session role pays;
      // the facilitator co-signs. No custody.
      if (multipart && typeof multipart === 'object') {
        const requestedMethod = (method || 'POST').toUpperCase();
        if (requestedMethod !== 'POST' && requestedMethod !== 'PUT') {
          return withPurchaseReceipt(normalizeAnonVaultFetchResponse({
            body: {
              error: 'method_not_supported_for_multipart',
              message: 'Multipart x402 endpoints only accept POST or PUT.',
            },
            httpStatus: 400,
            requestId,
          }).response);
        }
        let loadedFiles;
        try {
          loadedFiles = await readMultipartFiles(multipart.files || []);
        } catch (err) {
          return withPurchaseReceipt(normalizeAnonVaultFetchResponse({
            body: {
              error: 'multipart_files_invalid',
              message: err?.message || 'Unable to read multipart files.',
            },
            httpStatus: 400,
            requestId,
          }).response);
        }
        const fd = new FormData();
        // Session mode (money-path part 3): spend authenticates against this
        // session's live binding; the handle is only a cross-check.
        if (paySessionId) fd.append('mcp_session_id', paySessionId);
        fd.append('user_handle', user_handle);
        fd.append('url', url);
        fd.append('method', requestedMethod);
        fd.append('requestId', requestId);
        fd.append('maxAmountAtomic', maxAmountAtomic);
        if (validatedPurchase) {
          fd.append('purchase', JSON.stringify(purchase));
        }
        const extraFields = (multipart.fields && typeof multipart.fields === 'object') ? multipart.fields : {};
        for (const [k, v] of Object.entries(extraFields)) {
          if (MCP_MULTIPART_CONTROL_KEYS.has(k)) continue;
          fd.append(k, typeof v === 'string' ? v : JSON.stringify(v));
        }
        for (const f of loadedFiles) {
          fd.append(f.fieldName, new Blob([new Uint8Array(f.data)], { type: f.mimeType }), f.filename);
        }
        const anonRes = await fetchInternalApi('/v2/pay/anon/x402/fetch/multipart', {
          method: 'POST',
          body: fd,
          signal: AbortSignal.timeout(120000),
        });
        const anonBody = await anonRes.json().catch(() => null);
        const anonRoundtripMs = Date.now() - anonStart;
        const normalized = normalizeAnonVaultFetchResponse({
          body: anonBody,
          httpStatus: anonRes.status,
          roundtripMs: anonRoundtripMs,
          requestId,
        });
        // A rejected or uncertain dispatched payment must never be transformed
        // into a retry-bearing tab offer.
        if (normalized.dispatched && !normalized.succeeded) {
          return withPurchaseReceipt(
            normalized.response,
            anonBody?.purchaseReceipt,
          );
        }
        return withPurchaseReceipt(applyRailTabOffer({
          legacy: normalized.response,
          anonBody,
          tabEnabled,
          succeeded: normalized.succeeded,
          call: offerCall,
        }), anonBody?.purchaseReceipt);
      }

      // JSON branch — original /v2/pay/anon/x402/fetch.
      const anonRes = await fetchInternalApi(OPEN_X402_INTENT_API_PATHS.fetch, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          // Session mode: spend authenticates against this session's live
          // binding; the handle is only a cross-check.
          ...(paySessionId ? { mcp_session_id: paySessionId } : {}),
          user_handle,
          url,
          method: method || 'GET',
          body: body ?? null,
          requestId,
          maxAmountAtomic,
          ...(validatedPurchase
            ? {
                purchase,
              }
            : {}),
        }),
        // Must exceed dexter-api's 60s paid-retry window: a shorter client
        // timeout abandons mid-settlement and the retry double-spends.
        signal: AbortSignal.timeout(70000),
      });
      const anonBody = await anonRes.json().catch(() => null);
      const anonRoundtripMs = Date.now() - anonStart;
      const normalized = normalizeAnonVaultFetchResponse({
        body: anonBody,
        httpStatus: anonRes.status,
        roundtripMs: anonRoundtripMs,
        requestId,
      });
      if (normalized.dispatched && !normalized.succeeded) {
        return withPurchaseReceipt(
          normalized.response,
          anonBody?.purchaseReceipt,
        );
      }
      return withPurchaseReceipt(applyRailTabOffer({
        legacy: normalized.response,
        anonBody,
        tabEnabled,
        succeeded: normalized.succeeded,
        call: offerCall,
      }), anonBody?.purchaseReceipt);
    } catch (err) {
      console.warn(`[x402_fetch] vault paid call failed (${safeErrorLabel(err)})`);
      // Network/timeout talking to the vault path. FAIL CLOSED — never leak
      // into a custodial charge or pretend the known wallet needs reconnecting.
      // The payment may be ambiguous, so the response exposes no automatic
      // retry instruction.
      return withPurchaseReceipt(buildVaultPaymentTransportError(requestId));
    }
  }
  if (bindingLookupFailed) {
    return withPurchaseReceipt(buildVaultReadError());
  }
  // No handle resolved — this session has no passkey vault bound. Route the
  // caller through the host-native OAuth connection. Do not mint a vpair or
  // ask the user to replace the stable MCP URL with a personalized one.
  if (sessionIdForAnon) {
    return withPurchaseReceipt(buildVaultAuthenticationRequired({
      tool: 'x402_fetch',
      reason: 'no_vault_bound',
      retry: {
        tool: 'x402_fetch',
        url,
        method: method || 'GET',
        body: body ?? null,
        maxAmountAtomic,
        ...(purchase ? { purchase } : {}),
      },
    }));
  }

  const fetchOpts = { method: method || 'GET', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000) };
  if (body && method && method.toUpperCase() !== 'GET') {
    fetchOpts.body = typeof body === 'string' ? body : JSON.stringify(body);
  }

  const probeRes = await fetchPublicExternalUrl(url, fetchOpts);

  if (probeRes.status !== 402) {
    const ct = probeRes.headers.get('content-type') || '';
    let data;
    if (ct.includes('json')) { try { data = await probeRes.json(); } catch { data = await probeRes.text(); } }
    else { data = await probeRes.text(); }
    return withPurchaseReceipt({ status: probeRes.status, data });
  }

  let body402 = null;
  try { body402 = await probeRes.json(); } catch { try { body402 = await probeRes.text(); } catch {} }

  const accepts = body402?.accepts;
  const requirements = accepts && Array.isArray(accepts)
    ? { accepts, x402Version: body402.x402Version ?? 2, resource: body402.resource }
    : null;

  // This is a 402 reached without a bound vault. Preserve the checked price
  // and original call, then ask the host to run the native vault OAuth flow.
  return withPurchaseReceipt(buildVaultAuthenticationRequired({
    tool: 'x402_fetch',
    retry: {
      tool: 'x402_fetch',
      url,
      method: method || 'GET',
      body: body ?? null,
      maxAmountAtomic,
      ...(purchase ? { purchase } : {}),
    },
    requirements,
    merchantSettlement: buildMerchantSettlement(requirements),
    reason: 'no_vault_bound',
  }));
}

// x402_check and x402_access share this exact classification path. Each call
// reaches the provider at most once, including non-GET SIWX requests.
async function runCanonicalX402Check(args, session) {
  let result;
  const checkRequestId = session.authenticated && session.sessionId ? randomUUID() : undefined;
  if (checkRequestId) {
    let checked;
    try {
      checked = await callOpenX402IntentApi('check', {
      sessionId: session.sessionId,
      requestId: checkRequestId,
      ...(args.mcp ? { mcp: args.mcp } : {
        ...(args.url ? { url: args.url } : { resourceId: args.resourceId }),
        method: args.method || 'GET',
        ...(Object.prototype.hasOwnProperty.call(args, 'body') ? { body: args.body } : {}),
      }),
    });
    } catch {
      // The API may already have recorded or sent this check. The handle only
      // permits a read of that record; never repeat the provider probe here.
      checked = { httpStatus: 503, data: {
        ok: false, status: 'check_ambiguous', error: 'purchase_check_outcome_unknown',
        retryable: false, checkRequestId,
      } };
    }
    result = { ...checked.data, httpStatus: checked.httpStatus };

  } else {
    if (args.mcp || args.resourceId) {
      throw new Error('governed_check_requires_authenticated_session');
    }
    result = await checkEndpointPricing({
      url: args.url,
      method: args.method || 'GET',
      ...(Object.prototype.hasOwnProperty.call(args, 'body')
        ? { sampleInputBody: args.body }
        : {}),
    });
  }
  if (result?.inputSchema) result.inputSchema = unwrapEnvelopeSchema(result.inputSchema);

  const apiBase = API_BASE_FALLBACK;
  let enrichment = null;
  let enrichmentSource = args.resourceId
    ? 'server_resolved_resource'
    : 'unavailable';
  if (args.url) {
    try {
      const enrichUrl = `${apiBase}/api/x402/resource?url=${encodeURIComponent(args.url)}&history=3&full_previews=1`;
      const enrichRes = await fetch(enrichUrl, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(2000),
      });
      if (enrichRes.ok) {
        const enrichmentBody = await enrichRes.json();
        if (enrichmentBody?.ok && enrichmentBody?.found) {
          enrichment = {
            resource: enrichmentBody.resource,
            history: enrichmentBody.history,
          };
          enrichmentSource = 'live_db';
        } else {
          enrichmentSource = 'not_found';
        }
      } else {
        enrichmentSource = `http_${enrichRes.status}`;
      }
    } catch (enrichErr) {
      enrichmentSource = `error:${enrichErr?.name || 'unknown'}`;
    }
  }

  const modelResult = buildHostedCheckModelResult({
    checkResult: result,
    checkRequestId,
    url: args.url,
    resourceId: args.resourceId,
    mcp: args.mcp,
    method:
      result?.checkedRequest?.method
      ?? result?.resolvedMethod
      ?? args.method
      ?? 'GET',
    rawBody: args.body,
    rawBodyProvided: Object.prototype.hasOwnProperty.call(args, 'body'),
    enrichment,
    enrichmentSource,
  });
  if (!args.mcp && session.authenticated && session.sessionId) {
    legacyIntentBridge.recordCheck({
      identity: oauthVaultIdentityOf(sessionMeta.get(session.sessionId)),
      sessionId: session.sessionId,
      modelResult,
    });
  }
  return modelResult;
}

// ─── Tool: dexter_wallet ─────────────────────────────────────────────────────

const SOLANA_MAINNET_CAIP2 = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';

/**
 * dexter_wallet is the non-custodial vault dashboard.
 *
 * This used to mint a Dexter-held server-side keypair on call (the "OpenDexter
 * session" model) and return its address as a "send USDC here" target. That was
 * the last custodial surface on the remote MCP URL; it's gone.
 *
 * Now: read-only vault status. If the MCP session is bound to a passkey vault,
 * return the swig address + USDC balance + chain breakdown. If not, return the
 * host-native OAuth challenge used by wallet and payment tools. The passkey
 * ceremony is part of that authorization transaction; this tool never mints a
 * legacy pairing URL.
 *
 * EVM goes honestly null. The vault is Solana-only today; surfacing a
 * Dexter-held EVM address would be exactly the custodial pattern we're
 * removing. When EVM-vault parity ships (see strategy doc in dexter-api), this
 * tool starts returning a real evmAddress again.
 *
 * Multi-chain widget shape preserved: chainBalances keys all 6 chains, but the
 * non-Solana ones report zero with available='0'. That keeps the widget
 * rendering rather than crashing on a missing key.
 */
// ─── Dextercard-in-wallet (board #94/#95) ───────────────────────────────────
// The wallet payload carries a small read-only card summary; reveal/freeze
// ride widget-frame-only HTTP endpoints authed by a short-TTL token delivered
// via _meta (the sessionToken side-channel pattern — the model never sees it).
// No card tools involved.
const CARD_API_BASE = API_BASE_FALLBACK;
const CARD_HMAC_SECRET = (process.env.INTERNAL_DEXTERCARD_HMAC_SECRET || '').trim();

function fetchCardInternal(url, options) {
  const parsed = new URL(url);
  if (parsed.origin !== CARD_API_BASE) {
    throw new TypeError('card_internal_origin_mismatch');
  }
  return fetchInternalApi(`${parsed.pathname}${parsed.search}`, options, {
    origin: CARD_API_BASE,
  });
}

// Card operations for a session's dextercard-scope binding, or null. Unlike
// the card tools' adapter this NEVER mints a pairing — an unbound session
// simply reads as "no card"; the wallet render is never interrupted by auth.
function cardOpsForSession(sessionId) {
  if (!sessionId || !CARD_HMAC_SECRET) return null;
  const binding = getUserBinding(sessionId);
  if (!binding) return null;
  return createRemoteCardOperations({
    baseUrl: CARD_API_BASE,
    userId: binding.userId,
    hmacSecret: CARD_HMAC_SECRET,
    fetchImpl: fetchCardInternal,
  });
}

async function readCardSummary(sessionId) {
  try {
    const ops = cardOpsForSession(sessionId);
    if (!ops) return { status: 'none' };
    // Bounded: a slow card carrier must never hang the wallet dashboard
    // (same lesson as the bounded /state money read).
    const card = await Promise.race([
      ops.cardRetrieve(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('card_read_timeout')), 2500)),
    ]);
    const status = String(card?.status || '').toLowerCase();
    return {
      status: status === 'frozen' ? 'frozen' : 'active',
      last4: typeof card?.last4 === 'string' && card.last4 ? card.last4 : null,
      expiry: typeof card?.expiry === 'string' && card.expiry ? card.expiry : null,
    };
  } catch {
    // No card account, carrier down, or timeout — all render as "no card".
    return { status: 'none' };
  }
}

// token -> { sessionId, exp }. Minted per wallet render, redeemed by the
// /widget/card/* HTTP endpoints.
const widgetCardTokens = new Map();
const WIDGET_CARD_TOKEN_TTL_MS = 10 * 60 * 1000;
function mintWidgetCardToken(sessionId) {
  for (const [t, rec] of widgetCardTokens) {
    if (rec.exp < Date.now()) widgetCardTokens.delete(t);
  }
  const token = randomBytes(24).toString('base64url');
  widgetCardTokens.set(token, { sessionId, exp: Date.now() + WIDGET_CARD_TOKEN_TTL_MS });
  return token;
}
function redeemWidgetCardToken(token) {
  const rec = typeof token === 'string' ? widgetCardTokens.get(token) : null;
  if (!rec || rec.exp < Date.now()) return null;
  return rec.sessionId;
}

// Wallet-refresh tokens: same _meta side-channel pattern as the card token,
// wallet-scoped. The widget polls /widget/wallet/refresh while visible so a
// landing deposit moves the headline without a tool re-call (board #95 punch).
const widgetWalletTokens = new Map();
const WIDGET_WALLET_TOKEN_TTL_MS = 30 * 60 * 1000;
function mintWidgetWalletToken(sessionId) {
  for (const [t, rec] of widgetWalletTokens) {
    if (rec.exp < Date.now()) widgetWalletTokens.delete(t);
  }
  const token = randomBytes(24).toString('base64url');
  widgetWalletTokens.set(token, { sessionId, exp: Date.now() + WIDGET_WALLET_TOKEN_TTL_MS });
  return token;
}
function redeemWidgetWalletToken(token) {
  const rec = typeof token === 'string' ? widgetWalletTokens.get(token) : null;
  if (!rec || rec.exp < Date.now()) return null;
  return rec.sessionId;
}

// rid -> { url, exp }. The carrier's reveal URL is PCI-safe and single-use;
// we stream it through THIS origin exactly once so the frozen widget CSP
// never has to name the carrier's image host. Short window: the widget
// fetches the image immediately after minting.
const revealImageIds = new Map();
function mintRevealImageId(url) {
  for (const [k, rec] of revealImageIds) {
    if (rec.exp < Date.now()) revealImageIds.delete(k);
  }
  const rid = randomBytes(18).toString('base64url');
  revealImageIds.set(rid, { url, exp: Date.now() + 60 * 1000 });
  return rid;
}

// ─── Live earning rate for the composition legend ───────────────────────────
// The same attested number the dexter.cash wallet shows (GET /api/yield/rate).
// Cached 5 min; PRESENTED only while the attestation is fresh (15 min,
// mirroring dexter-fe yieldFeed RATE_FRESH_MS) — a stale keeper drops the %
// from the legend rather than showing a dead number.
const YIELD_RATE_CACHE_MS = 5 * 60 * 1000;
const YIELD_RATE_FRESH_MS = 15 * 60 * 1000;
let yieldRateCache = { readAt: 0, bps: null, attestedAt: null };
async function readEarningRatePct() {
  try {
    if (Date.now() - yieldRateCache.readAt > YIELD_RATE_CACHE_MS) {
      const res = await fetchInternalApi(
        '/api/yield/rate',
        { signal: AbortSignal.timeout(2500) },
      );
      const body = res.ok ? await res.json() : null;
      yieldRateCache = {
        readAt: Date.now(),
        bps: Number.isFinite(body?.snapshot?.currentRateBps) ? body.snapshot.currentRateBps : null,
        attestedAt: typeof body?.snapshot?.attestedAt === 'string' ? body.snapshot.attestedAt : null,
      };
    }
    const attestedMs = yieldRateCache.attestedAt ? Date.parse(yieldRateCache.attestedAt) : NaN;
    if (!Number.isFinite(yieldRateCache.bps)) return null;
    if (Number.isNaN(attestedMs) || Date.now() - attestedMs > YIELD_RATE_FRESH_MS) return null;
    return yieldRateCache.bps / 100;
  } catch {
    return null;
  }
}

// The manage page is ACCOUNT FRONT END's /account/agents/{connectionId}; it
// stays null until that page is live, so no link ever points at a page that
// cannot revoke.
function accountRailSessionId(extra) {
  const sessionId = extra ? extractMcpSessionId(extra) : null;
  const meta = sessionId ? sessionMeta.get(sessionId) : null;
  return sessionId && (agentConnectionOf(meta) || oauthRailOf(meta) === OAUTH_RAIL_ACCOUNT) ? sessionId : null;
}

async function accountWalletResult(sessionId) {
  const runtimeAuthority = await fetchAccountAuthority({
    sessionId,
    secret: GOVERNED_AGENT_ACTIONS_HMAC_SECRET,
    timeoutMs: 5000,
  });
  const message = runtimeAuthority.status === 'active'
    ? 'This agent has an active Dexter Account permission. Its limits are in runtimeAuthority; amounts are atomic units of runtimeAuthority.asset.'
    : runtimeAuthority.status === 'not-connected'
      ? 'This session is not connected to a Dexter Account permission yet. The next paid check returns the approval link.'
      : runtimeAuthority.status === 'inactive'
        ? 'This agent\'s Dexter Account permission cannot pay right now; runtimeAuthority.reasons says why. The next paid check returns the approval link when the owner needs to act.'
        : 'The Dexter Account permission could not be read just now. Nothing about it is assumed; try again.';
  return { ok: runtimeAuthority.status !== 'unavailable', mode: 'account', runtimeAuthority, message };
}

async function x402Wallet(args, extra) {
  // Identity = the MCP session's live vault binding, resolved server-side.
  // The old x-dexter-user-handle PHONE PATH is RETIRED (money-path ruling: a
  // raw handle is a lookup key, never a bearer credential). dexter-phone
  // re-onboards via durable link tokens (x-dexter-link-token) — a token-bound
  // session resolves here through the normal binding lookup like any other.
  const sessionId = extra ? extractMcpSessionId(extra) : null;

  let state = null;
  let stateReadFailed = false;
  if (sessionId) {
    try {
      // money:true — the dashboard reports the full picture (cash + open
      // credit + earning), the same composition the dexter.cash wallet
      // headline shows. Pay paths skip it; only the dashboard pays the reads.
      state = await fetchVaultStateBySession(sessionId, { money: true });
    } catch (err) {
      // The /state HTTP call itself errored (network / 5xx). This is NOT a
      // clean "not enrolled" — that comes back 200 with a status. Remember it
      // so a transient read failure never gets mistaken for a missing wallet.
      stateReadFailed = true;
      console.warn(`[dexter_wallet] /state read failed (${safeErrorLabel(err)})`);
    }
  }
  if (state?.status === 'ready' && state.vault && sessionId) {
    markSessionVaultBound(sessionId);
  }

  // No identity at all — no session id to resolve a binding from.
  if (!state && !sessionId) {
    return buildVaultAuthenticationRequired({
      tool: 'dexter_wallet',
      reason: 'no_mcp_session',
    });
  }

  // The /state read errored. Before assuming "no wallet", ask the durable
  // binding table whether this session is bound to a vault. A bound user whose
  // state we merely couldn't read HAS a wallet (and funds) — routing them to
  // an auth/setup funnel or showing a $0 card is the exact incident we're killing.
  // Only a session the binding table confirms is NOT bound falls through to the
  // host challenge below. If that second lookup also fails, binding truth stays
  // unknown and we return a read error rather than inventing either state.
  let binding = null;
  if (stateReadFailed && sessionId) {
    binding = await checkSessionVaultBinding(sessionId);
    if (binding.bound) {
      markSessionVaultBound(sessionId);
      return buildVaultReadError({ userBound: true });
    }
    if (!binding.ok) {
      return buildVaultReadError();
    }
    clearSessionVaultBinding(sessionId);
  }

  // Vault not ready (not enrolled, awaiting ceremony, or provisioning) →
  // authorize through the host. Do not create another vpair: a new pending
  // pairing can shadow the completed binding and strand the active chat.
  if (!state || state.status !== 'ready' || !state.vault) {
    if (!binding && sessionId) {
      binding = await checkSessionVaultBinding(sessionId);
      if (!binding.ok) return buildVaultReadError();
      if (binding.bound) markSessionVaultBound(sessionId);
      else clearSessionVaultBinding(sessionId);
    }
    return buildVaultAuthenticationRequired({
      tool: 'dexter_wallet',
      reason: vaultAuthenticationReason({
        bindingConfirmed: binding?.bound === true,
        vaultStatus: state?.status,
      }),
    });
  }

  // Vault is ready. Check activation state (counterfactual — Swig not yet deployed).
  // isActivated===false means the vault is initialized but the Swig hasn't been
  // deployed yet. The user must go to dexter.cash/wallet and tap any action to activate.
  const isActivated = state.vault.isActivated !== false; // undefined (legacy) → treat as active
  if (!isActivated) {
    // NEVER fall back to swigAddress (the Swig CONFIG PDA — it cannot own a USDC
    // ATA, so funds sent there strand). dexter-api emits null for an undeployed
    // swig by design; honor that fail-safe rather than show a fund-losing address.
    const receiveAddress = getVaultReceiveAddress(state.vault);
    const onchainPending = state.onchain || null;
    const pendingUsdcAtomic = String(onchainPending?.usdcAtomic ?? '0');
    const pendingUsdc = Number(pendingUsdcAtomic) / 1e6;
    return {
      mode: 'vault_not_activated',
      paySource: 'anon_vault',
      vault_status: 'initialized_not_active',
      user_bound: true,
      address: receiveAddress,
      solanaAddress: receiveAddress,
      evmAddress: null,
      network: 'solana',
      networkName: 'Solana',
      balances: {
        usdc: pendingUsdc,
        fundedAtomic: pendingUsdcAtomic,
        spentAtomic: '0',
        availableAtomic: pendingUsdcAtomic,
      },
      vault: {
        vaultPda: state.vault.vaultPda,
        swigAddress: state.vault.swigAddress,
        receiveAddress,
        isActivated: false,
      },
      activate_url: 'https://dexter.cash/wallet',
      // Retry the WALLET check after activation — this branch is inside
      // x402Wallet, which has no url/method/body in scope (referencing them
      // threw a ReferenceError that swallowed this whole payload and cost
      // every not-activated user the Activate CTA; found in the Jul 23
      // renderer autopsy, board #94/#95).
      retry: { tool: 'dexter_wallet' },
      // Ground truth (census-verified Jul 24, board #97): deposits to an
      // undeployed wallet WORK — the sender's transfer creates the USDC
      // token account at the receive address, which is valid from birth.
      // "Activation" is the one-tap Swig deployment that happens on the
      // first SIGNING action (withdraw/pay) and needs a $1+ balance.
      message:
        pendingUsdc > 0
          ? `You have $${pendingUsdc.toFixed(2)} USDC in your wallet. To spend it, finish setup at dexter.cash/wallet — ` +
            'one tap of the passkey you already created (any action, e.g. withdraw or pay, completes it).'
          : receiveAddress
            ? `Your wallet is ready to receive: send USDC on Solana to ${receiveAddress}. ` +
              'Once it holds at least $1, one passkey tap at dexter.cash/wallet (any action) finishes setup and payments unlock.'
            : 'Your wallet is set up to receive deposits, but the deposit address could not be read just now — try again in a moment.',
      instructions:
        'The wallet exists and CAN receive deposits right now — the deposit address is valid from birth; the sender\'s ' +
        'transfer creates the token account. Spending is what needs the one-time setup tap: after the wallet holds $1+, ' +
        'any action at dexter.cash/wallet (withdraw, pay) completes it with one passkey tap, then x402_fetch works normally.',
      tip: receiveAddress
        ? `Deposits work now (send USDC on Solana to ${receiveAddress}). First spend needs one passkey tap at dexter.cash/wallet.`
        : 'Deposits work once the address loads; first spend needs one passkey tap at dexter.cash/wallet.',
    };
  }

  // Vault is ready + activated. Build the read-only dashboard.
  const swigAddress = state.vault.swigAddress;
  // The receive address is the ATA owner and the only valid public deposit
  // target. Never substitute the Swig config PDA when it is absent.
  const receiveAddress = getVaultReceiveAddress(state.vault);
  // Start optional widget reads as soon as the verified wallet address exists.
  // They run concurrently with money composition below; portfolio has a finite
  // 20s deadline for wallet resolution and holdings. Purchase targets use the
  // separate paged portfolio read. This optional wallet read still
  // degrades to unavailable if that complete read cannot finish in time.
  const portfolioPromise = fetchSessionPortfolio({
    apiBase: API_BASE_FALLBACK,
    sessionId,
    expectedWalletAddress: receiveAddress,
    secret: INTERNAL_HMAC_SECRET,
    includeActionTargets: false,
  });
  const cardSummaryPromise = readCardSummary(sessionId);
  const activityPromise = fetchSessionActivity({
    apiBase: API_BASE_FALLBACK, sessionId, expectedWalletAddress: receiveAddress,
    secret: INTERNAL_HMAC_SECRET, limit: args?.activityLimit ?? 25,
    cursor: args?.activityCursor,
  });
  const onchain = state.onchain || null;
  const usdcAtomic = String(onchain?.usdcAtomic ?? '0');
  const usdcAvailable = Number(usdcAtomic) / 1e6;
  const ataExists = Boolean(onchain?.usdcAtaExists);
  const pendingVoucherCount = onchain?.pendingVoucherCount ?? 0;
  const withdrawalBlocked = Boolean(onchain?.withdrawalBlocked);

  // chainBalances keys every supported chain so the widget doesn't have to
  // special-case Solana. Non-Solana chains honestly report zero — the vault
  // is Solana-only today, and we're not pretending otherwise. EVM-parity
  // tracked in dexter-api/2026-05-30-opendexter-two-distributions-and-evm-parity.md
  const chainBalances = {
    [SOLANA_MAINNET_CAIP2]: { available: usdcAtomic, name: 'Solana', tier: 'first' },
    'eip155:8453': { available: '0', name: 'Base', tier: 'first' },
    'eip155:137': { available: '0', name: 'Polygon', tier: 'second' },
    'eip155:42161': { available: '0', name: 'Arbitrum', tier: 'second' },
    'eip155:10': { available: '0', name: 'Optimism', tier: 'second' },
    'eip155:43114': { available: '0', name: 'Avalanche', tier: 'second' },
  };

  // Money composition (state.money rides ?money=1): cash, a read-only credit
  // capacity snapshot, and carry position. A wallet read can report account
  // capacity; it cannot prove that a particular seller request is eligible to
  // use credit. Only the exact checked purchase intent can establish that.
  const money = state.money || null;
  const reportedCreditReadStatus = ['available', 'not_open', 'unavailable'].includes(
    money?.creditReadStatus,
  )
    ? money.creditReadStatus
    : null;
  // Older API releases did not publish creditReadStatus. Preserve their
  // numeric snapshot without relabelling it as execution readiness.
  const creditReadStatus = reportedCreditReadStatus
    ?? (money?.creditCapAtomic != null ? 'available' : 'unavailable');
  const creditReadStatusSource = reportedCreditReadStatus ? 'reported' : 'legacy_fields';
  const lineOpen = creditReadStatus === 'available'
    && money?.creditCapAtomic != null
    && Number(money.creditCapAtomic) > 0;
  const creditAvailableAtomic = lineOpen && money?.creditAvailableAtomic != null
    ? String(money.creditAvailableAtomic)
    : null;
  const creditAvailUsd = creditAvailableAtomic
    ? Number(creditAvailableAtomic) / 1e6
    : 0;
  const creditCapacityReported = creditAvailUsd > 0;
  const isEarning = Boolean(money?.isEarning);
  const accountCapacityUsd = usdcAvailable + creditAvailUsd;
  const spendingPower = money
    ? {
        totalUsd: Number(accountCapacityUsd.toFixed(6)),
        cashAtomic: usdcAtomic,
        creditAvailableAtomic,
        note: lineOpen
          ? 'Account capacity is cash plus reported open credit. This wallet read does not prove that credit can fund a particular endpoint; use the exact checked intent to determine execution readiness.'
          : creditReadStatus === 'not_open'
            ? 'No credit line is open; reported account capacity equals cash.'
            : 'Credit capacity could not be read; reported account capacity includes cash only and payment readiness remains unknown.',
      }
    : null;
  const credit = money
    ? {
        readStatus: creditReadStatus,
        readStatusSource: creditReadStatusSource,
        denomination: creditReadStatus === 'available'
          ? (money.creditDenomination ?? null)
          : null,
        capAtomic: creditReadStatus === 'available' ? money.creditCapAtomic : null,
        borrowedAtomic: creditReadStatus === 'available' ? money.creditBorrowedAtomic : null,
        availableAtomic: creditAvailableAtomic,
        hardLimitAtomic: creditReadStatus === 'available' ? (money.creditHardLimitAtomic ?? null) : null,
        totalOwedAtomic: creditReadStatus === 'available' ? (money.creditTotalOwedAtomic ?? null) : null,
        velocityRemainingAtomic: creditReadStatus === 'available'
          ? (money.creditVelocityRemainingAtomic ?? null)
          : null,
        sharedHeadroomAtomic: creditReadStatus === 'available'
          ? (money.creditSharedHeadroomAtomic ?? null)
          : null,
        pathFrozen: creditReadStatus === 'available' ? (money.creditPathFrozen ?? null) : null,
        graphPaused: creditReadStatus === 'available' ? (money.creditGraphPaused ?? null) : null,
      }
    : null;
  const paymentReadiness = usdcAvailable > 0
    ? {
        status: 'cash_available',
        cashAvailable: true,
        creditReadStatus,
        creditCapacityReported,
        exactIntentCheckRequired: true,
        note: 'Cash is available. The exact checked intent and approved ceiling still determine whether a purchase may execute.',
      }
    : creditCapacityReported
      ? {
          status: 'credit_capacity_reported',
          cashAvailable: false,
          creditReadStatus,
          creditCapacityReported: true,
          exactIntentCheckRequired: true,
          note: 'Credit capacity is reported, but this wallet read does not prove endpoint eligibility. Check the exact intent before asking the user to fund or promising execution.',
        }
      : creditReadStatus === 'unavailable'
        ? {
            status: 'unknown',
            cashAvailable: false,
            creditReadStatus,
            creditCapacityReported: false,
            exactIntentCheckRequired: true,
            note: 'Cash is empty and credit could not be read. Payment readiness is unknown; do not infer that a deposit is required.',
          }
        : {
            status: 'funding_required',
            cashAvailable: false,
            creditReadStatus,
            creditCapacityReported: false,
            exactIntentCheckRequired: true,
            note: 'No cash or reported open credit is available. A deposit is required for a paid intent unless its live check reports another eligible source.',
          };
  const earningRatePromise = money
    ? readEarningRatePct()
    : Promise.resolve(null);

  // Read-only card summary + session-bound asset inventory. Portfolio
  // identity comes only from the MCP transport session and is re-resolved by
  // dexter-api through the live durable binding; no handle or wallet address
  // can be supplied through tool arguments. Exact wallet equality is checked
  // before the snapshot reaches the widget.
  const [cardSummary, portfolio, activityPage, earningRatePct] = await Promise.all([
    cardSummaryPromise,
    portfolioPromise,
    activityPromise,
    earningRatePromise,
  ]);
  const earning = money
    ? { isEarning, baseAtomic: money.earnBaseAtomic, ratePct: earningRatePct }
    : null;

  // Personhood: the vault's on-chain World ID weld. Drives the widget's
  // verified mark / verify invite (board #95 punch — Branch priority).
  const personhood = { verified: Boolean(onchain?.isVerified) };

  let tip;
  if (paymentReadiness.status === 'credit_capacity_reported') {
    tip = `$${creditAvailUsd.toFixed(2)} of credit capacity is reported and cash is $0.00. Whether a purchase can use it is decided only for the exact checked intent. Do not request a deposit or promise credit execution from this wallet read alone.`;
  } else if (paymentReadiness.status === 'unknown') {
    tip = 'Cash is $0.00 and credit could not be read, so payment readiness is unknown. Retry the read or inspect the exact intent; do not tell the user to fund based only on this result.';
  } else if (paymentReadiness.status === 'funding_required') {
    // NOTE: a missing USDC token account does NOT block deposits — the
    // sender's transfer creates it (census-verified Jul 24, board #97).
    // Only give deposit instructions when the actual receive address is
    // present; state/config addresses are never fallbacks.
    tip = receiveAddress
      ? `Send USDC on Solana to ${receiveAddress} to fund your wallet. Then I can pay for x402 APIs.`
      : 'Your wallet is ready, but the Solana receive address could not be read. Do not send funds to a vault or Swig state address; try again in a moment.';
  } else if (withdrawalBlocked) {
    tip = `Wallet is funded ($${usdcAvailable.toFixed(2)} USDC available). ${pendingVoucherCount} open tab(s); withdrawal is gated until they settle.`;
  } else if (lineOpen) {
    tip = `Account capacity $${accountCapacityUsd.toFixed(2)}: $${usdcAvailable.toFixed(2)} cash plus $${creditAvailUsd.toFixed(2)} reported open credit. ${isEarning ? 'Cash is earning.' : 'Cash is idle (can earn at dexter.cash/wallet).'} The exact checked intent determines whether credit is eligible.`;
  } else {
    tip = `Wallet is funded ($${usdcAvailable.toFixed(2)} USDC available). ${isEarning ? 'Balance is earning.' : ''} Use x402_fetch to call paid APIs.`;
  }

  return {
    // A missing USDC token account never gates deposits. Empty cash also does
    // not imply funding is required when credit exists or its read failed.
    mode: paymentReadiness.status === 'cash_available'
      ? 'vault_ready'
      : paymentReadiness.status === 'credit_capacity_reported'
        ? 'vault_credit_available'
        : paymentReadiness.status === 'unknown'
          ? 'vault_readiness_unknown'
          : 'vault_funding_required',
    paySource: 'anon_vault',
    vault_status: 'ready',
    user_bound: true,
    activityPage,
    activityReadStatus: activityPage ? activityPage.coverage.state : 'unavailable',
    card: cardSummary,
    // The full portfolio contains issuer-controlled display metadata. Keep it
    // widget-only; the registration strips this private field into _meta.
    _portfolio: portfolio,
    // The model sees only bounded numeric facts, never names, symbols, URLs,
    // issuer strings, registry labels, or capability reasons.
    portfolioSummary: numericPortfolioSummary(portfolio),
    personhood,
    _cardToken: cardSummary.status !== 'none' && sessionId ? mintWidgetCardToken(sessionId) : undefined,
    _walletToken: sessionId ? mintWidgetWalletToken(sessionId) : undefined,
    // Canonical wallet payload — same field names ChatGPT widgets already
    // consume from the legacy session shape, so the widget keeps rendering
    // without a schema change. EVM is honestly null.
    // Use receiveAddress (wallet-address PDA) as the primary address for deposits.
    address: receiveAddress,
    solanaAddress: receiveAddress,
    evmAddress: null,
    network: 'solana',
    networkName: 'Solana',
    chainBalances,
    balances: {
      usdc: usdcAvailable,
      fundedAtomic: usdcAtomic,
      spentAtomic: '0',
      availableAtomic: usdcAtomic,
    },
    spendingPower,
    credit,
    paymentReadiness,
    earning,
    vault: {
      vaultPda: state.vault.vaultPda,
      swigAddress,
      receiveAddress,
      pendingVoucherCount,
      withdrawalBlocked,
      usdcAtaExists: ataExists,
    },
    tip,
  };
}

function buildPortfolioReadError({ userBound = true, readError } = {}) {
  if (readError === 'portfolio_read_unavailable') {
    return { ...buildPortfolioReadError({ userBound }), readError };
  }
  if (readError) {
    const messages = {
      portfolio_query_invalid: 'Choose a portfolio view and a matching name, mint or continuation.',
      portfolio_snapshot_expired: 'This portfolio observation expired. Request a fresh summary to continue.',
      portfolio_snapshot_too_large: 'The portfolio exceeds the current snapshot capacity. Its holdings and value remain unknown for this read.',
      portfolio_result_budget_exceeded: 'This selection exceeds the response limit. Request a smaller page or one holding.',
      portfolio_read_unavailable: 'Portfolio information is unavailable for this read.',
    };
    return { portfolio_status: 'read_error', mode: 'portfolio_read_error', user_bound: userBound,
      retryable: false, error: 'portfolio_state_read_failed', readError, message: messages[readError] };
  }
  return {
    portfolio_status: 'read_error',
    mode: 'portfolio_read_error',
    user_bound: userBound,
    retryable: true,
    retryAfterMs: 2000,
    error: 'portfolio_state_read_failed',
    message:
      'Current portfolio information could not be read. Keep the original task while retrying this read.',
    continuation: {
      tool: 'dexter_wallet_portfolio',
      retryAfterMs: 2000,
      maxAttempts: 2,
      userActionRequired: false,
    },
  };
}

async function dexterPortfolio(args, extra) {
  const sessionId = extra ? extractMcpSessionId(extra) : null;
  if (!sessionId) {
    return buildVaultAuthenticationRequired({
      tool: 'dexter_wallet_portfolio',
      reason: 'no_mcp_session',
    });
  }

  let state;
  try {
    state = await fetchVaultStateBySession(sessionId, { portfolio: true });
  } catch (err) {
    console.warn(
      `[dexter_wallet_portfolio] /state read failed (${safeErrorLabel(err)})`,
    );
    const binding = await checkSessionVaultBinding(sessionId);
    if (binding.bound) {
      markSessionVaultBound(sessionId);
      return buildPortfolioReadError({ userBound: true });
    }
    if (!binding.ok) return buildPortfolioReadError({ userBound: null });
    clearSessionVaultBinding(sessionId);
    return buildVaultAuthenticationRequired({
      tool: 'dexter_wallet_portfolio',
      reason: vaultAuthenticationReason(),
    });
  }

  if (state?.status !== 'ready' || !state.vault) {
    const binding = await checkSessionVaultBinding(sessionId);
    if (!binding.ok) return buildPortfolioReadError({ userBound: null });
    if (binding.bound) markSessionVaultBound(sessionId);
    else clearSessionVaultBinding(sessionId);
    return buildVaultAuthenticationRequired({
      tool: 'dexter_wallet_portfolio',
      reason: vaultAuthenticationReason({
        bindingConfirmed: binding.bound,
        vaultStatus: state?.status,
      }),
    });
  }
  markSessionVaultBound(sessionId);

  const receiveAddress = getVaultReceiveAddress(state.vault);
  if (!receiveAddress) return buildPortfolioReadError({ userBound: true });
  const parsed = PORTFOLIO_READ_INPUT_SCHEMA.safeParse(args ?? {});
  if (!parsed.success) return buildPortfolioReadError({ readError: 'portfolio_query_invalid' });
  const selected = await fetchSessionPortfolioSelection({
    apiBase: API_BASE_FALLBACK, sessionId, expectedWalletAddress: receiveAddress,
    secret: INTERNAL_HMAC_SECRET, input: parsed.data,
  });
  if (!selected.ok) return buildPortfolioReadError({ readError: selected.error });
  return { ...portfolioReady(selected.portfolio), _portfolioCard: selected.card };
}

async function agentWorkReport(args, extra) {
  const sessionId = extra ? extractMcpSessionId(extra) : null;
  if (!sessionId) {
    const { structuredContent: _authenticationBody, ...challenge } =
      vaultAuthenticationResult(buildVaultAuthenticationRequired({
        tool: AGENT_WORK_REPORT_TOOL_NAME, reason: 'no_mcp_session',
      }));
    return challenge;
  }
  let result;
  try {
    result = await callAgentWorkReportBackend({
      apiBase: API_BASE_FALLBACK,
      secret: GOVERNED_AGENT_ACTIONS_HMAC_SECRET,
      input: args,
      mcpSessionId: sessionId,
      // Each sign-in reports to its own route with the same request and binding.
      rail: accountRailSessionId(extra) ? 'account' : 'vault',
    });
  } catch {
    result = buildAgentWorkReportLocalError({ input: args, code: 'configuration_unavailable' });
  }
  return buildAgentWorkReportModelResult({ input: args, result });
}

async function governedAssetAction(operation, args, extra) {
  const tool = GOVERNED_ASSET_TOOL_NAMES[operation];
  const sessionId = extra ? extractMcpSessionId(extra) : null;
  if (!sessionId) {
    return vaultAuthenticationResult(buildVaultAuthenticationRequired({
      tool,
      reason: 'no_mcp_session',
    }));
  }

  let result;
  try {
    result = await callGovernedAssetBackend({
      apiBase: API_BASE_FALLBACK,
      secret: GOVERNED_AGENT_ACTIONS_HMAC_SECRET,
      operation,
      input: args,
      mcpSessionId: sessionId,
      // A Buy or Sell may name a stock by company or by a held product's asset
      // id; only the API knows which, so every one gets the stock deadline.
      ...(operation === 'execute'
        || (operation === 'prepare'
        && (args?.action === 'buy' || args?.action === 'sell'))
        ? { timeoutMs: 30_000 }
        : {}),
    });
  } catch (err) {
    console.warn(
      `[${tool}] governed backend call failed (${safeErrorLabel(err)})`,
    );
    result = buildGovernedAssetFailure({
      operation,
      input: args,
      code: 'governed_backend_configuration_unavailable',
    });
  }
  return buildGovernedAssetToolResult(result, GOVERNED_ASSET_META[operation]);
}

// Dexter Account sessions: the same governed tools on the Account's routes
// (/api/account/agent), validated against the Account's answers. Each call
// sends exactly one request; a busy Account is returned with its retry
// timing and never retried here.
async function accountGovernedAction(operation, args, extra) {
  const tool = GOVERNED_ASSET_TOOL_NAMES[operation];
  const sessionId = accountRailSessionId(extra);
  let result;
  try {
    result = await callGovernedAssetBackend({
      apiBase: API_BASE_FALLBACK,
      secret: GOVERNED_AGENT_ACTIONS_HMAC_SECRET,
      operation,
      input: args,
      mcpSessionId: sessionId,
      profile: ACCOUNT_AGENT_API_PROFILE,
      normalize: normalizeAccountGovernedResult,
      ...(operation === 'execute' ? { timeoutMs: 30_000 } : {}),
    });
  } catch (err) {
    console.warn(`[${tool}] account governed call failed (${safeErrorLabel(err)})`);
    result = buildAccountGovernedFailure({
      operation,
      input: args,
      code: 'governed_backend_configuration_unavailable',
    });
  }
  return buildAccountGovernedToolResult(result);
}

function isPrimaryToolRequest(extra) {
  return typeof extra?.authInfo?.extra?.primaryRunId === 'string';
}

async function governedTrade(args, extra) {
  if (!isPrimaryToolRequest(extra)) throw new Error('governed_trade_primary_required');
  return callGovernedTradeBackend({
    apiBase: API_BASE_FALLBACK,
    secret: GOVERNED_AGENT_ACTIONS_HMAC_SECRET,
    input: args,
    mcpSessionId: extractMcpSessionId(extra),
    // Transport metadata, never model arguments. The worker must pass the
    // deadline of its whole operation, including authorization and discovery.
    deadlineUnixMs: extra?._meta?.['dexter/operationDeadlineUnixMs'],
    signal: extra.signal,
  });
}

// ─── MCP Server Setup ───────────────────────────────────────────────────────

// ─── Server instructions + skill resources ──────────────────────────────────

// Keep the hosted skill contract self-contained in this release. A sibling
// product/plugin checkout may advertise a different roster or onboarding flow
// and therefore cannot be a runtime source of truth for this MCP server.
const SKILLS_ROOT = (() => {
  try {
    const candidate = join(dirname(fileURLToPath(import.meta.url)),
      'skills');
    readFileSync(join(candidate, 'opendexter', 'SKILL.md'), 'utf-8');
    return candidate;
  } catch {
    return null;
  }
})();

// Upstream routing remains useful, but its hosted failure recipe still
// advertises the retired enroll-link relay. Build through a fail-closed local
// sanitizer and append the authoritative native-OAuth/spend boundary.
const SERVER_INSTRUCTIONS = buildOpenServerInstructions();
const ACCOUNT_SERVER_INSTRUCTIONS = buildOpenServerInstructions({ rail: 'account' });

export function createOpenMcpServer({
  includeResources = true,
  listedToolNames,
  requestCorrelation,
  rail = 'vault',
} = {}) {
  // The session's sign-in is verified and pinned before its server exists, so
  // its instructions describe exactly the tools it lists.
  const instructions = rail === OAUTH_RAIL_ACCOUNT ? ACCOUNT_SERVER_INSTRUCTIONS : SERVER_INSTRUCTIONS;
  assertOpenToolAuthPolicyCoverage(ALL_TOOLS);
  const server = new McpServer({
    name: SERVER_NAME,
    version: OPEN_MCP_VERSION,
  }, {
    instructions,
  });
  requestCorrelation?.observeServer(server.server);
  // Calls are held to the same per-sign-in roster that tools/list shows.
  installOpenToolContracts(server, {
    sessionToolNames: (extra) => openToolNamesForRail(accountRailSessionId(extra) ? OAUTH_RAIL_ACCOUNT : 'vault'),
    // Account sessions register the governed tools with the Account's result contracts.
    rail: rail === OAUTH_RAIL_ACCOUNT ? OAUTH_RAIL_ACCOUNT : 'vault',
  });

  // ─── Self-contained hosted skill-file resources ────────────────────────────

  const SKILL_RESOURCES = [
    { name: 'workflow', uri: 'docs://opendexter/workflow', file: 'opendexter/SKILL.md', description: 'OpenDexter guide for Indexter discovery, access checks, approved fetches, Dexter Wallet, portfolio, and governed actions' },
    { name: 'protocol', uri: 'docs://opendexter/protocol', file: 'x402-protocol/SKILL.md', description: 'x402 v2 protocol specification — payment flow, core types, CAIP-2 networks, error codes, transport layers' },
    { name: 'debugging', uri: 'docs://opendexter/debugging', file: 'x402-debugging/SKILL.md', description: 'x402 payment debugging — facilitator health, error code reference, common issues and fixes' },
  ];

  if (includeResources) {
    for (const res of SKILL_RESOURCES) {
      server.resource(res.name, res.uri, { description: res.description, mimeType: 'text/markdown' }, async () => {
        if (!SKILLS_ROOT) {
          return { contents: [{ uri: res.uri, mimeType: 'text/markdown', text: `Resource unavailable — skills directory not found on this server.` }] };
        }
        try {
          const content = readFileSync(join(SKILLS_ROOT, res.file), 'utf-8');
          return { contents: [{ uri: res.uri, mimeType: 'text/markdown', text: content }] };
        } catch (err) {
          return { contents: [{ uri: res.uri, mimeType: 'text/markdown', text: `Failed to read ${res.file}: ${err?.message}` }] };
        }
      });
    }
  }

  registerOpenTool(server, 'indexter_discover', {
    title: 'Explore Indexter',
    description: 'Browse the featured overview or one provider catalog. Copy overview or endpoint page.nextCursor into cursor; copy Actor cursors into actorCursor separately. Keep provider and page size unchanged on continuation. This reads no wallet data and makes no payment.',
    inputSchema: z.object({
      provider: z.string().trim().min(1).max(255).optional().describe('Provider name or key from the current catalog or user request. Leave unset for the overview.'),
      limit: z.number().int().min(1).max(25).optional().describe('Overview provider page size. Leave unset in provider mode.'),
      capabilityPageSize: z.number().int().min(1).max(24).optional().describe('Endpoint page size for one provider.'),
      cursor: z.string().min(1).max(2048).optional().describe('Opaque page.nextCursor from the same overview or provider endpoint page. Preserve provider and page size; never use an Actor cursor here.'),
      actorPageSize: z.number().int().min(1).max(12).optional().describe('Actor page size for one provider.'),
      actorCursor: z.string().min(1).max(2048).optional().describe('Opaque Actor cursor copied from the current Indexter payload.'),
    }).strict().superRefine((value, context) => {
      if (value.provider && value.limit !== undefined) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['limit'],
          message: 'limit is available only for overview discovery',
        });
      }
      if (!value.provider && value.capabilityPageSize !== undefined) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['capabilityPageSize'],
          message: 'capabilityPageSize requires provider',
        });
      }
      if (!value.provider && value.actorPageSize !== undefined) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['actorPageSize'],
          message: 'actorPageSize requires provider',
        });
      }
      if (!value.provider && value.actorCursor !== undefined) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['actorCursor'],
          message: 'actorCursor requires provider',
        });
      }
    }),
    annotations: { readOnlyHint: true },
    _meta: DISCOVERY_META,
  }, async (args) => {
    const data = await indexterDiscover(args);
    const toToolResult = (payload) => ({
      content: [{
        type: 'text',
        text: payload.ok === true
          ? payload.mode === 'provider'
            ? `Indexter returned ${payload.providers[0]?.catalog?.offeringCounts?.returned ?? 0} offerings for this provider.`
            : `Indexter returned ${payload.providers.length} providers and ${payload.featuredOfferings?.length ?? 0} featured offerings.`
          : payload.message,
      }],
      structuredContent: payload,
      isError: payload.ok !== true,
      _meta: DISCOVERY_META,
    });
    const result = toToolResult(data);
    if (
      completeIndexterToolResultBytes('indexter_discover', result)
      <= INDEXTER_TOOL_RESULT_MAX_JSON_BYTES
    ) return result;

    const fallback = toToolResult(buildIndexterDiscoveryError({
      mode: data.mode === 'provider' ? 'provider' : 'overview',
      requestedProvider: data.mode === 'provider' ? data.requestedProvider : null,
      pageLimit: Number.isSafeInteger(data.page?.limit)
        ? data.page.limit
        : data.mode === 'provider' ? 16 : 8,
      error: 'indexter_discovery_invalid',
      message: 'Indexter returned an inconsistent result, so OpenDexter withheld it.',
    }));
    if (
      completeIndexterToolResultBytes('indexter_discover', fallback)
      <= INDEXTER_TOOL_RESULT_MAX_JSON_BYTES
    ) return fallback;
    throw new RangeError('Indexter discovery metadata exceeds the complete result budget');
  });

  registerOpenTool(server, 'indexter_search', {
    title: 'Indexter Search',
    description: 'Find services for a task, browse a named provider, or explore featured providers. Copy page.nextCursor into overviewCursor for another overview page. Read deferred catalog inputs with contractResourceId and contractMethod. Task constraints stay with task search.',
    inputSchema: z.object({
      query: z.string().max(INDEXTER_MAX_QUERY_CODE_UNITS).optional().describe('A standalone discovery request using the current message and relevant conversation context. Required except for an exact catalog input-contract read.'),
      contractResourceId: z.string().regex(OPEN_INDEXTER_RESOURCE_ID_RE).optional().describe('Copy inputContract.detail.resourceId to retrieve its complete catalog input contract. Supply only this field and contractMethod.'),
      contractMethod: z.enum(['GET', 'POST', 'PUT', 'DELETE']).optional().describe('Exact inputContract.detail.method. This reads the catalog without contacting the seller.'),
      originalQuery: z.string().max(INDEXTER_MAX_QUERY_CODE_UNITS).optional().describe('The exact current user wording when query resolves a contextual follow-up. Preserve it without adding provider instructions.'),
      overviewCursor: z.string().min(1).max(2048).optional().describe('For another overview page, copy page.nextCursor exactly and keep the overview query. This cursor is only for overview providers; omit task filters and endpoint or Actor cursors.'),
      network: z.string().optional().describe('Optional hard seller-network filter ("solana", "base", "ethereum", "polygon", "arbitrum", "optimism", "avalanche", or a CAIP-2 id). Leave this unset for ordinary Dexter discovery so resources reachable through compatible server-side settlement are not removed merely because the wallet is natively on another network. Set it only when the user explicitly requires a seller on that network.'),
      maxPriceUsdc: z.number().finite().nonnegative().optional().describe('Optional hard ceiling, in USDC, for invoking the discovered API. Use this field for an API-call budget; keep product or order budgets in the natural-language query.'),
      minPriceUsdc: z.number().finite().nonnegative().optional().describe('Optional hard floor, in USDC, for invoking the discovered API. When both price fields are set, minPriceUsdc must be less than or equal to maxPriceUsdc.'),
      paidOnly: z.boolean().optional().describe('Require a known primary USDC invocation price above zero.'),
      sortBy: z.enum(['relevance', 'price_asc', 'price_desc']).optional().describe('Order results inside each relevance tier. Strong results remain ahead of related results.'),
      limit: z.number().int().min(1).max(50).optional().describe('Optional legacy task-result limit. Indexter returns at most 12 task results.'),
      unverified: z.boolean().optional().describe('Include unverified resources (default false). Leave unset unless the user explicitly wants to see unverified endpoints.'),
      testnets: z.boolean().optional().describe('Include testnet-only resources (default false). Testnets are excluded by default to keep Indexter results focused on current production services.'),
      rerank: z.boolean().optional().describe('Cross-encoder LLM rerank of top strong results (default true). Set false for deterministic order or lowest-latency path.'),
    }).strict().superRefine((value, context) => {
      const contractRead = value.contractResourceId !== undefined || value.contractMethod !== undefined;
      if (contractRead) {
        if (!value.contractResourceId || !value.contractMethod
          || Object.keys(value).some((key) => !['contractResourceId', 'contractMethod'].includes(key))) {
          context.addIssue({ code: z.ZodIssueCode.custom, message: 'Supply exactly contractResourceId and contractMethod for a catalog input-contract read.' });
        }
        return;
      }
      if (value.query === undefined) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ['query'], message: 'A discovery query is required.' });
        return;
      }
      if (value.overviewCursor === undefined) return;
      const decision = classifyIndexterRequest(value.query, {
        originalQuery: value.originalQuery,
        taskConstraints: hasIndexterTaskConstraints(value),
      });
      if (decision.route !== 'overview' || decision.routingReason === 'input_rejected') {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['overviewCursor'],
          message: 'overviewCursor requires an overview query without task filters. Start a task search without this cursor when the task or constraints change.',
        });
      }
    }),
    annotations: { readOnlyHint: true },
    _meta: SEARCH_META,
  }, async (args, extra) => {
    const taskConstraints = hasIndexterTaskConstraints(args);
    let decision = classifyIndexterRequest(args.query, { originalQuery: args.originalQuery, taskConstraints });
    let taskSearchAttempted = false;
    try {
      return await withIndexterDeadline(async (signal) => {
        if (args.contractResourceId !== undefined) {
          let payload;
          let error;
          try {
            const query = new URLSearchParams({ resourceId: args.contractResourceId, method: args.contractMethod });
            const response = await fetchInternalApi(`/api/x402gle/indexter/input-contract?${query}`, {
              headers: { accept: 'application/json', 'accept-encoding': 'identity' },
              signal,
            }, { origin: API_BASE_FALLBACK });
            payload = await readBoundedIndexterDiscoveryJson(response);
            if (!response.ok || payload?.ok !== true) error = payload?.error ?? 'input_contract_unavailable';
          } catch (cause) {
            error = cause instanceof IndexterDiscoveryPayloadError ? 'input_contract_invalid' : 'input_contract_unavailable';
          }
          return buildIndexterInputContractResult({
            resourceId: args.contractResourceId, method: args.contractMethod,
            payload, error, baseMeta: SEARCH_META,
          });
        }
        let providerData;
        const candidate = decision.route !== 'provider'
          ? getIndexterProviderCandidate(args.query, { originalQuery: args.originalQuery, taskConstraints })
          : null;
        const publishedName = decision.route !== 'provider' && !candidate
          ? getIndexterPublishedNameCandidate(args.query, { originalQuery: args.originalQuery, taskConstraints })
          : null;
        if (candidate) {
          decision = { ...decision, routingReason: 'provider_requested' };
          const resolved = await indexterDiscover({
            provider: candidate,
            capabilityPageSize: 12,
            actorPageSize: 8,
          }, { signal });
          // Only an explicit catalog miss falls back to the original task.
          // Reuse successful provider data; never disguise an outage as a miss.
          if (resolved.error !== 'provider_not_found') {
            decision = { route: 'provider', provider: candidate, routingReason: 'provider_requested' };
            providerData = resolved;
          } else {
            decision = { ...decision, routingReason: 'provider_not_found' };
          }
        } else if (publishedName) {
          // This optional literal lookup must leave time for the original task.
          const resolved = await indexterDiscover({
            provider: publishedName, capabilityPageSize: 12, actorPageSize: 8,
          }, { timeoutMs: 4_000, speculativeName: true, signal });
          if (matchesIndexterPublishedName(publishedName, resolved)
            || (resolved.error && !['provider_not_found', 'provider_lookup_timeout'].includes(resolved.error))) {
            decision = { route: 'provider', provider: publishedName, routingReason: 'provider_requested' };
            providerData = resolved;
          } else {
            logIndexterDebug('indexter_search', 'literal-name-unresolved', {
              providerRef: logRef(publishedName),
              reason: resolved.error ?? 'published_name_mismatch',
              fallbackRoute: decision.route,
            });
          }
        }
        let data = providerData;
        if (data == null) {
          if (decision.route === 'task') {
            taskSearchAttempted = true;
            data = await x402Search({
              ...args,
              limit: Math.min(args.limit ?? INDEXTER_RESULT_LIMIT, INDEXTER_RESULT_LIMIT),
            }, { signal });
          } else {
            data = await indexterDiscover({
              provider: decision.provider ?? undefined,
              limit: decision.route === 'overview' ? 4 : undefined,
              cursor: decision.route === 'overview' ? args.overviewCursor : undefined,
              capabilityPageSize: decision.route === 'provider' ? 12 : undefined,
              actorPageSize: decision.route === 'provider' ? 8 : undefined,
            }, { signal });
          }
        }
        return buildIndexterToolResult({
          route: decision.route,
          provider: decision.provider,
          originalQuery: args.originalQuery,
          resolvedQuery: args.query,
          routingReason: decision.routingReason,
          taskSearchAttempted,
          payload: data,
          baseMeta: SEARCH_META,
        });
      }, {
        signal: extra?.signal,
        deadlineUnixMs: extra?._meta?.['dexter/operationDeadlineUnixMs'],
      });
    } catch (err) {
      if (args.contractResourceId !== undefined) {
        return buildIndexterInputContractResult({
          resourceId: args.contractResourceId, method: args.contractMethod,
          error: 'input_contract_unavailable', baseMeta: SEARCH_META,
        });
      }
      console.warn(`[indexter_search] search failed (${safeErrorLabel(err)})`);
      const data = decision.route === 'task'
        ? buildSearchErrorResponse(err?.message || String(err))
        : buildIndexterDiscoveryError({
            mode: decision.route,
            requestedProvider: decision.provider,
            pageLimit: decision.route === 'provider' ? 12 : 4,
            error: 'indexter_discovery_unavailable',
            message: 'Indexter discovery is unavailable right now.',
          });
      return buildIndexterToolResult({
        route: decision.route,
        provider: decision.provider,
        originalQuery: args.originalQuery,
        resolvedQuery: args.query,
        routingReason: decision.routingReason,
        taskSearchAttempted,
        payload: data,
        baseMeta: SEARCH_META,
      });
    }
  });

  registerOpenTool(server, 'x402_fetch', {
    title: 'OpenDexter Purchase',
    description: 'Execute one API-custodied purchase intent. Pass only the opaque intentId from an authenticated x402_check and the exact maxAmountAtomic ceiling approved by the user or delegated policy. Never pass URL, body, seller terms, route data, or a prepared purchase. Say dispatched only when dispatch.boundary is crossed. Never automatically retry an ambiguous or post-dispatch outcome; use x402_status on the same intent.',
    inputSchema: {
      intentId: z.string().regex(OPEN_X402_INTENT_ID_RE).describe('Opaque canonical server-owned purchase-intent UUID returned by the authenticated x402_check. Do not parse, reconstruct, or replace it.'),
      maxAmountAtomic: z.string().regex(MAX_AMOUNT_ATOMIC_RE).describe('Required approved maximum charge in USDC base units (positive 1-20 digit decimal string). The API binds it to this intent and rejects a different or larger charge.'),
    },
    annotations: { destructiveHint: true },
    _meta: FETCH_META,
  }, async (args, extra) => {
    try {
      const result = await x402IntentFetch(args, extra);
      const meta = { ...FETCH_META };
      if (isVaultAuthenticationRequired(result)) {
        return vaultAuthenticationResult(result, meta);
      }
      return {
        content: [{ type: 'text', text: purchaseResultText(result) }],
        structuredContent: result,
        isError: Number(result.httpStatus) >= 400,
        _meta: meta,
      };
    } catch (err) {
      console.warn(
        `[x402_fetch] intent API failed (${safeErrorLabel(err)}) `
        + `intentRef=${logRef(args.intentId)}`,
      );
      const data = {
        status: 503,
        intentId: args.intentId,
        error: 'x402_intent_fetch_unavailable',
        reason: 'internal_api_unavailable',
        dispatch: {
          boundary: 'unknown',
          evidence: 'backend_result_unavailable',
        },
        reconciliation: { required: true, performed: false },
        retryable: false,
        retryWithSameIntentOnly: true,
      };
      return { content: [{ type: 'text', text: purchaseResultText(data) }], structuredContent: data, isError: true, _meta: FETCH_META };
    }
  });

  registerOpenTool(server, 'x402_status', {
    title: 'Purchase Status',
    description: 'Read the same purchase intent or saved endpoint check. This does not submit a provider request or payment. Continue the original task using the returned result and recovery guidance.',
    inputSchema: z.object({
      intentId: z.string().regex(OPEN_X402_INTENT_ID_RE).optional().describe('Existing purchase intent returned by x402_check.'),
      checkRequestId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/).optional().describe('Saved check handle returned by x402_check or x402_access when observation is needed.'),
    }).strict().superRefine((value, context) => {
      if ((value.intentId !== undefined) === (value.checkRequestId !== undefined)) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: 'Supply exactly one existing intentId or checkRequestId.' });
      }
    }),
    annotations: { readOnlyHint: true },
    _meta: STATUS_META,
  }, async (args, extra) => {
    try {
      const result = await x402IntentStatus(args, extra);
      if (isVaultAuthenticationRequired(result)) {
        return vaultAuthenticationResult(result, STATUS_META);
      }
      return {
        content: [{ type: 'text', text: purchaseResultText(result) }],
        structuredContent: result,
        isError: result.ok === false || Number(result.httpStatus ?? result.statusCode) >= 400,
        _meta: STATUS_META,
      };
    } catch (err) {
      console.warn(
        `[x402_status] intent API failed (${safeErrorLabel(err)}) `
        + `intentRef=${logRef(args.intentId ?? args.checkRequestId)}`,
      );
      const data = args.checkRequestId !== undefined ? buildHostedCheckStatusModelResult({
        checkRequestId: args.checkRequestId,
        checkResult: { ok: false, httpStatus: 503, error: 'purchase_check_status_unavailable' },
      }) : {
        status: 503,
        intentId: args.intentId,
        error: 'x402_intent_status_unavailable',
        reason: 'internal_api_unavailable',
        retryable: false,
        retryWithSameIntentOnly: true,
      };
      return {
        content: [{ type: 'text', text: purchaseResultText(data) }],
        structuredContent: data,
        isError: true,
        _meta: STATUS_META,
      };
    }
  });

  registerOpenTool(server, 'x402_prepare_tab', {
    inputSchema: TAB_CONSENT_INPUT,
  }, createTabConsentHandler({ resolveSession: resolveIntentSession }));

  registerOpenTool(server, 'x402_mcp_tools', {
    title: 'MCP Tool Discovery',
    description: NATIVE_MCP_DISCOVERY_DESCRIPTION,
    inputSchema: { serverUrl: nativeMcpServerUrlSchema.describe('Exact public HTTPS Streamable HTTP MCP endpoint.') },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ serverUrl }) => {
    try {
      const data = await discoverHostedMcpTools(serverUrl);
      return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: data.ok === false };
    } catch {
      const data = { ok: false, error: 'native_mcp_discovery_unavailable' };
      return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: true };
    }
  });

  registerOpenTool(server, 'x402_check', {
    title: 'Check Access Terms',
    description: OPEN_X402_CHECK_DESCRIPTION,
    inputSchema: openX402CheckSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    _meta: CHECK_META,
  }, async (args, extra) => {
    try {
      const session = await resolveIntentSession(extra);
      if (session.lookupFailed) {
        const unavailable = buildX402CheckBindingUnavailable({
          url: args.url,
          resourceId: args.resourceId,
          mcp: args.mcp,
          method: args.method || 'GET',
          body: args.body,
          bodyProvided: Object.prototype.hasOwnProperty.call(args, 'body'),
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(unavailable, null, 2) }],
          structuredContent: unavailable,
          isError: true,
          _meta: CHECK_META,
        };
      }
      const modelResult = await runCanonicalX402Check(args, session);
      return buildHostedCheckToolResult(modelResult, CHECK_META);
    } catch (err) {
      const data = { error: true, statusCode: 500, message: err?.message || String(err) };
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data, isError: true, _meta: CHECK_META };
    }
  });

  registerOpenTool(server, 'x402_access', {
    title: 'Check Access',
    description: 'Classify the exact request through the canonical x402 check path. Paid requests return the canonical quote or intent. Free requests return the provider check result. Sign-In-With-X is reported as unavailable until OpenDexter has an eligible connected signer. This tool does not create a temporary wallet or sign a proof. A non-GET request may change provider state and is checked only once.',
    inputSchema: {
      url: urlString().describe('The exact HTTPS resource URL to check'),
      method: z.enum(['GET', 'POST', 'PUT', 'DELETE']).default('GET').describe('HTTP method to check'),
      body: z.string().optional().describe('Exact raw JSON request-body string for POST, PUT, or DELETE.'),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    _meta: ACCESS_META,
  }, async (args, extra) => {
    try {
      const session = await resolveIntentSession(extra);
      if (session.lookupFailed) {
        const unavailable = buildX402CheckBindingUnavailable({
          url: args.url,
          method: args.method || 'GET',
          body: args.body,
          bodyProvided: Object.prototype.hasOwnProperty.call(args, 'body'),
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(unavailable, null, 2) }],
          structuredContent: unavailable,
          isError: true,
          _meta: ACCESS_META,
        };
      }
      const checked = await runCanonicalX402Check(args, session);
      const result = buildX402AccessModelResult(checked);
      return buildHostedCheckToolResult(result, ACCESS_META);
    } catch (err) {
      const data = { statusCode: 500, error: err?.message || String(err) };
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data, isError: true, _meta: ACCESS_META };
    }
  });

  registerOpenTool(server, 'dexter_wallet', {
    title: 'Dexter Wallet',
    description: "Read-only view of the user's Dexter wallet, the non-custodial passkey vault bound to this session. Returns its receive address, cash, reported credit capacity and read status, payment-readiness guidance, and recent activity after native OpenDexter authorization. Cash, reported credit, and exact-intent execution eligibility are distinct: never infer that a deposit is required from zero cash alone, and never promise that credit can fund an endpoint until its exact intent is checked. A missing or stale authorization triggers the host's Connect flow; it never creates a separate connector URL. Dexter holds no keys and runs no server-side session wallet.",
    inputSchema: {
      activityLimit: z.number().int().min(1).max(100).optional().describe('Maximum activity rows; defaults to 25.'),
      activityCursor: z.string().min(1).max(4096).optional().describe('Opaque nextCursor from this wallet activityPage; omit for newest activity.'),
    },
    annotations: { readOnlyHint: true },
    _meta: WALLET_META,
  }, async (args, extra) => {
    try {
      const result = await x402Wallet(args, extra);
      const { publicResult, meta } = projectWalletResultForModel(
        result,
        WALLET_META,
      );
      if (isVaultAuthenticationRequired(publicResult)) {
        return vaultAuthenticationResult(publicResult, meta);
      }
      return buildAnonVaultToolResult(publicResult, meta);
    } catch (err) {
      console.warn(`[dexter_wallet] wallet read failed (${safeErrorLabel(err)})`);
      const data = buildVaultReadError();
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data, isError: true, _meta: WALLET_META };
    }
  });

  registerOpenTool(server, 'dexter_wallet_portfolio', {
    title: 'Dexter Wallet Portfolio',
    description:
      'Read Solana holdings, values and market facts for this session. Start with a compact summary; request holding details or more rows using the returned snapshot and readVersion 3. Explore supported assets with view targets as a separate observation; holdingSnapshotId can retain the holdings context. Holdings identify assets without checking trading availability. Saved unversioned handles retain version 2 behavior. Action preparation checks current permission.',
    inputSchema: PORTFOLIO_READ_INPUT_SHAPE,
    annotations: { readOnlyHint: true },
    _meta: PORTFOLIO_META,
  }, async (args, extra) => {
    try {
      const { _portfolioCard, ...result } = await dexterPortfolio(args, extra);
      if (isVaultAuthenticationRequired(result)) {
        return vaultAuthenticationResult(result, PORTFOLIO_META);
      }
      return {
        content: [{ type: 'text', text: portfolioResultText(result) }],
        structuredContent: result,
        isError: result.mode === 'portfolio_read_error',
        _meta: { ...PORTFOLIO_META, ...(_portfolioCard ? { portfolioCard: _portfolioCard } : {}) },
      };
    } catch (err) {
      const data = buildPortfolioReadError({ userBound: null });
      return {
        content: [{ type: 'text', text: portfolioResultText(data) }],
        structuredContent: data,
        isError: true,
        _meta: PORTFOLIO_META,
      };
    }
  });

  registerOpenTool(server, ASSET_SEARCH_TOOL, { inputSchema: ASSET_SEARCH_INPUT_SCHEMA },
    args => assetSearchTool(args));

  registerOpenTool(server, 'dexter_account', {
    title: 'Dexter Account',
    description: 'Read what this agent may spend from the Dexter Account that approved it: the live permission, its limits, the one payee it allows, and its expiry. Makes no payment and changes nothing.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async (_args, extra) => {
    const sessionId = accountRailSessionId(extra);
    const data = sessionId
      ? await accountWalletResult(sessionId)
      : {
        ok: false,
        mode: 'account',
        runtimeAuthority: projectAccountAuthority(null),
        message: 'This session is not signed in with a Dexter Account.',
      };
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data };
  });

  registerOpenTool(server, ACCOUNT_PORTFOLIO_TOOL_NAME, {
    title: 'Dexter Account Portfolio',
    description: "Read the holdings of the Dexter Account that approved this agent, with the Account's custody records. Makes no payment and changes nothing.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async (_args, extra) => {
    const sessionId = accountRailSessionId(extra);
    const data = await fetchAccountPortfolio({ sessionId, secret: GOVERNED_AGENT_ACTIONS_HMAC_SECRET });
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      structuredContent: data,
      ...(data.ok ? {} : { isError: true }),
    };
  });

  // The Account's governed history route, under the Account's own name.
  registerOpenTool(server, ACCOUNT_HISTORY_TOOL_NAME, {
    inputSchema: ACCOUNT_HISTORY_INPUT_SCHEMA,
  }, (args, extra) => accountGovernedAction('history', args, extra));

  registerOpenTool(server, AGENT_WORK_REPORT_TOOL_NAME, {
    inputSchema: AGENT_WORK_REPORT_INPUT_SCHEMA,
  }, agentWorkReport);

  registerOpenTool(server, GOVERNED_TRADE_TOOL_NAME, {
    inputSchema: GOVERNED_TRADE_INPUT_SCHEMA,
    _meta: { 'dexter/primaryOnly': true },
  }, governedTrade);

  for (const operation of ['prepare', 'execute', 'status', 'reconcile', 'history']) {
    const tool = GOVERNED_ASSET_TOOL_NAMES[operation];
    registerOpenTool(server, tool, {
      inputSchema: GOVERNED_ASSET_INPUT_SCHEMAS[operation],
      // The governed widgets render the Vault's results; Account sessions read text.
      ...(rail !== OAUTH_RAIL_ACCOUNT && GOVERNED_ASSET_META[operation]
        ? { _meta: GOVERNED_ASSET_META[operation] }
        : {}),
    }, (args, extra) => (rail === OAUTH_RAIL_ACCOUNT
      ? accountGovernedAction(operation, args, extra)
      : governedAssetAction(operation, args, extra)));
  }

  // ─── Dextercard tools: REMOVED (owner ruling Jul 23; card-removal runbook,
  // opendexter-ide/docs/CARD-REMOVAL-RUNBOOK-2026-07-23.md). The card is a
  // wallet-widget concern now: dexter_wallet carries the read-only card summary
  // and the /widget/card/* frame-only path handles reveal/freeze. The hosted
  // instructions and canonical tool contracts intentionally name no card
  // tool; reintroducing one requires updating all three surfaces together.

  // ─── Widget Resource Registration (uses same system as authenticated MCP) ──

  if (includeResources) {
    try {
      registerAppsSdkResources(server, {
        allowedTemplateUris: [
          INDEXTER_WIDGET_URIS.search,
          X402_WIDGET_URIS.fetch,
          X402_WIDGET_URIS.pricing,
          DEXTER_WALLET_WIDGET_URIS.wallet,
          PORTFOLIO_WIDGET_URIS.overview,
          GOVERNED_ASSET_WIDGET_URIS.action,
          GOVERNED_ASSET_WIDGET_URIS.history,
          // Preserve already-served resource bytes for cached host renders.
          // Neither compatibility resource has a callable tool in this release.
          DIAGNOSTIC_WIDGET_URIS.passkeyProbe,
          PASSKEY_WIDGET_URIS.onboard,
        ],
      });
    } catch (err) {
      console.warn(`[open-mcp] widget registration failed (${safeErrorLabel(err)})`);
    }
  }

  // Physics, not vigilance: if the served instructions ever name a tool this
  // connector doesn't register, refuse to boot (drift register R1).
  assertInstructionRosterParity(instructions, ALL_TOOLS);
  finalizeOpenToolContracts(server, {
    listedToolNames: listedToolNames ?? ((_request, extra) => {
      // Each session lists the tools of the sign-in it used: Account sessions
      // see dexter_account, Vault sessions keep the dexter_wallet tools.
      return openToolNamesForRail(accountRailSessionId(extra) ? OAUTH_RAIL_ACCOUNT : 'vault')
        .filter(name => !OPEN_PRIMARY_ONLY_TOOL_NAMES.includes(name) || isPrimaryToolRequest(extra));
    }),
  });

  return server;
}

// ─── HTTP Server ─────────────────────────────────────────────────────────────

const transports = new Map();

// Per-session activity + identity stickiness, feeding the reaper and the
// transport authorization boundary.
const sessionMeta = new Map();

function linkSessionCredentialRef(linkToken) {
  return createHash('sha256')
    .update(linkToken)
    .digest('hex');
}

function pinSessionLinkIdentity(sessionId, credentialRef, userHandle) {
  const meta = sessionMeta.get(sessionId) || createOpenSessionMeta();
  if (
    (meta.linkCredentialRef && meta.linkCredentialRef !== credentialRef)
    || (meta.linkUserHandle && meta.linkUserHandle !== userHandle)
  ) {
    throw new Error('link_session_identity_mismatch');
  }
  meta.linkCredentialRef = credentialRef;
  meta.linkUserHandle = userHandle;
  sessionMeta.set(sessionId, meta);
}

function sessionLinkCredentialRef(sessionId) {
  const value = sessionMeta.get(sessionId)?.linkCredentialRef;
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) ? value : null;
}

function sessionLinkUserHandle(sessionId) {
  const value = sessionMeta.get(sessionId)?.linkUserHandle;
  return typeof value === 'string' && value.length > 0 && value.length <= 512
    ? value
    : null;
}

// `lastActivity` is
// touched on every request for the session (the thing the old reaper's
// phantom `transport._lastActivity` pretended to be — that property was
// never set anywhere, so the reaper swept nothing while 9k+ dead sessions
// accumulated 2.6GB). Account authentication and vault authorization are
// separate flags: either earns the long TTL, but only vaultBound may suppress
// a wallet/payment challenge. Transport authorization still revalidates.
function touchSession(sessionId) {
  if (!sessionId) return;
  sessionMeta.set(sessionId, touchOpenSessionMeta(sessionMeta.get(sessionId)));
}

function markSessionAccountBound(sessionId) {
  if (!sessionId) return;
  sessionMeta.set(sessionId, markAccountBound(sessionMeta.get(sessionId)));
}

function pinSessionResource(sessionId, resource) {
  if (!sessionId) return;
  sessionMeta.set(
    sessionId,
    pinOpenSessionResource(sessionMeta.get(sessionId), resource),
  );
}

function markSessionVaultBound(sessionId, authMode = null) {
  if (!sessionId) return;
  sessionMeta.set(sessionId, markVaultBound(sessionMeta.get(sessionId), authMode));
}

function pinSessionOAuthIdentity(sessionId, identity) {
  if (!sessionId) return;
  sessionMeta.set(
    sessionId,
    pinOAuthVaultIdentity(sessionMeta.get(sessionId), identity),
  );
}

function clearSessionVaultBinding(sessionId) {
  if (!sessionId) return;
  sessionMeta.set(sessionId, clearVaultBound(sessionMeta.get(sessionId)));
}

// ── Durable link tokens (Phase 0.5) ─────────────────────────────────────
//
// A client can present a durable, revocable link token — as a personal
// connector URL (/mcp/<token>, what claude.ai / chatgpt.com custom
// connectors store) or an x-dexter-link-token header (Claude Code, Cursor,
// OpenAI Agents config). At session initialization we exchange the token
// for an mcp_vault_bindings row via dexter-api, so the fresh session is
// vault-bound before the first tool call and the user NEVER re-pairs
// because a session died (restart, reap, client churn).
const LINK_TOKEN_RE = /^dlt_[0-9a-f]{48}$/;
const INTERNAL_HMAC_SECRET = (process.env.INTERNAL_DEXTERCARD_HMAC_SECRET || '').trim();
const GOVERNED_AGENT_ACTIONS_HMAC_SECRET =
  readGovernedAgentActionsHmacSecret();
const OPEN_RELEASE_IDENTITY = readOpenReleaseIdentity();
const EXPECTED_OPEN_RELEASE_ROSTER = readExpectedOpenReleaseRoster();

// ── OAuth-native connect: seed a durable token-scoped vault binding ──────────
// When an OAuth host completes the ceremony it presents a Dexter-signed ES256
// vault Bearer (iss=dexter.cash, aud=open.dexter.cash/mcp) on tool calls. We
// verify it on EVERY protected invocation against dexter.cash's JWKS. On each
// accepted invocation we also hand the token to dexter-api's
// /oauth-seed, which re-verifies it and writes mcp_vault_bindings with
// link_token_hash = the token's dexter_surface (token-scoped, so per-surface
// revoke bites the next tool call). Re-seeding the same session also repairs a
// binding row whose token provenance was overwritten. Explicit durable-link
// sessions retain their separately labeled legacy authorization rail.
const TEST_VAULT_JWKS_URL = process.env.NODE_ENV === 'test'
  ? String(process.env.OPEN_MCP_TEST_VAULT_JWKS_URL || '').trim()
  : '';
const TEST_VAULT_JWKS_CACHE_MS = process.env.NODE_ENV === 'test'
  && /^\d+$/.test(String(process.env.OPEN_MCP_TEST_VAULT_JWKS_CACHE_MS || ''))
  ? Number(process.env.OPEN_MCP_TEST_VAULT_JWKS_CACHE_MS)
  : null;
const DEXTER_JWKS = createRemoteJWKSet(new URL(
  TEST_VAULT_JWKS_URL || 'https://dexter.cash/.well-known/jwks.json',
), TEST_VAULT_JWKS_CACHE_MS === null
  ? undefined
  : { cacheMaxAge: TEST_VAULT_JWKS_CACHE_MS });
const OAUTH_SEED_DEFINITIVE_AUTHORIZATION_ERRORS = new Set([
  'invalid_token',
  'missing_surface',
  'surface_not_live',
  'surface_handle_mismatch',
]);
const OAUTH_SEED_TIMEOUT_MS = readOAuthSeedTimeoutMs();

function bindingUserHandle(body) {
  const value = body?.user_handle;
  return typeof value === 'string' && value.length > 0 && value.length <= 512
    ? value
    : null;
}

// Dexter Account rail (scope account.payments): bind the session to the agent
// connection through SERVERS' session-bind route. Off unless
// ACCOUNT_AGENT_SENDS_ENABLED=1, matching dexter-api; until then Account tokens
// are re-challenged rather than half-served. needs-approval still lets the
// session through: dexter-api answers each payment intent with the approval
// state for this mcp_session_id.
const ACCOUNT_RAIL_ENABLED = process.env.ACCOUNT_AGENT_SENDS_ENABLED === '1';
async function seedSessionAuthorization(token, payload, identity, sessionId) {
  if (identity?.rail !== 'account') return seedOAuthVaultBinding(token, payload, identity, sessionId);
  if (!ACCOUNT_RAIL_ENABLED) return { ok: false, transient: false, reason: 'account_rail_disabled' };
  const startedAt = performance.now();
  let result;
  try {
    result = await bindAccountSession({ token, sessionId, secret: INTERNAL_HMAC_SECRET, timeoutMs: OAUTH_SEED_TIMEOUT_MS });
  } catch (error) {
    result = { ok: false, transient: true, reason: error?.name === 'TimeoutError' ? 'timeout' : 'request_failed' };
  }
  const diagnostic = JSON.stringify({
    at: new Date().toISOString(), sessionRef: logRef(sessionId), rail: 'account',
    outcome: result.ok ? result.status : result.reason, transient: result.ok ? undefined : result.transient,
    elapsedMs: Math.ceil(performance.now() - startedAt), budgetMs: OAUTH_SEED_TIMEOUT_MS,
  });
  if (result.ok) console.log(`[open-mcp] account-session-bind ${diagnostic}`);
  else console.warn(`[open-mcp] account-session-bind ${diagnostic}`);
  if (!result.ok) return result;
  markSessionAgentConnection(sessionId, result);
  return { ok: true, rail: 'account', status: result.status, connectionId: result.connectionId };
}

async function seedOAuthVaultBinding(token, payload, identity, sessionId) {
  const startedAt = performance.now();
  const attemptRef = randomUUID();
  let stage = 'prerequisite';
  let httpStatus = null;
  const finish = (result, outcome) => {
    const diagnostic = JSON.stringify({
      at: new Date().toISOString(),
      attemptRef,
      sessionRef: logRef(sessionId),
      stage,
      outcome,
      elapsedMs: Math.ceil(performance.now() - startedAt),
      budgetMs: OAUTH_SEED_TIMEOUT_MS,
      httpStatus,
    });
    if (result.ok) console.log(`[open-mcp] oauth-seed ${diagnostic}`);
    else console.warn(`[open-mcp] oauth-seed ${diagnostic}`);
    return result;
  };
  if (!INTERNAL_HMAC_SECRET || !sessionId || !token || !payload?.dexter_surface) {
    return finish({ ok: false, transient: true }, 'missing_prerequisite');
  }
  const signal = AbortSignal.timeout(OAUTH_SEED_TIMEOUT_MS);
  try {
    const ts = String(Date.now());
    const sig = createHmac('sha256', INTERNAL_HMAC_SECRET)
      .update(`${ts}.${token}.${sessionId}`)
      .digest('hex');
    stage = 'request';
    const res = await fetchInternalApi('/api/passkey-vault/pair/oauth-seed', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Dexter-Seed-Request-Id': attemptRef,
        'x-internal-timestamp': ts,
        'x-internal-signature': sig,
      },
      body: JSON.stringify({ access_token: token, mcp_session_id: sessionId }),
      signal,
    });
    const seedAccepted = res.ok;
    const seedStatus = res.status;
    httpStatus = seedStatus;
    stage = 'response_body';
    const seedBody = await res.json().catch((error) => {
      if (signal.aborted) throw error;
      return null;
    });
    stage = 'binding';
    if (seedAccepted) {
      const userHandle = bindingUserHandle(seedBody);
      if (!userHandle) {
        return finish(
          { ok: false, transient: true, reason: 'malformed_success' },
          'malformed_success',
        );
      }
      // The seed response may only make the already-pinned OAuth identity
      // routable. It must never replace the session's identity.
      if (
        oauthVaultIdentityStatus(sessionMeta.get(sessionId), identity)
        !== 'match'
        || userHandle !== identity.subject
      ) {
        return finish(
          { ok: false, transient: false, reason: 'identity_mismatch' },
          'identity_mismatch',
        );
      }
      markSessionVaultBound(sessionId, VAULT_AUTH_MODE_OAUTH);
      return finish({ ok: true, userHandle }, 'bound');
    } else {
      const errorCode = typeof seedBody?.error === 'string'
        ? seedBody.error
        : null;
      const transient = !OAUTH_SEED_DEFINITIVE_AUTHORIZATION_ERRORS.has(errorCode);
      return finish({
        ok: false,
        transient,
        ...(errorCode ? { reason: errorCode } : {}),
      }, transient ? 'upstream_unavailable' : 'authorization_refused');
    }
  } catch {
    return finish(
      { ok: false, transient: true },
      signal.aborted ? 'timeout' : 'transport_error',
    );
  }
}

// ── RFC 9728 Protected Resource Metadata (the OAuth advertisement) ──────────
// claude.ai resolves this document from the 401 challenge's resource_metadata
// pointer, or — reconnecting without a challenge in hand — probes the
// path-inserted /mcp form, then the root form (observed live 2026-07-03), so
// we serve BOTH paths. scopes_supported is copied VERBATIM into the client's
// authorize request: `vault` (exact single token) is what routes dexter-api's
// authorize to the Face-ID passkey page instead of the legacy email connector.
//
// authorization_servers carries the exact AS issuer identifier (RFC 9728).
// Live verification on 2026-07-26 found that both AS discovery documents
// declare https://mcp.dexter.cash/mcp. Its RFC 8414 path-inserted metadata is:
//   https://mcp.dexter.cash/.well-known/oauth-authorization-server/mcp
// The path-appended /mcp/.well-known/... URL is a different legacy rail and
// must not be substituted for that valid discovery document.

// Reads a POST body so the raw handler can inspect tools/call names the SDK
// never surfaces (tool dispatch happens inside StreamableHTTPServerTransport,
// and a tool callback cannot emit a 401 — the response is already committed).
// Caps at the SDK's own MAXIMUM_MESSAGE_SIZE (4mb). IMPORTANT: once this has
// run the stream is drained — every transport.handleRequest on that path MUST
// receive the parsed body as the 3rd argument or the SDK hangs re-reading it.
const MAX_POST_BODY_BYTES = 4 * 1024 * 1024;
function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > MAX_POST_BODY_BYTES) {
        reject(new Error('body exceeds 4mb limit'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

// The challenge itself — same shape as http-server-oauth.mjs's
// unauthorized(): HTTP 401, JSON-RPC error body (-32001, matching this
// server's existing auth-shaped errors), WWW-Authenticate carrying the PRM
// pointer plus scope="vault" (the token claude.ai copies into its authorize
// request — the Face-ID router). Touches NO session state: the client
// retries on the same mcp-session-id after completing OAuth.
function writeVaultChallenge(res, challenge = {}, requestId = null) {
  const wwwAuthenticate = buildVaultWwwAuthenticate(challenge);
  const status = challenge?.error === 'insufficient_scope' ? 403 : 401;
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'WWW-Authenticate': wwwAuthenticate,
  });
  res.end(JSON.stringify({
    jsonrpc: '2.0',
    error: { code: -32001, message: 'authentication required' },
    id: requestId,
  }));
}

function writeAuthorizationUnavailable(res, requestId = null) {
  res.writeHead(503, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Retry-After': '1',
  });
  res.end(JSON.stringify({
    jsonrpc: '2.0',
    error: { code: -32603, message: 'Authorization is temporarily unavailable. Retry.' },
    id: requestId,
  }));
}

function writeOAuthSeedFailure(res, result, requestId = null) {
  if (result?.transient) {
    writeAuthorizationUnavailable(res, requestId);
    return;
  }
  writeVaultChallenge(res, {
    error: 'invalid_token',
    errorDescription: 'Refresh the OpenDexter authorization and retry',
  }, requestId);
}

function writeLinkAuthorizationFailure(res, result, requestId = null) {
  if (result?.transient) {
    writeAuthorizationUnavailable(res, requestId);
    return;
  }
  writeVaultChallenge(res, {
    error: 'invalid_token',
    errorDescription: 'Connect OpenDexter with a valid authorization to continue',
  }, requestId);
}

function writeParseError(res, error) {
  res.writeHead(400, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify({
    jsonrpc: '2.0',
    error: { code: -32700, message: 'Parse error', data: safeErrorLabel(error) },
    id: null,
  }));
}

function isDefinitiveLinkAuthorizationFailure(status, errorCode) {
  return (status === 404 && ['token_revoked', 'token_not_found'].includes(errorCode))
    || (status === 400 && ['wrong_rail', 'invalid_fields'].includes(errorCode));
}

async function bindLinkTokenToSession(linkToken, sessionId) {
  if (!linkToken || !sessionId || !INTERNAL_HMAC_SECRET) {
    return { ok: false, transient: true };
  }
  try {
    const ts = String(Date.now());
    const sig = createHmac('sha256', INTERNAL_HMAC_SECRET)
      .update(`${ts}.${linkToken}.${sessionId}`)
      .digest('hex');
    const resp = await fetchInternalApi('/api/passkey-vault/pair/link-token/bind', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-timestamp': ts,
        'x-internal-signature': sig,
      },
      body: JSON.stringify({ link_token: linkToken, mcp_session_id: sessionId }),
      signal: AbortSignal.timeout(3000),
    });
    const responseBody = await resp.json().catch(() => null);
    if (resp.ok) {
      const userHandle = bindingUserHandle(responseBody);
      if (!userHandle) {
        return { ok: false, transient: true, reason: 'malformed_success' };
      }
      console.log(
        `[open-mcp] link-token validated `
        + `sessionRef=${logRef(sessionId)} `
        + `(active: ${transports.size})`,
      );
      return { ok: true, userHandle };
    }
    const status = resp.status;
    const errorCode = typeof responseBody?.error === 'string'
      ? responseBody.error
      : null;
    console.warn(`[open-mcp] link-token bind rejected status=${status}`);
    return {
      ok: false,
      transient: !isDefinitiveLinkAuthorizationFailure(status, errorCode),
      ...(errorCode ? { reason: errorCode } : {}),
    };
  } catch (err) {
    console.warn(`[open-mcp] link-token bind error (${safeErrorLabel(err)})`);
    return { ok: false, transient: true };
  }
}

// Per-session user bindings. Populated when a request arrives with a valid
// Bearer JWT minted by dexter-api (HS256 / MCP_JWT_SECRET). Tools that need
// a real user (Dextercard issuance, etc.) read from this map via the
// session id stamped on the MCP request context. Vault OAuth remains the MCP
// resource authorization and this account binding cannot replace it.
const userBindings = new Map(); // sessionId -> { userId, email, scope, exp }

const MCP_JWT_SECRET = (process.env.MCP_JWT_SECRET || '').trim();

function base64UrlDecode(input) {
  try {
    const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4 === 0 ? normalized : normalized + '='.repeat(4 - (normalized.length % 4));
    return Buffer.from(pad, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

function base64UrlEncode(buf) {
  return Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function timingSafeEqualB64(a, b) {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i += 1) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

// Minimal HS256 JWT verifier (no external deps). Returns the decoded payload
// when the signature matches MCP_JWT_SECRET and the token has not expired.
// Mirrors the helper in http-server-oauth.mjs so both servers accept the
// same Dexter-minted JWTs.
function verifyHs256Jwt(token, secret) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts;
    const data = `${headerB64}.${payloadB64}`;
    const expected = base64UrlEncode(createHmac('sha256', secret).update(data).digest());
    if (!timingSafeEqualB64(expected, sigB64)) return null;
    const payload = JSON.parse(base64UrlDecode(payloadB64));
    if (payload && typeof payload.exp === 'number') {
      const nowSec = Math.floor(Date.now() / 1000);
      if (nowSec >= payload.exp) return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function extractBearer(req) {
  const auth = req.headers['authorization'] || req.headers['Authorization'];
  if (typeof auth !== 'string') return '';
  const trimmed = auth.trim();
  if (!trimmed.toLowerCase().startsWith('bearer ')) return '';
  return trimmed.slice(7).trim();
}

// Attempt to verify the legacy account JWT on this request. Returns a binding
// payload or null. Vault OAuth is verified separately at the MCP boundary;
// this binding only supplies account metadata used by older card surfaces.
function tryBindUserFromRequest(req) {
  if (!MCP_JWT_SECRET) return null;
  const token = extractBearer(req);
  if (!token) return null;
  const payload = verifyHs256Jwt(token, MCP_JWT_SECRET);
  if (!payload) return null;
  const userId = payload.supabase_user_id || (payload.sub && payload.sub !== 'guest' ? payload.sub : null);
  if (!userId) return null;
  return {
    userId,
    email: payload.supabase_email || null,
    scope: payload.scope || null,
    exp: typeof payload.exp === 'number' ? payload.exp : null,
  };
}

export function getUserBinding(sessionId) {
  if (!sessionId) return null;
  const b = userBindings.get(sessionId);
  if (!b) return null;
  if (b.exp && Math.floor(Date.now() / 1000) >= b.exp) {
    userBindings.delete(sessionId);
    return null;
  }
  return b;
}

function writeCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, DELETE');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, mcp-session-id, Authorization, x-dexter-link-token, MCP-Protocol-Version, Mcp-Method, Mcp-Name',
  );
  res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id, WWW-Authenticate');
}

// Allow clients time to compile tool schemas before reusing the connection.
const httpServer = http.createServer({ keepAliveTimeout: 60_000 }, async (req, res) => {
  writeCors(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://localhost:${PORT}`);

  // Already-issued personal connectors retain their explicit legacy
  // credential rail. The advertised canonical endpoint uses vault OAuth.
  // A link token is validated and bound synchronously before initialization;
  // it is never treated as an OAuth Bearer or allowed to change auth modes.
  let pathname = url.pathname;
  let linkToken = null;
  const pathTokenMatch = pathname.match(/^\/mcp\/(dlt_[0-9a-f]{48})\/?$/);
  if (pathTokenMatch) {
    linkToken = pathTokenMatch[1];
    pathname = '/mcp';
  } else {
    const hdrToken = req.headers['x-dexter-link-token'];
    if (typeof hdrToken === 'string' && LINK_TOKEN_RE.test(hdrToken.trim())) {
      linkToken = hdrToken.trim();
    }
  }

  // Health check
  if (url.pathname === '/health' || url.pathname === '/mcp/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      name: SERVER_NAME,
      service: 'dexter-open-mcp',
      port: PORT,
      tools: ALL_TOOLS,
      auth: 'required',
      toolAuth: 'oauth2',
      walletAndPaymentScope: 'vault',
      sessions: transports.size,
      boundSessions: [...sessionMeta.values()].filter(isAnyIdentityBound).length,
      rssMb: Math.round(process.memoryUsage().rss / 1048576),
      release: OPEN_RELEASE_IDENTITY,
      timestamp: new Date().toISOString(),
    }));
    return;
  }

  // ─── /dbg/webauthn-probe ─────────────────────────────────────────────
  //
  // Optional append-only debug log sink for the legacy WebAuthn diagnostic
  // resource. It is not an MCP tool.
  // It is off by default and impossible to enable in production. When an
  // operator explicitly enables it in development, the widget POSTs
  // { outcome, env } and this route writes one JSON line.
  //
  // Modeled after dexter-fe's /dbg/log pattern. Not production telemetry.
  if (url.pathname === '/dbg/webauthn-probe') {
    // Reject before attaching body listeners: production and default
    // configurations must not ingest the probe's IP, user-agent, or payload.
    if (!WEBAUTHN_PROBE_TELEMETRY_ENABLED) {
      res.writeHead(404, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ ok: false, error: 'not_enabled' }));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }));
      return;
    }
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; if (raw.length > 64 * 1024) req.destroy(); });
    req.on('end', async () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { /* keep null */ }
      const ts = new Date().toISOString();
      const ua = req.headers['user-agent'] || '';
      const ip = req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || (req.socket && req.socket.remoteAddress) || 'local';
      const line = JSON.stringify({ ts, ip, ua, body }) + '\n';
      try {
        const fs = await import('node:fs/promises');
        await fs.appendFile('/tmp/webauthn-probe.log', line, 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        console.warn(`[webauthn-probe] diagnostic write failed (${safeErrorLabel(err)})`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'diagnostic_write_failed' }));
      }
    });
    req.on('error', () => {
      try { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'request_error' })); } catch {}
    });
    return;
  }

  // ─── /widget/card/* — widget-frame-only Dextercard rail (board #94/#95) ──
  // Auth = the short-TTL token dexter_wallet minted into _meta.dexterCardToken
  // (widget-visible, never model-visible). PAN/CVV never transit tool results:
  // /reveal returns a single-use SAME-ORIGIN image URL; /reveal-image streams
  // the carrier's PCI-safe render exactly once, no-store. Freeze/unfreeze ride
  // the same token. No card tools involved.
  if (pathname === '/widget/card/reveal' || pathname === '/widget/card/freeze') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }));
      return;
    }
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; if (raw.length > 16 * 1024) req.destroy(); });
    req.on('end', async () => {
      const respond = (code, body) => {
        res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      try {
        let body = null;
        try { body = JSON.parse(raw); } catch { /* keep null */ }
        const sessionId = redeemWidgetCardToken(body?.token);
        if (!sessionId) { respond(401, { ok: false, error: 'bad_token' }); return; }
        const ops = cardOpsForSession(sessionId);
        if (!ops) { respond(409, { ok: false, error: 'card_not_linked' }); return; }
        if (pathname === '/widget/card/reveal') {
          const r = await ops.cardReveal();
          if (!r?.url) { respond(502, { ok: false, error: 'reveal_unavailable' }); return; }
          const rid = mintRevealImageId(r.url);
          respond(200, {
            ok: true,
            imageUrl: `https://open.dexter.cash/widget/card/reveal-image?rid=${rid}`,
            expiresAt: r.expiresAt || null,
          });
          return;
        }
        const action = body?.action === 'unfreeze' ? 'unfreeze' : 'freeze';
        const card = action === 'freeze' ? await ops.cardFreeze() : await ops.cardUnfreeze();
        const status = String(card?.status || '').toLowerCase();
        respond(200, { ok: true, status: status === 'frozen' ? 'frozen' : 'active' });
      } catch (err) {
        respond(502, { ok: false, error: err?.message || 'card_operation_failed' });
      }
    });
    req.on('error', () => {
      try { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'request_error' })); } catch {}
    });
    return;
  }

  // ─── Token-bound wallet reads: balances and paginated activity ───
  // Auth = _meta.dexterWalletToken. Returns just enough for the headline to
  // move when a deposit lands: cash (atomic) + activation state. Bounded by
  // fetchVaultStateBySession's own 3s timeout; the widget polls ~10s while
  // visible and stops on its own cap.
  if (pathname === '/widget/wallet/refresh' || pathname === '/widget/wallet/activity') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }));
      return;
    }
    let raw = '';
    const maxBodyBytes = pathname === '/widget/wallet/activity' ? 8 * 1024 : 4 * 1024;
    req.on('data', (chunk) => { raw += chunk; if (Buffer.byteLength(raw) > maxBodyBytes) req.destroy(); });
    req.on('end', async () => {
      const respond = (code, body) => {
        res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      try {
        let body = null;
        try { body = JSON.parse(raw); } catch { /* keep null */ }
        const sessionId = redeemWidgetWalletToken(body?.token);
        if (!sessionId) { respond(401, { ok: false, error: 'bad_token' }); return; }
        const state = await fetchVaultStateBySession(sessionId);
        if (!state?.vault) { respond(409, { ok: false, error: 'no_vault' }); return; }
        if (pathname === '/widget/wallet/activity') {
          const activityPage = await fetchSessionActivity({
            apiBase: API_BASE_FALLBACK, sessionId,
            expectedWalletAddress: getVaultReceiveAddress(state.vault),
            secret: INTERNAL_HMAC_SECRET, limit: 25, cursor: body?.cursor,
          });
          respond(activityPage ? 200 : 502, { ok: Boolean(activityPage), activityPage });
          return;
        }
        respond(200, {
          ok: true,
          usdcAtomic: String(state.onchain?.usdcAtomic ?? '0'),
          isActivated: state.vault.isActivated !== false,
        });
      } catch (err) {
        respond(502, { ok: false, error: err?.message || 'refresh_failed' });
      }
    });
    req.on('error', () => {
      try { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'request_error' })); } catch {}
    });
    return;
  }

  if (pathname === '/widget/card/reveal-image') {
    const rid = url.searchParams.get('rid');
    const rec = rid ? revealImageIds.get(rid) : null;
    if (rec) revealImageIds.delete(rid); // single use, even on failure
    if (!rec || rec.exp < Date.now()) {
      res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'gone' }));
      return;
    }
    try {
      const upstream = await fetchPublicExternalUrl(
        rec.url,
        { signal: AbortSignal.timeout(8000) },
        { maxResponseBytes: 5 * 1024 * 1024 },
      );
      if (!upstream.ok) throw new Error(`upstream ${upstream.status}`);
      const bytes = Buffer.from(await upstream.arrayBuffer());
      res.writeHead(200, {
        'Content-Type': upstream.headers.get('content-type') || 'image/png',
        'Content-Length': bytes.length,
        'Cache-Control': 'no-store, max-age=0',
        'Referrer-Policy': 'no-referrer',
      });
      res.end(bytes);
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: err?.message || 'reveal_fetch_failed' }));
    }
    return;
  }

  // MCP manifest
  if (url.pathname === '/.well-known/mcp.json') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(buildOpenMcpManifest()));
    return;
  }

  // ── RFC 9728 Protected Resource Metadata — the OAuth front door ────────
  // Served at both the path-inserted /mcp form and the root form (claude.ai
  // probes exactly those, in that order, when it has no resource_metadata
  // pointer in hand). Shape + rationale at OPEN_MCP_PRM's definition.
  if (isOpenMcpProtectedResourceMetadataPath(url.pathname)) {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(openMcpProtectedResourceMetadataForPath(url.pathname)));
    return;
  }

  // A normal browser visit stays public. MCP traffic has one canonical
  // endpoint and authenticates below before any session lookup.
  const acceptsHtml = String(req.headers.accept || '').includes('text/html');
  const requestSessionId = typeof req.headers['mcp-session-id'] === 'string'
    ? req.headers['mcp-session-id'].trim()
    : '';
  if (
    req.method === 'GET'
    && !requestSessionId
    && acceptsHtml
    && (pathname === '/' || pathname === '/mcp')
  ) {
    res.writeHead(301, { Location: 'https://dexter.cash/opendexter' });
    res.end();
    return;
  }

  if (pathname !== '/mcp') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
    return;
  }

  const requestedMcpResource = OPEN_MCP_VAULT_AUDIENCE;

  // Canonical requests use one of two explicit authorization rails:
  // Dexter ES256 vault OAuth, or an already-issued legacy link token. OAuth
  // verification happens before session existence checks. A link token needs
  // an MCP session id for its existing fail-closed bind endpoint, so fresh
  // initialization validates it against a preallocated id below.
  let oauthAuthorization = null;
  let linkAuthorization = null;
  if (linkToken) {
    const presentedLinkRef = linkSessionCredentialRef(linkToken);
    let linkSessionId = null;
    if (!requestSessionId && req.method === 'POST') {
      // Parse and validate the initialize request first. The single durable
      // bind happens below, before the MCP transport can publish this id.
      linkSessionId = randomUUID();
    } else if (!requestSessionId) {
      // A legacy link credential can resume only the session it initialized.
      // Reject sessionless GET/DELETE uniformly without probing the token or
      // creating a durable orphan row.
      res.writeHead(400, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({
        error: 'A sessionless link authorization can only initialize with POST.',
      }));
      return;
    } else if (requestSessionId) {
      const pinnedLinkRef = sessionLinkCredentialRef(requestSessionId);
      const knownMeta = sessionMeta.get(requestSessionId);
      if (pinnedLinkRef) {
        if (pinnedLinkRef !== presentedLinkRef) {
          writeVaultChallenge(res, {
            error: 'invalid_token',
            errorDescription:
              'This OpenDexter authorization belongs to a different session identity; connect again',
          });
          return;
        }
        const validated = await bindLinkTokenToSession(linkToken, requestSessionId);
        if (!validated.ok) {
          writeLinkAuthorizationFailure(res, validated);
          return;
        }
        const pinnedLinkUserHandle = sessionLinkUserHandle(requestSessionId);
        if (
          !pinnedLinkUserHandle
          || validated.userHandle !== pinnedLinkUserHandle
        ) {
          writeVaultChallenge(res, {
            error: 'invalid_token',
            errorDescription:
              'This OpenDexter authorization belongs to a different session identity; connect again',
          });
          return;
        }
      } else {
        if (knownMeta) {
          // Every live link session pins its digest at initialization. A live
          // session without that digest belongs to another authorization mode;
          // reject without calling the mutating compatibility bind endpoint.
          writeVaultChallenge(res, {
            error: 'invalid_token',
            errorDescription: 'This OpenDexter session uses a different authorization; connect again',
          });
          return;
        }
        // A stale unknown session validates by binding once to the supplied id,
        // then receives the normal authorized 404. Repeats upsert that same
        // bounded stale id instead of allocating orphan rows.
        const validated = await bindLinkTokenToSession(
          linkToken,
          requestSessionId,
        );
        if (!validated.ok) {
          writeLinkAuthorizationFailure(res, validated);
          return;
        }
      }
    }
    linkAuthorization = {
      provisionalSessionId: linkSessionId,
      presentedLinkRef,
    };
  } else {
    const bearer = extractBearer(req);
    const verification = await verifyOpenVaultBearer(bearer, {
      verificationKey: DEXTER_JWKS,
      audience: OPEN_MCP_VAULT_AUDIENCE,
    });
    if (!verification.ok) {
      if (verification.reason === 'verification_unavailable') {
        writeAuthorizationUnavailable(res);
        return;
      }
      writeVaultChallenge(res, oauthChallengeForVerification(verification));
      return;
    }
    oauthAuthorization = { bearer, verification };
    // SDK authInfo is server-owned. Dispatch below happens only after
    // oauth-seed re-verifies the claim and admits the live Primary run.
    if (verification.payload.dexter_primary_run) {
      req.auth = {
        token: bearer, clientId: 'dexter-primary-runtime', scopes: ['vault'],
        expiresAt: verification.payload.exp,
        extra: { primaryRunId: verification.payload.dexter_primary_run.id },
      };
    }
  }

  // A session belongs permanently to the exact MCP resource that initialized
  // it, preventing a session identifier from crossing resource boundaries.
  if (requestSessionId && transports.has(requestSessionId)) {
    const resourceStatus = openSessionResourceStatus(
      sessionMeta.get(requestSessionId),
      requestedMcpResource,
    );
    if (resourceStatus !== 'match') {
      res.writeHead(404, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({
        error: 'Session not found for this MCP resource. Re-initialize.',
      }));
      return;
    }
  }

  // Requests on an established session must keep the authorization mode that
  // created it. A foreign OAuth identity or a link/OAuth mode switch is
  // rejected without clearing or overwriting the original session binding.
  if (requestSessionId && transports.has(requestSessionId)) {
    const meta = sessionMeta.get(requestSessionId);
    if (linkToken) {
      if (meta?.vaultAuthMode !== VAULT_AUTH_MODE_LINK_TOKEN) {
        writeVaultChallenge(res, {
          error: 'invalid_token',
          errorDescription: 'This OpenDexter session uses a different authorization; connect again',
        });
        return;
      }
    } else {
      if (meta?.vaultAuthMode && meta.vaultAuthMode !== VAULT_AUTH_MODE_OAUTH) {
        writeVaultChallenge(res, {
          error: 'invalid_token',
          errorDescription: 'This OpenDexter session uses a different authorization; connect again',
        });
        return;
      }
      const { bearer, verification } = oauthAuthorization;
      const identityStatus = oauthVaultIdentityStatus(meta, verification.identity);
      if (identityStatus === 'mismatch') {
        writeVaultChallenge(res, {
          error: 'invalid_token',
          errorDescription:
            'This OpenDexter authorization belongs to a different session identity; connect again',
        });
        return;
      }
      if (identityStatus === 'unpinned') {
        pinSessionOAuthIdentity(requestSessionId, verification.identity);
      }
      const seedResult = await seedSessionAuthorization(
        bearer,
        verification.payload,
        verification.identity,
        requestSessionId,
      );
      if (!seedResult.ok) {
        writeOAuthSeedFailure(res, seedResult);
        return;
      }
    }
  }

  // ─── GET: SSE / session resume ──────────────────────────────────────
  if (req.method === 'GET') {
    const sessionId = req.headers['mcp-session-id'];
    if (!sessionId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'No active session. Send a POST to initialize.' }));
      return;
    }
    if (!transports.has(sessionId)) {
      // Session this server no longer knows (restart / reap). 404 per the
      // streamable-HTTP spec so the client re-initializes cleanly.
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Session not found. Re-initialize.' }));
      return;
    }
    touchSession(sessionId);
    const transport = transports.get(sessionId);
    await transport.handleRequest(req, res);
    return;
  }

  // ─── POST: MCP JSON-RPC ────────────────────────────────────────────
  if (req.method === 'POST') {
    const sessionId = req.headers['mcp-session-id'];

    // Account JWTs remain a separate legacy binding input for card metadata.
    // They never substitute for the vault authorization already verified.
    const incomingBinding = tryBindUserFromRequest(req);
    if (sessionId && transports.has(sessionId)) {
      touchSession(sessionId);
      if (incomingBinding) {
        const prior = userBindings.get(sessionId);
        userBindings.set(sessionId, incomingBinding);
        markSessionAccountBound(sessionId);
        if (!prior || prior.userId !== incomingBinding.userId) {
          console.log(
            `[open-mcp] bound sessionRef=${logRef(sessionId)} `
            + `userRef=${logRef(incomingBinding.userId)}`,
          );
        }
      }
      // Read once before SDK dispatch so the legacy intent bridge can inspect
      // the request without leaving a drained stream for the transport.
      let rawBody;
      try {
        rawBody = await readRequestBody(req);
      } catch (err) {
        writeParseError(res, err);
        return;
      }
      let parsedBody;
      try {
        parsedBody = JSON.parse(rawBody);
      } catch (err) {
        writeParseError(res, err);
        return;
      }

      const bridged = legacyIntentBridge.rewriteLegacy(parsedBody, {
        identity: oauthVaultIdentityOf(sessionMeta.get(sessionId)),
        sessionId,
      });
      parsedBody = bridged.body;
      if (bridged.rewritten) {
        console.log(
          `[open-mcp] translated retired x402_fetch schema `
          + `sessionRef=${logRef(sessionId)} intentRef=${logRef(bridged.intentId)}`,
        );
      }

      const transport = transports.get(sessionId);
      await transport.handleRequest(req, res, parsedBody);
      return;
    }

    if (sessionId) {
      // The request names a session this server no longer knows — exactly
      // what the claude.ai proxy sends after a restart or reap. The old code
      // fell through here and handled a NON-initialize request on a fresh
      // un-initialized transport, which the proxy surfaced as
      // "-32600 Anthropic Proxy: Invalid content" and the connector stayed
      // dead until a full client reload. Answer 404 per the streamable-HTTP
      // spec instead: the client silently re-initializes and carries on.
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Session not found. Re-initialize.' },
        id: null,
      }));
      return;
    }

    const accept = String(req.headers.accept || '');
    if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
      res.writeHead(406, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: 'Not Acceptable: Client must accept both application/json and text/event-stream',
        },
        id: null,
      }));
      return;
    }
    const contentType = String(req.headers['content-type'] || '');
    if (!contentType.toLowerCase().includes('application/json')) {
      res.writeHead(415, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: 'Unsupported Media Type: Content-Type must be application/json',
        },
        id: null,
      }));
      return;
    }

    let initialParsedBody;
    try {
      const rawBody = await readRequestBody(req);
      initialParsedBody = JSON.parse(rawBody);
    } catch (err) {
      writeParseError(res, err);
      return;
    }
    if (!isInitializeRequest(initialParsedBody)) {
      res.writeHead(400, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Invalid MCP initialize request.' },
        id: initialParsedBody?.id ?? null,
      }));
      return;
    }

    const provisionalSessionId = linkAuthorization?.provisionalSessionId ?? randomUUID();
    const clearProvisionalSession = () => {
      transports.delete(provisionalSessionId);
      userBindings.delete(provisionalSessionId);
      sessionMeta.delete(provisionalSessionId);
    };

    if (linkToken) {
      const bound = await bindLinkTokenToSession(linkToken, provisionalSessionId);
      if (!bound.ok) {
        clearProvisionalSession();
        writeLinkAuthorizationFailure(res, bound, initialParsedBody.id ?? null);
        return;
      }
      touchSession(provisionalSessionId);
      pinSessionResource(provisionalSessionId, requestedMcpResource);
      markSessionVaultBound(provisionalSessionId, VAULT_AUTH_MODE_LINK_TOKEN);
      pinSessionLinkIdentity(
        provisionalSessionId,
        linkAuthorization.presentedLinkRef,
        bound.userHandle,
      );
    } else {
      touchSession(provisionalSessionId);
      pinSessionResource(provisionalSessionId, requestedMcpResource);
      pinSessionOAuthIdentity(
        provisionalSessionId,
        oauthAuthorization.verification.identity,
      );
      const seedResult = await seedSessionAuthorization(
        oauthAuthorization.bearer,
        oauthAuthorization.verification.payload,
        oauthAuthorization.verification.identity,
        provisionalSessionId,
      );
      if (!seedResult.ok) {
        clearProvisionalSession();
        writeOAuthSeedFailure(res, seedResult, initialParsedBody.id ?? null);
        return;
      }
    }

    // The diagnostic is opt-in and records only the allowlisted request shape.
    // The parsed request is reused for validation, tracing, and SDK dispatch.
    let freshRequestRef = null;
    if (OPEN_MCP_CONNECTION_TRACE_ENABLED) {
      freshRequestRef = logRef(randomUUID());
      console.log('[open-mcp] connection trace', JSON.stringify({
        event: 'fresh_request',
        requestRef: freshRequestRef,
        ...summarizeFreshMcpRequest(req.headers, initialParsedBody),
      }));
    }

    let transport = null;
    try {
      transport = installCanonicalSecuritySchemeProjection(
        new StreamableHTTPServerTransport({
          sessionIdGenerator: () => provisionalSessionId,
          onsessioninitialized: (sid) => {
            touchSession(sid);
            pinSessionResource(sid, requestedMcpResource);
            transports.set(sid, transport);
            if (freshRequestRef) {
              console.log('[open-mcp] connection trace', JSON.stringify({
                event: 'session_initialized',
                requestRef: freshRequestRef,
                sessionRef: logRef(sid),
              }));
            }
            if (incomingBinding) {
              userBindings.set(sid, incomingBinding);
              markSessionAccountBound(sid);
              console.log(
                `[open-mcp] session created ref=${logRef(sid)} `
                + `(active: ${transports.size}) userRef=${logRef(incomingBinding.userId)}`,
              );
            } else {
              console.log(
                `[open-mcp] session created ref=${logRef(sid)} (active: ${transports.size})`,
              );
            }
          },
        }),
      );

      transport.onclose = () => {
        const sid = transport.sessionId;
        if (sid) {
          transports.delete(sid);
          userBindings.delete(sid);
          sessionMeta.delete(sid);
          console.log(
            `[open-mcp] session closed ref=${logRef(sid)} (active: ${transports.size})`,
          );
        }
      };

      const requestCorrelation = createOpenRequestCorrelation({
        sessionRef: () => logRef(provisionalSessionId),
        logEvent: (event) => console.log('[open-mcp] request correlation', JSON.stringify(event)),
      });
      const mcpServer = createOpenMcpServer({
        requestCorrelation,
        rail: oauthRailOf(sessionMeta.get(provisionalSessionId)) === OAUTH_RAIL_ACCOUNT ? OAUTH_RAIL_ACCOUNT : 'vault',
      });
      await mcpServer.connect(transport);
      requestCorrelation.attachTransport(transport);
      await transport.handleRequest(req, res, initialParsedBody);
      return;
    } catch (error) {
      try {
        await transport?.close();
      } catch {
        // The maps below remain the authoritative cleanup path.
      }
      clearProvisionalSession();
      console.warn(
        `[open-mcp] authenticated initialization failed (${safeErrorLabel(error)})`,
      );
      if (!res.headersSent) {
        writeAuthorizationUnavailable(res, initialParsedBody.id ?? null);
      } else if (!res.writableEnded) {
        res.destroy();
      }
      return;
    }
  }

  // ─── DELETE: close session ──────────────────────────────────────────
  if (req.method === 'DELETE') {
    const sessionId = req.headers['mcp-session-id'];
    if (sessionId && transports.has(sessionId)) {
      const transport = transports.get(sessionId);
      await transport.handleRequest(req, res);
      transports.delete(sessionId);
      userBindings.delete(sessionId);
      sessionMeta.delete(sessionId);
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Session not found' }));
    }
    return;
  }

  res.writeHead(405, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Method not allowed' }));
});

// Reap idle sessions every 10 minutes. Authenticated sessions get the long
// idle lease so normal token refresh never forces another passkey ceremony.
// The shorter lease remains for provisional or legacy state that was never
// bound. transport.close() fires onclose; explicit deletes below remain the
// authoritative cleanup if the SDK callback does not run.
const SESSION_IDLE_MS = 90 * 60 * 1000;
const BOUND_SESSION_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
function startSessionReaper() {
  return setInterval(() => {
    const now = Date.now();
    let reaped = 0;
    for (const [sid, transport] of transports) {
      const meta = sessionMeta.get(sid);
      const idleMs = now - (meta?.lastActivity ?? 0);
      const ttlMs = isAnyIdentityBound(meta) ? BOUND_SESSION_IDLE_MS : SESSION_IDLE_MS;
      if (idleMs > ttlMs) {
        try {
          transport.close();
        } catch { /* best-effort; maps are cleaned below regardless */ }
        transports.delete(sid);
        userBindings.delete(sid);
        sessionMeta.delete(sid);
        reaped += 1;
      }
    }
    if (reaped > 0) {
      console.log(`[open-mcp] reaped ${reaped} idle session(s) (active: ${transports.size}, rss: ${Math.round(process.memoryUsage().rss / 1048576)}MB)`);
    }
  }, 10 * 60 * 1000);
}

const isMainModule = process.argv[1]
  ? resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  : false;

export function startOpenMcpServer() {
  // Refuse startup before the hosted roster is reachable when its protected
  // governed-money transport cannot authenticate to dexter-api.
  requireGovernedAgentActionsHmacSecret();
  if (process.env.NODE_ENV === 'production') {
    requireSealedOpenReleaseRuntime({
      releaseDir: resolve(dirname(fileURLToPath(import.meta.url))),
      service: 'dexter-open-mcp',
      actualRoster: ALL_TOOLS,
    });
  } else if (
    EXPECTED_OPEN_RELEASE_ROSTER
    && JSON.stringify(EXPECTED_OPEN_RELEASE_ROSTER) !== JSON.stringify(ALL_TOOLS)
  ) {
    throw new Error('opendexter_release_roster_mismatch');
  }
  startSessionReaper();
  httpServer.listen(PORT, () => {
    console.log(`[open-mcp] ${SERVER_NAME} listening on :${PORT}`);
    console.log(`[open-mcp] Tools: ${ALL_TOOLS.join(', ')}`);
    console.log('[open-mcp] Auth: vault OAuth required on the canonical MCP resource');
    console.log(`[open-mcp] Capability search origin: ${safeUrlOrigin(DEXTER_API)}`);
    console.log(`[open-mcp] Outbound requests refuse non-public addresses and: ${OUTBOUND_BLOCKED_ADDRESSES}`);
    process.send?.('ready');
  });
}

if (isMainModule) startOpenMcpServer();
