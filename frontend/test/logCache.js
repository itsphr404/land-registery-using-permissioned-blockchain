import test from "node:test";
import assert from "node:assert/strict";
import { queryFilterChunked } from "../src/lib/logs.js";
import { DEPLOY_SCAN_SPAN, SAFE_DEPTH, cacheKey, readCache, resumeFrom, safeUpTo, writeCache } from "../src/lib/logCache.js";

function memoryStorage(initial = {}) {
  const data = { ...initial };
  return { getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => { data[k] = v; }, data };
}

function chain(latest) {
  const calls = [];
  return {
    calls,
    runner: { provider: { getBlockNumber: async () => latest } },
    queryFilter: async (_f, from, to) => { calls.push([from, to]); return [{ blockNumber: to }]; },
  };
}

test("the time bomb: a scan from a real deployment block past 300,000 blocks is refused by default", async () => {
  await assert.rejects(queryFilterChunked(chain(12_400_000), "*", 12_086_490), /Refusing to scan/);
});

test("passing DEPLOY_SCAN_SPAN lets a scan that starts at the deployment block keep working", async () => {
  const contract = chain(12_086_490 + 400_000); // about 55 days after deployment
  const events = await queryFilterChunked(contract, "*", 12_086_490, "latest", { step: 100_000, maxSpan: DEPLOY_SCAN_SPAN });
  assert.equal(events.length, 5);
});

test("DEPLOY_SCAN_SPAN still refuses a scan that wrongly starts at block 0 on a real chain", async () => {
  await assert.rejects(queryFilterChunked(chain(12_400_000), "*", 0, "latest", { maxSpan: DEPLOY_SCAN_SPAN }), /Refusing to scan/);
});

test("cache keys change with the deployment, so a redeploy never reuses old events", () => {
  const a = cacheKey({ chainId: 11155111, deployBlock: 100, registry: "0xAbC", name: "audit" });
  assert.notEqual(a, cacheKey({ chainId: 11155111, deployBlock: 101, registry: "0xAbC", name: "audit" }));
  assert.notEqual(a, cacheKey({ chainId: 11155111, deployBlock: 100, registry: "0xDef", name: "audit" }));
  assert.equal(a, cacheKey({ chainId: 11155111, deployBlock: 100, registry: "0xabc", name: "audit" }));
});

test("never caches the newest blocks on a public chain, but caches everything locally", () => {
  assert.equal(safeUpTo(1000, 11155111), 1000 - SAFE_DEPTH);
  assert.equal(safeUpTo(5, 11155111), 0);
  assert.equal(safeUpTo(1000, 31337), 1000);
});

test("write then read round-trips, and the next scan resumes right after the cache", () => {
  const storage = memoryStorage();
  assert.equal(writeCache("k", 500, [{ a: 1 }], storage), true);
  const cached = readCache("k", storage);
  assert.deepEqual(cached, { upTo: 500, items: [{ a: 1 }] });
  assert.equal(resumeFrom(cached, 100), 501);
  assert.equal(resumeFrom(null, 100), 100);
});

test("garbage, missing or unusable storage behaves as an empty cache and never throws", () => {
  assert.equal(readCache("k", memoryStorage({ k: "{not json" })), null);
  assert.equal(readCache("k", memoryStorage({ k: JSON.stringify({ upTo: "x", items: [] }) })), null);
  assert.equal(readCache("k", memoryStorage({ k: JSON.stringify({ upTo: 5, items: "no" }) })), null);
  assert.equal(readCache("k", null), null);
  assert.equal(writeCache("k", 1, [], null), false);
  const full = { getItem: () => null, setItem: () => { throw new Error("QuotaExceededError"); } };
  assert.equal(writeCache("k", 1, [], full), false);
});
