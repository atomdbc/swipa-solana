// Jupiter Prediction API client (https://developers.jup.ag/docs/prediction).
//
// Calls go straight from the user's browser, so Jupiter sees the user's own
// region. Keyless access is limited to 0.5 requests a second, so every call
// passes through one queue; user actions (order, execute) jump ahead of polls.

export const JUP = 'https://api.jup.ag';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const API_KEY = import.meta.env.VITE_JUP_API_KEY as string | undefined;
const SPACING_MS = API_KEY ? 120 : 2100;

type Job = { run: () => Promise<void>; urgent: boolean };
const queue: Job[] = [];
let busy = false;
let lastAt = 0;

async function pump(): Promise<void> {
  if (busy) return;
  busy = true;
  while (queue.length) {
    const wait = lastAt + SPACING_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const job = queue.shift()!;
    lastAt = Date.now();
    await job.run();
  }
  busy = false;
}

export class JupError extends Error {
  constructor(message: string, readonly code: string | null, readonly status: number) { super(message); }
}

export function jup<T>(path: string, init: RequestInit = {}, urgent = false): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const run = async () => {
      try {
        const headers = new Headers(init.headers);
        if (init.body) headers.set('content-type', 'application/json');
        if (API_KEY) headers.set('x-api-key', API_KEY);
        const response = await fetch(`${JUP}${path}`, { ...init, headers, signal: AbortSignal.timeout(15000) });
        const body = await response.json().catch(() => null) as { message?: string; code?: string; error?: string } | null;
        if (!response.ok) {
          reject(new JupError(body?.message ?? body?.error ?? `Jupiter returned ${response.status}`, body?.code ?? null, response.status));
          if (response.status === 429) lastAt = Date.now() + 3000;
          return;
        }
        resolve(body as T);
      } catch (error) {
        reject(error);
      }
    };
    const job = { run, urgent };
    if (urgent) {
      const firstPoll = queue.findIndex((item) => !item.urgent);
      queue.splice(firstPoll === -1 ? queue.length : firstPoll, 0, job);
    } else {
      queue.push(job);
    }
    void pump();
  });
}

// ---------- Types (only the fields this app reads) ----------

export type Market = {
  marketId: string;
  title: string; // "Up" | "Down"
  status: 'open' | 'closed' | 'cancelled';
  result: 'yes' | 'no' | null;
  closeTime: number;
  pricing?: { buyYesPriceUsd: number; sellYesPriceUsd: number; volume?: number };
};

export type PredictionEvent = {
  eventId: string;
  isLive: boolean;
  tags: string[];
  beginAt: string;
  volumeUsd: string;
  metadata: { title: string; slug?: string; closeTime: string };
  markets: Market[];
};

export type Round = {
  eventId: string;
  title: string;
  durationSec: 300 | 900;
  startSec: number;
  endSec: number;
  up: Market;
  down: Market;
};

export type OrderBuild = {
  transaction: string | null;
  execution?: { context: unknown } | null;
  order: {
    orderPubkey: string;
    positionPubkey: string;
    marketId: string;
    contractsDecimal: string;
    maxBuyPriceUsd: string | null;
    orderCostUsd: string;
    newPayoutUsd: string;
    estimatedTotalFeeUsd: string;
    payoutUsd?: string;
  };
};

export type Position = {
  pubkey: string;
  marketId: string;
  isYes: boolean;
  contracts: string;
  contractsDecimal?: string;
  totalCostUsd: string;
  avgPriceUsd: string;
  valueUsd?: string | null;
  markPriceUsd?: string | null;
  payoutUsd: string;
  claimable: boolean;
  claimed: boolean;
  claimedUsd: string;
  openOrders?: number;
  marketMetadata?: { title?: string; status?: string; result?: string | null; closeTime?: number };
  eventMetadata?: { title?: string };
};

export type HistoryItem = {
  id?: number | string;
  eventType: string;
  signature?: string;
  timestamp?: number;
  marketId?: string;
  positionPubkey?: string;
  isBuy?: boolean;
  isYes?: boolean;
  totalCostUsd?: string;
  depositAmountUsd?: string;
  feeUsd?: string | null;
  payoutAmountUsd?: string;
  filledContracts?: string;
  avgFillPriceUsd?: string;
  eventMetadata?: { title?: string; beginAt?: string | number };
  marketMetadata?: { title?: string; result?: string | null; closeTime?: number };
};

