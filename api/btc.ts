// Round price relay.
//
// Jupiter's BTC Up/Down rounds resolve on Chainlink's 60-second BTC/USD
// average (TWAP): Up wins when the average at the end of the round is at or
// above the average at the start. The only keyless source of that series is
// Polymarket's crypto-price endpoint, which a browser cannot call (no CORS).
// This function reads it server-side and returns the round's start price,
// the current 60-second average and, once the round is over, the close.

const SOURCE = 'https://polymarket.com/api/crypto/crypto-price';
const VARIANT: Record<number, string> = { 300: 'fiveminute', 900: 'fifteen' };

type Upstream = { openPrice?: number | null; closePrice?: number | null; completed?: boolean };

function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');
}

async function read(startSec: number, durSec: number): Promise<Upstream> {
  const url = new URL(SOURCE);
  url.searchParams.set('symbol', 'BTC');
  url.searchParams.set('eventStartTime', iso(startSec));
  url.searchParams.set('variant', VARIANT[durSec] ?? 'fiveminute');
  url.searchParams.set('endDate', iso(startSec + durSec));
  url.searchParams.set('twapEnabled', 'true');
  url.searchParams.set('twapLookbackSeconds', '60');
  const response = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'Swipa/1.0' },
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) throw new Error(`price source returned ${response.status}`);
  return (await response.json()) as Upstream;
}

function price(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function json(body: unknown, status = 200, cache = 'public, s-maxage=1, stale-while-revalidate=2'): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': cache,
      'access-control-allow-origin': '*',
    },
  });
}

export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const start = Number(params.get('start'));
  const dur = Number(params.get('dur') ?? 300);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(start) || start % 300 !== 0 || !(dur in VARIANT)
    || start < nowSec - 3 * 86400 || start > nowSec + 86400) {
    return json({ error: 'start must be a round start (unix seconds, multiple of 300) and dur 300 or 900' }, 400, 'no-store');
  }
  // The current second's average is sometimes not published yet; one second back is.
  const sampleSec = nowSec - 1;
  const live = sampleSec >= start && sampleSec < start + dur;
  if (params.get('history') === '1') {
    // Up to 24 evenly spaced samples from the round start to now, for the chart.
    const until = Math.min(sampleSec, start + dur);
    if (until <= start) return json({ points: [] }, 200, 'public, s-maxage=5');
    const step = Math.max(10, Math.ceil((until - start) / 24));
    const seconds: number[] = [];
    for (let s = start; s <= until; s += step) seconds.push(s);
    const results = await Promise.allSettled(seconds.map((s) => read(s, 300)));
    const points = results.flatMap((r, i) => {
      const p = r.status === 'fulfilled' ? price(r.value.openPrice) : null;
      return p ? [{ t: seconds[i] * 1000, p }] : [];
    });
    return json({ points }, 200, 'public, s-maxage=8, stale-while-revalidate=10');
  }
  try {
    const [round, current] = await Promise.all([
      start <= sampleSec ? read(start, dur) : Promise.resolve<Upstream>({}),
      live ? read(sampleSec, 300) : Promise.resolve<Upstream>({}),
    ]);
    const close = price(round.closePrice);
    const completed = round.completed === true && close !== null;
    return json({
      start: price(round.openPrice),
      now: completed ? close : price(current.openPrice),
      close: completed ? close : null,
      completed,
      at: (completed ? start + dur : sampleSec) * 1000,
      source: 'Chainlink BTC/USD 60-second average',
    }, 200, completed ? 'public, s-maxage=3600' : undefined);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : 'price source failed' }, 502, 'no-store');
  }
}
