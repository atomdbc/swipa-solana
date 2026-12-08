import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchBalances, fetchHistory, fetchPositions, fetchRound, fetchRounds, type HistoryItem, type Position, type Round } from './jup';

export function useNow(intervalMs = 250): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

/**
 * The round being traded for a duration: the one running now, or, between
 * rounds, the next one. Jupiter lists rounds about two hours ahead and its
 * "live" list lags round boundaries by a few seconds, so the upcoming list
 * fills the gap and a stale round is re-read by its id.
 */
export function useRound(durationSec: 300 | 900) {
  const [rounds, setRounds] = useState<Map<string, Round>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const now = useNow(1000);
  const nowSec = Math.floor(now / 1000);

  const merge = useCallback((list: Round[]) => {
    setRounds((previous) => {
      const next = new Map(previous);
      for (const round of list) next.set(round.eventId, round);
      for (const [id, round] of next) if (round.endSec < Date.now() / 1000 - 1800) next.delete(id);
      return next;
    });
  }, []);

  useEffect(() => {
    let stop = false;
    const live = async () => {
      try { merge(await fetchRounds('live')); setError(null); setLoaded(true); }
      catch (err) { setError(err instanceof Error ? err.message : 'Jupiter is not responding.'); }
      if (!stop) timer = setTimeout(live, 5000);
    };
    const upcoming = async () => {
      try { merge(await fetchRounds('upcoming')); setLoaded(true); } catch { /* the live poll reports errors */ }
      if (!stop) upcomingTimer = setTimeout(upcoming, 60000);
    };
    let timer = setTimeout(live, 0);
    let upcomingTimer = setTimeout(upcoming, 0);
    return () => { stop = true; clearTimeout(timer); clearTimeout(upcomingTimer); };
  }, [merge]);

  const candidates = [...rounds.values()].filter((r) => r.durationSec === durationSec);
  const current = candidates.find((r) => r.startSec <= nowSec && nowSec < r.endSec) ?? null;
  const next = candidates.filter((r) => r.startSec > nowSec).sort((a, b) => a.startSec - b.startSec)[0] ?? null;
  const round = current ?? next;

  // Refresh the selected round by id when the live list has not caught up with it.
  const lastRefresh = useRef(0);
  useEffect(() => {
    if (!current || Date.now() - lastRefresh.current < 5000) return;
    const listedLive = current.up.pricing && current.up.status === 'open';
    if (listedLive && nowSec - current.startSec > 8) return;
    lastRefresh.current = Date.now();
    void fetchRound(current.eventId).then((fresh) => fresh && merge([fresh])).catch(() => undefined);
  }, [current, nowSec, merge]);

  return { round, isCurrent: Boolean(current), now, error, loaded };
}

export type PricePoint = { t: number; p: number };
export type BtcState = { start: number | null; now: number | null; close: number | null; completed: boolean; points: PricePoint[]; stale: boolean; error: string | null };

/** The round's start price and the live Chainlink 60-second average, via /api/btc. */
export function useBtc(round: Round | null): BtcState {
  const [state, setState] = useState<BtcState>({ start: null, now: null, close: null, completed: false, points: [], stale: true, error: null });
  const key = round ? `${round.startSec}:${round.durationSec}` : '';

  useEffect(() => {
    setState({ start: null, now: null, close: null, completed: false, points: [], stale: true, error: null });
    if (!round) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      let delay = 2000;
      try {
        const response = await fetch(`/api/btc?start=${round.startSec}&dur=${round.durationSec}`, { signal: AbortSignal.timeout(6000) });
        const body = await response.json() as { start: number | null; now: number | null; close: number | null; completed: boolean; at: number; error?: string };
        if (!response.ok) throw new Error(body.error ?? 'price relay failed');
        if (stop) return;
        setState((previous) => {
          const points = previous.points.slice();
          if (body.start && !points.length) points.push({ t: round.startSec * 1000, p: body.start });
          if (body.now && (!points.length || body.at > points[points.length - 1].t)) points.push({ t: body.at, p: body.now });
          return { start: body.start, now: body.now, close: body.close, completed: body.completed, points: points.slice(-600), stale: false, error: null };
        });
        if (body.completed) delay = 60000;
        else if (Date.now() / 1000 < round.startSec) delay = Math.min(5000, Math.max(1000, round.startSec * 1000 - Date.now() + 1500));
      } catch (err) {
        // One slow read is normal; only call it stale after 8 s without a price.
        if (!stop) setState((previous) => ({
          ...previous,
          stale: Date.now() - (previous.points[previous.points.length - 1]?.t ?? 0) > 8000,
          error: err instanceof Error ? err.message : 'price relay failed',
        }));
        delay = 3000;
      }
      if (!stop) timer = setTimeout(tick, delay);
    };
    void tick();
    // Backfill the part of the round that ran before the page opened.
    if (Date.now() / 1000 > round.startSec + 15) {
      void fetch(`/api/btc?start=${round.startSec}&dur=${round.durationSec}&history=1`, { signal: AbortSignal.timeout(8000) })
        .then((r) => r.json() as Promise<{ points?: PricePoint[] }>)
        .then(({ points: past = [] }) => {
          if (stop || !past.length) return;
          setState((previous) => {
            const merged = [...past, ...previous.points].sort((a, b) => a.t - b.t);
            const unique = merged.filter((p, i) => i === 0 || p.t !== merged[i - 1].t);
            return { ...previous, points: unique.slice(-600) };
          });
        })
        .catch(() => undefined);
    }
    return () => { stop = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return state;
}

/** Wallet balances, positions and history, refreshed on a slow cycle and on demand. */
export function useAccount(address: string | null) {
  const [usdc, setUsdc] = useState<number | null>(null);
  const [sol, setSol] = useState<number | null>(null);
  const [positions, setPositions] = useState<Position[]>([]);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    setUsdc(null); setSol(null); setPositions([]); setHistory([]);
  }, [address]);

  useEffect(() => {
    if (!address) return;
    let stop = false;
    let positionsTimer: ReturnType<typeof setTimeout>;
    let balanceTimer: ReturnType<typeof setTimeout>;
    const loadPositions = async () => {
      try { const list = await fetchPositions(address); if (!stop) setPositions(list); } catch { /* keep last */ }
      try { const list = await fetchHistory(address); if (!stop) setHistory(list); } catch { /* keep last */ }
      if (!stop) positionsTimer = setTimeout(loadPositions, 12000);
    };
    const loadBalances = async () => {
      try { const b = await fetchBalances(address); if (!stop) { setUsdc(b.usdc); setSol(b.sol); } } catch { /* keep last */ }
      if (!stop) balanceTimer = setTimeout(loadBalances, 30000);
    };
    void loadBalances();
    void loadPositions();
    return () => { stop = true; clearTimeout(positionsTimer); clearTimeout(balanceTimer); };
  }, [address, version]);

  return { usdc, sol, positions, history, refresh };
}