// ---------- Rounds ----------

function toRound(event: PredictionEvent): Round | null {
  const durationSec = event.tags.includes('15m') ? 900 : event.tags.includes('5m') ? 300 : null;
  if (!durationSec) return null;
  const up = event.markets.find((m) => m.title.toLowerCase() === 'up');
  const down = event.markets.find((m) => m.title.toLowerCase() === 'down');
  const startSec = Math.round(Number(event.beginAt));
  if (!up || !down || !Number.isFinite(startSec)) return null;
  return { eventId: event.eventId, title: event.metadata.title, durationSec, startSec, endSec: startSec + durationSec, up, down };
}

const ROUNDS_PATH = '/prediction/v1/events?category=crypto&subcategory=btc&includeMarkets=true&start=0&end=20';

export async function fetchRounds(filter: 'live' | 'upcoming'): Promise<Round[]> {
  const body = await jup<{ data: PredictionEvent[] }>(`${ROUNDS_PATH}&filter=${filter}`);
  return body.data.map(toRound).filter((round): round is Round => round !== null);
}

export async function fetchRound(eventId: string): Promise<Round | null> {
  const event = await jup<PredictionEvent>(`/prediction/v1/events/${encodeURIComponent(eventId)}?includeMarkets=true`);
  return toRound(event);
}

// ---------- Trading ----------

export function buildBuy(ownerPubkey: string, marketId: string, usd: number): Promise<OrderBuild> {
  return jup<OrderBuild>('/prediction/v1/orders', {
    method: 'POST',
    body: JSON.stringify({
      ownerPubkey,
      marketId,
      isYes: true, // Up and Down are separate markets; each is bought on its YES side
      isBuy: true,
      depositAmount: String(Math.round(usd * 1_000_000)),
      depositMint: USDC_MINT,
    }),
  }, true);
}

export function execute(signedTransaction: string, context: unknown): Promise<{ status: string; signature: string | null; error: unknown }> {
  return jup('/prediction/v1/execute', {
    method: 'POST',
    body: JSON.stringify({ signedTransaction, context }),
  }, true);
}

export function orderStatus(orderPubkey: string): Promise<{ status: string }> {
  return jup(`/prediction/v1/orders/status/${orderPubkey}`, {}, true);
}

export function buildClaim(positionPubkey: string, ownerPubkey: string): Promise<{ transaction?: string; message?: string }> {
  return jup(`/prediction/v1/positions/${positionPubkey}/claim`, { method: 'POST', body: JSON.stringify({ ownerPubkey }) }, true);
}

export async function fetchPositions(ownerPubkey: string): Promise<Position[]> {
  const body = await jup<{ data: Position[] }>(`/prediction/v1/positions?ownerPubkey=${ownerPubkey}`);
  return body.data ?? [];
}

export async function fetchHistory(ownerPubkey: string): Promise<HistoryItem[]> {
  const body = await jup<{ data: HistoryItem[] }>(`/prediction/v1/history?ownerPubkey=${ownerPubkey}&start=0&end=50`);
  return body.data ?? [];
}

export async function fetchBalances(ownerPubkey: string): Promise<{ usdc: number; sol: number }> {
  const body = await jup<{ uiAmount?: number; tokens?: Record<string, Array<{ uiAmount?: number }>> }>(`/ultra/v1/holdings/${ownerPubkey}`);
  const usdc = (body.tokens?.[USDC_MINT] ?? []).reduce((sum, account) => sum + (account.uiAmount ?? 0), 0);
  return { usdc, sol: body.uiAmount ?? 0 };
}

// ---------- Helpers ----------

export const micro = (value: string | number | null | undefined): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n / 1_000_000 : 0;
};

/** Jupiter's published fee table: 0.07 × contracts × p × (1 − p), rounded up to the cent. */
export function estimateFee(contracts: number, price: number): number {
  return Math.ceil(0.07 * contracts * price * (1 - price) * 100 - 1e-9) / 100;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
