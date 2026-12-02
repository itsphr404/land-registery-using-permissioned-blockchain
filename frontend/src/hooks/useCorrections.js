import { useCallback, useEffect, useRef, useState } from "react";
import { config } from "../config";
import { getContracts, getReadProvider } from "../lib/contracts";
import { subscribeToBlockPoller } from "../lib/blockPoller";
import { normalizeProposal } from "../lib/corrections";

const MAX_LOADED = 50; // newest first; a pilot never gets near this

// Loads corrections by reading contract state directly. It never reads event logs, so it keeps working on
// RPC plans that limit how far back logs can be queried.
export function useCorrections() {
  const [state, setState] = useState({ enabled: false, loading: true, error: null, proposals: [], settings: null, clock: null });
  const alive = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const provider = getReadProvider(null);
      const contracts = getContracts(provider);
      if (!contracts || !contracts.corrections) {
        if (alive.current) setState({ enabled: false, loading: false, error: null, proposals: [], settings: null, clock: null });
        return;
      }
      const { corrections } = contracts;
      const [count, approvalsRequired, delay, block] = await Promise.all([
        corrections.proposalCount(),
        corrections.approvalsRequired(),
        corrections.delay(),
        provider.getBlock("latest"),
      ]);
      const total = Number(count);
      const ids = Array.from({ length: Math.min(total, MAX_LOADED) }, (_, index) => total - index);
      const raw = await Promise.all(ids.map((id) => corrections.getProposal(id)));
      if (!alive.current) return;
      setState({
        enabled: true,
        loading: false,
        error: null,
        proposals: raw.map((item, index) => normalizeProposal(ids[index], item)),
        settings: { approvalsRequired: Number(approvalsRequired), delay: Number(delay), total },
        // Chain time, so countdowns are right even on a local chain whose clock has been moved forward.
        clock: { chainSeconds: Number(block.timestamp), localMs: Date.now() },
      });
    } catch (error) {
      console.error("Could not load corrections:", error);
      if (alive.current) setState((previous) => ({ ...previous, loading: false, error: "Could not load corrections. Check your connection." }));
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    refresh();
    const unsubscribe = subscribeToBlockPoller(getReadProvider(null), refresh);
    const timer = config.chainId === 31337 ? setInterval(refresh, 4000) : null;
    return () => {
      alive.current = false;
      unsubscribe();
      if (timer) clearInterval(timer);
    };
  }, [refresh]);

  return { ...state, refresh };
}

// The chain's current time in seconds, ticking once a second between refreshes.
export function useChainNow(clock) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  if (!clock) return Math.floor(Date.now() / 1000);
  return Math.floor(clock.chainSeconds + (Date.now() - clock.localMs) / 1000);
}
