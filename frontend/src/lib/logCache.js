// Remembers what an event scan already found, so the app only asks the network for NEW blocks.
// Without this, every page load re-reads the whole history from the deployment block, and on a public
// RPC that gets slower (and eventually refused) as the chain grows.
//
// Pure functions + an injectable storage, so it is unit-testable and never breaks the app: if storage is
// missing, full, or holds garbage, every function quietly behaves as "nothing cached".

export const DEPLOY_SCAN_SPAN = 5_000_000; // about 700 days of Sepolia blocks; only for scans that start at the deployment block
export const SAFE_DEPTH = 12; // blocks near the head can still be reorganised, so they are never cached

const PREFIX = "terra-logcache:v1:";

function browserStorage() {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

// Key that changes whenever the deployment changes, so a redeploy can never serve old events.
export function cacheKey({ chainId, deployBlock, registry, name }) {
  return `${PREFIX}${chainId}:${deployBlock}:${String(registry || "").toLowerCase()}:${name}`;
}

// The last block that is safe to remember when the chain head is `latest`.
export function safeUpTo(latest, chainId) {
  if (Number(chainId) === 31337) return Number(latest); // a local chain does not reorganise
  return Math.max(0, Number(latest) - SAFE_DEPTH);
}

export function readCache(key, storage = browserStorage()) {
  if (!storage) return null;
  try {
    const value = JSON.parse(storage.getItem(key));
    if (!value || !Number.isInteger(value.upTo) || value.upTo < 0 || !Array.isArray(value.items)) return null;
    return value;
  } catch {
    return null;
  }
}

export function writeCache(key, upTo, items, storage = browserStorage()) {
  if (!storage) return false;
  try {
    storage.setItem(key, JSON.stringify({ upTo, items }));
    return true;
  } catch {
    return false; // storage full or blocked: caching is an optimisation, not a requirement
  }
}

// Where the next scan should start: right after the cache, or at the deployment block.
export function resumeFrom(cached, deployBlock) {
  return cached ? Math.max(Number(deployBlock), cached.upTo + 1) : Number(deployBlock);
}
