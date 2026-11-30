// Payment networks OpenDexter shows to people and models.
//
// Mainnet USDC on Solana is built in. Test networks (Solana devnet, a local
// validator) are recognized only when this deployment names each network and
// its USDC mint in OPEN_X402_TEST_SOLANA_ASSETS, as comma-separated
// `solana:<genesis prefix>=<mint>` pairs. A local validator's id changes with
// its ledger, so this is configuration, not code; production sets nothing and
// keeps mainnet-only behavior.

export const SOLANA_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
export const SOLANA_MAINNET_LEGACY = 'solana:mainnet';
export const SOLANA_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';

const SOLANA_CAIP2_RE = /^solana:[1-9A-HJ-NP-Za-km-z]{32}$/;
const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

let cachedSource;
let cachedPairs = new Map();

/** Parse `network=mint` pairs; malformed entries and mainnet are ignored, never widened. */
export function parseTestSolanaAssets(source) {
  const pairs = new Map();
  if (typeof source !== 'string') return pairs;
  for (const entry of source.split(',')) {
    const [network, mint, extra] = entry.trim().split('=');
    if (extra !== undefined || !SOLANA_CAIP2_RE.test(network ?? '') || !SOLANA_ADDRESS_RE.test(mint ?? '')) continue;
    if (network === SOLANA_MAINNET) continue;
    pairs.set(network, mint);
  }
  return pairs;
}

function testPairs() {
  const source = process.env.OPEN_X402_TEST_SOLANA_ASSETS ?? '';
  if (source !== cachedSource) {
    cachedSource = source;
    cachedPairs = parseTestSolanaAssets(source);
  }
  return cachedPairs;
}

export function isSolanaNetwork(network) {
  return network === SOLANA_MAINNET || testPairs().has(network);
}

/** True for mainnet USDC, or a configured test network's USDC mint. */
export function isKnownSolanaUsdc(network, asset) {
  if ((network === SOLANA_MAINNET || network === SOLANA_MAINNET_LEGACY) && asset === SOLANA_USDC) return true;
  return testPairs().get(network) === asset;
}

export function solanaNetworkName(network) {
  if (network === SOLANA_MAINNET || network === SOLANA_MAINNET_LEGACY) return 'Solana';
  if (!testPairs().has(network)) return null;
  return network === SOLANA_DEVNET ? 'Solana devnet' : 'Solana test network';
}
