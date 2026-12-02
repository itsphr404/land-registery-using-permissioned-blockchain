# Screenshot issue: the 300,000-block log reader

**Verdict: yes, it needs work, and it is real.** I checked the numbers against your repo.

- `frontend/src/lib/logs.js` refuses any scan longer than 300,000 blocks.
- Your Sepolia deployment was made on 2026-11-07 22:02 UTC (block 12,086,490).
- Sepolia makes a block every 12 s, so 300,000 blocks = 41.7 days, which lands on about **19 December 2026**. That is 17 days from today. After that date the Audit tab would show "Audit trail unavailable".

## One correction to the screenshot

It lists three places. On Sepolia only **two** really scan from the deployment block:

| Place | Sepolia | Local chain |
|---|---|---|
| Audit tab (`useAudit.js`) | scans from deploy block: **affected** | affected only if the chain gets very long |
| Document panel access requests (`DocumentPanel.jsx`) | scans from deploy block: **affected** | same |
| Register form reader list (`RegisterView.jsx`) | **not affected**: on non-local chains it reads `deployment.roles` instead of scanning | scans, small chain |

## The fix (matches what the screenshot suggested)

1. **Raise the limit only where the start block is known to be right.** `logs.js` is unchanged, so its safety net against a mistaken scan from block 0 stays (and its existing tests still pass). The three call sites pass `maxSpan: DEPLOY_SCAN_SPAN` (5,000,000 blocks, about 700 days). A scan from block 0 on a real chain is still refused.
2. **Cache results** (`frontend/src/lib/logCache.js`, new). After a first full scan, later visits read only the new blocks. The cache key includes the chain, deploy block and registry address, so a redeploy never reuses old events. The newest 12 blocks are never cached (reorg safety). If browser storage is full or blocked, it silently falls back to normal scanning.
3. **The Step 7 redeploy resets the clock** (new deploy block), but a pilot can outlast 41.7 days, so the fix is still needed.

## Still true afterwards

The 5,000,000-block limit is itself a distant cliff (about 700 days). Cached visits are fast, but a first visit by a new browser still scans everything. For a long-lived system, move to an indexer (for example The Graph) or store a "checkpoint" block in the deployment file. Neither is needed for the pilot.

## Files

- `frontend/src/lib/logCache.js` (new)
- `frontend/src/hooks/useAudit.js`
- `frontend/src/components/DocumentPanel.jsx`
- `frontend/src/components/RegisterView.jsx`
- `frontend/test/logCache.js` (new, 7 tests; includes one that proves the 300,000-block failure and its fix)
