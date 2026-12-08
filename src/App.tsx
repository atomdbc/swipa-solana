import { useEffect, useMemo, useState } from 'react';
import { Chart } from './Chart';
import { btc, cents, clock, localTime, money, solscan } from './format';
import {
  buildBuy, buildClaim, estimateFee, execute, fromBase64, JupError, micro, orderStatus, toBase64,
  type HistoryItem, type Position, type Round,
} from './jup';
import { useAccount, useBtc, useRound } from './live';
import { shortAddress, useSolanaWallet, walletBrowseLinks } from './wallet';

const STAKES = [5, 10, 25, 50];
const CLOSING_MS = 15_000;

type Side = 'up' | 'down';
type Flow =
  | { step: 'idle' }
  | { step: 'building' | 'signing' | 'sending' | 'filling'; side: Side; usd: number; signature?: string }
  | { step: 'filled'; side: Side; usd: number; signature: string | null; shares: number; payout: number }
  | { step: 'failed'; message: string };

export function App() {
  const wallet = useSolanaWallet();
  const account = useAccount(wallet.address);
  const [view, setView] = useState<'trade' | 'calls'>('trade');
  const [sheet, setSheet] = useState(false);

  useEffect(() => { if (wallet.address) setSheet(false); }, [wallet.address]);

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <img src="/brand/swipa-logo-192.png" width={28} height={28} alt="" />
          <span className="wordmark">Swipa</span>
          <span className="chain">Solana</span>
        </div>
        {wallet.address ? (
          <button className="wallet-pill" onClick={() => void wallet.disconnect()} title="Disconnect">
            <strong>{account.usdc === null ? '—' : money(account.usdc)}</strong>
            <span>{shortAddress(wallet.address)}</span>
          </button>
        ) : (
          <button className="wallet-pill is-connect" onClick={() => setSheet(true)}>Connect wallet</button>
        )}
      </header>

      <main>
        {view === 'trade'
          ? <Trade wallet={wallet} account={account} onConnect={() => setSheet(true)} />
          : <Calls history={account.history} positions={account.positions} address={wallet.address} onConnect={() => setSheet(true)} />}
      </main>

      <nav className="tabs" aria-label="Sections">
        <button aria-pressed={view === 'trade'} onClick={() => setView('trade')}>Trade</button>
        <button aria-pressed={view === 'calls'} onClick={() => setView('calls')}>Your calls</button>
      </nav>

      {sheet && <ConnectSheet wallet={wallet} onClose={() => setSheet(false)} />}
    </div>
  );
}

type WalletApi = ReturnType<typeof useSolanaWallet>;
type AccountApi = ReturnType<typeof useAccount>;

function Trade({ wallet, account, onConnect }: { wallet: WalletApi; account: AccountApi; onConnect: () => void }) {
  const [duration, setDuration] = useState<300 | 900>(300);
  const { round, isCurrent, now, error, loaded } = useRound(duration);
  const price = useBtc(round);
  const [stake, setStake] = useState(5);
  const [flow, setFlow] = useState<Flow>({ step: 'idle' });

  useEffect(() => {
    if (flow.step !== 'filled' && flow.step !== 'failed') return;
    const id = setTimeout(() => setFlow({ step: 'idle' }), flow.step === 'filled' ? 6000 : 7000);
    return () => clearTimeout(id);
  }, [flow]);

  const endMs = round ? round.endSec * 1000 : 0;
  const startMs = round ? round.startSec * 1000 : 0;
  const left = isCurrent ? endMs - now : startMs - now;
  const closing = isCurrent && left < CLOSING_MS;

  const gap = price.now !== null && price.start !== null ? price.now - price.start : null;
  const leader: Side | null = gap === null ? null : gap >= 0 ? 'up' : 'down';

  const held = useMemo(() => {
    if (!round) return [];
    return account.positions.filter((p) => (p.marketId === round.up.marketId || p.marketId === round.down.marketId) && Number(p.contractsDecimal ?? p.contracts) > 0);
  }, [account.positions, round]);

  const claimable = account.positions.filter((p) => p.claimable && !p.claimed);

  async function buy(side: Side) {
    if (!round) return;
    if (!wallet.address) { onConnect(); return; }
    if (account.usdc !== null && account.usdc < stake) {
      setFlow({ step: 'failed', message: `You have ${money(account.usdc)} USDC. Add USDC to your wallet to buy ${money(stake)}.` });
      return;
    }
    const market = side === 'up' ? round.up : round.down;
    try {
      setFlow({ step: 'building', side, usd: stake });
      const build = await buildBuy(wallet.address, market.marketId, stake);
      if (!build.transaction || !build.execution) throw new Error('Jupiter did not return a transaction to sign.');
      setFlow({ step: 'signing', side, usd: stake });
      const signed = await wallet.signTransaction(fromBase64(build.transaction));
      setFlow({ step: 'sending', side, usd: stake });
      const result = await execute(toBase64(signed), build.execution.context);
      if (result.status !== 'Success' || result.error) throw new Error(typeof result.error === 'string' ? result.error : 'Solana did not accept the order.');
      const signature = result.signature;
      setFlow({ step: 'filling', side, usd: stake, signature: signature ?? undefined });
      let status = 'created';
      for (let i = 0; i < 16 && (status === 'created' || status === 'pending' || status === 'partiallyfilled'); i++) {
        await new Promise((r) => setTimeout(r, i === 0 ? 1500 : 2500));
        try { status = (await orderStatus(build.order.orderPubkey)).status; } catch { /* not indexed yet */ }
      }
      account.refresh();
      if (status === 'failed') throw new Error('The order was not filled. Your USDC was returned.');
      setFlow({
        step: 'filled', side, usd: stake, signature,
        shares: Number(build.order.contractsDecimal), payout: micro(build.order.payoutUsd ?? build.order.newPayoutUsd),
      });
    } catch (err) {
      account.refresh();
      setFlow({ step: 'failed', message: describe(err) });
    }
  }

  async function claim(position: Position) {
    if (!wallet.address) return;
    try {
      const build = await buildClaim(position.pubkey, wallet.address);
      if (build.transaction) {
        const signed = await wallet.signTransaction(fromBase64(build.transaction));
        const response = await fetch('/api/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ signedTransaction: toBase64(signed) }) });
        const body = await response.json() as { signature?: string; error?: string };
        if (!response.ok) throw new Error(body.error ?? 'Solana did not accept the claim.');
      }
      account.refresh();
    } catch (err) {
      setFlow({ step: 'failed', message: describe(err) });
    }
  }

  return (
    <div className="trade">
      <section className="round-bar">
        <div className="segmented" role="group" aria-label="Round length">
          <button aria-pressed={duration === 300} onClick={() => setDuration(300)}>5 min</button>
          <button aria-pressed={duration === 900} onClick={() => setDuration(900)}>15 min</button>
        </div>
        <div className="clock">
          <span>{!round ? (loaded ? 'No round listed' : 'Loading round') : isCurrent ? (closing ? 'Closing' : `Ends ${localTime(round.endSec)}`) : `Starts ${localTime(round.startSec)}`}</span>
          <strong className={closing ? 'is-closing' : ''}>{round ? clock(left) : '—'}</strong>
        </div>
      </section>

      <section className="register">
        <div>
          <span>Bitcoin · 60s average</span>
          <strong className="mono">{btc(price.now)}</strong>
        </div>
        <div>
          <span>Price to beat</span>
          <strong className="mono">{btc(price.start)}</strong>
        </div>
      </section>
      <p className={`gap ${leader ? `is-${leader}` : ''}`}>
        {gap === null
          ? (round && !isCurrent ? 'The price to beat is set when the round starts.' : 'Reading the Chainlink price…')
          : <><strong>{gap >= 0 ? '▲' : '▼'} {money(Math.abs(gap))} {gap >= 0 ? 'above' : 'below'}</strong><span>{leader === 'up' ? 'Up is ahead' : 'Down is ahead'}{price.stale ? ' · reconnecting' : ''}</span></>}
      </p>

      {round && <Chart points={price.points} target={price.start} startMs={startMs} endMs={endMs} now={now} />}
      {!round && <div className="chart chart-placeholder"><p className="chart-empty">{error ?? 'Finding the next Bitcoin round on Jupiter…'}</p></div>}

      {claimable.length > 0 && (
        <div className="notice is-win">
          <span>You won {money(claimable.reduce((s, p) => s + micro(p.payoutUsd), 0))}. Jupiter pays it to your wallet within 24 hours, or collect it now.</span>
          <button onClick={() => void claim(claimable[0])}>Collect</button>
        </div>
      )}

      {held.length > 0 && round && (
        <div className="holding">
          {held.map((p) => {
            const side: Side = p.marketId === round.up.marketId ? 'up' : 'down';
            const shares = Number(p.contractsDecimal ?? p.contracts);
            return (
              <div key={p.pubkey} className={`holding-row is-${side}`}>
                <span>You called <strong>{side === 'up' ? 'Up' : 'Down'}</strong> with {money(micro(p.totalCostUsd))}</span>
                <span>Pays <strong>{money(shares)}</strong> if {side === 'up' ? 'Up' : 'Down'}</span>
              </div>
            );
          })}
        </div>
      )}

      <section className="ticket" aria-live="polite">
        {flow.step === 'idle' ? (
          <>
            <div className="stakes" role="group" aria-label="Amount">
              {STAKES.map((s) => (
                <button key={s} aria-pressed={stake === s} onClick={() => setStake(s)}>${s}</button>
              ))}
            </div>
            <div className="sides">
              {(['up', 'down'] as const).map((side) => (
                <SideButton key={side} side={side} round={round} stake={stake} disabled={!round || closing} onBuy={() => void buy(side)} />
              ))}
            </div>
            <p className="fine">
              {round && !isCurrent ? 'Buying now enters the next round. ' : ''}
              USDC on Solana · you sign every trade · winnings go to your wallet
            </p>
          </>
        ) : flow.step === 'failed' ? (
          <div className="flow is-failed"><strong>Not placed</strong><span>{flow.message}</span><button onClick={() => setFlow({ step: 'idle' })}>OK</button></div>
        ) : flow.step === 'filled' ? (
          <div className={`flow is-done is-${flow.side}`}>
            <strong>{flow.side === 'up' ? 'Up' : 'Down'} · {money(flow.usd)} placed</strong>
            <span>Pays {money(flow.payout || flow.shares)} if {flow.side === 'up' ? 'Up' : 'Down'} wins.</span>
            {flow.signature && <a href={solscan(flow.signature)} target="_blank" rel="noreferrer">View on Solscan</a>}
          </div>
        ) : (
          <div className="flow is-busy">
            <i className="spinner" aria-hidden />
            <strong>{{ building: 'Preparing your order', signing: 'Approve in your wallet', sending: 'Sending to Solana', filling: 'Filling your order' }[flow.step]}</strong>
            <span>{flow.side === 'up' ? 'Up' : 'Down'} · {money(flow.usd)}</span>
          </div>
        )}
      </section>
    </div>
  );
}

function SideButton({ side, round, stake, disabled, onBuy }: { side: Side; round: Round | null; stake: number; disabled: boolean; onBuy: () => void }) {
  const market = round ? (side === 'up' ? round.up : round.down) : null;
  const priceUsd = market?.pricing ? micro(market.pricing.buyYesPriceUsd) : 0;
  const usable = priceUsd > 0.005 && priceUsd < 0.995;
  const fee = usable ? estimateFee(stake / priceUsd, priceUsd) : 0;
  const payout = usable ? (stake - fee) / priceUsd : 0;
  return (
    <button className={`side is-${side}`} disabled={disabled || !usable} onClick={onBuy}>
      <span className="side-name">{side === 'up' ? 'Up' : 'Down'}</span>
      <span className="side-price mono">{usable ? cents(priceUsd) : '—'}</span>
      <span className="side-pays">{usable ? `Pays ≈ ${money(payout)}` : 'No price'}</span>
    </button>
  );
}

function Calls({ history, positions, address, onConnect }: { history: HistoryItem[]; positions: Position[]; address: string | null; onConnect: () => void }) {
  if (!address) {
    return (
      <div className="calls empty">
        <h2>Your calls</h2>
        <p>Every call you make is a Solana transaction you signed. Connect your wallet to see them, with wins, losses and payouts.</p>
        <button className="primary" onClick={onConnect}>Connect wallet</button>
        <HowItWorks />
      </div>
    );
  }
  const fills = history.filter((h) => h.eventType === 'order_filled' && h.isBuy !== false);
  const paid = history.filter((h) => h.eventType === 'payout_claimed');
  const lost = history.filter((h) => h.eventType === 'position_lost');
  const spent = fills.reduce((s, h) => s + micro(h.totalCostUsd ?? h.depositAmountUsd), 0);
  const won = paid.reduce((s, h) => s + micro(h.payoutAmountUsd), 0);
  const open = positions.filter((p) => !p.claimed && p.marketMetadata?.status === 'open');
  const shown = history.filter((h) => ['order_filled', 'payout_claimed', 'position_lost', 'order_failed'].includes(h.eventType));

  return (
    <div className="calls">
      <dl className="summary">
        <div><dt>Calls</dt><dd>{fills.length}</dd></div>
        <div><dt>Won</dt><dd>{paid.length}</dd></div>
        <div><dt>Lost</dt><dd>{lost.length}</dd></div>
        <div><dt>Net</dt><dd className={won - spent >= 0 ? 'is-up' : 'is-down'}>{won - spent >= 0 ? '+' : '−'}{money(Math.abs(won - spent))}</dd></div>
      </dl>
      {open.length > 0 && <p className="fine">{open.length} call{open.length > 1 ? 's' : ''} still running.</p>}
      {shown.length === 0 ? <p className="fine">No calls yet. Your first one will appear here with its Solana transaction.</p> : (
        <ul className="call-list">
          {shown.map((h, i) => (
            <li key={`${h.id ?? i}-${h.signature ?? ''}`}>
              <div>
                <strong>{label(h)}</strong>
                <span>{h.eventMetadata?.title ?? h.marketMetadata?.title ?? 'Bitcoin round'}</span>
              </div>
              <div className="call-right">
                <strong className={h.eventType === 'payout_claimed' ? 'is-up' : h.eventType === 'position_lost' ? 'is-down' : ''}>{amount(h)}</strong>
                {h.signature && <a href={solscan(h.signature)} target="_blank" rel="noreferrer">Solscan</a>}
              </div>
            </li>
          ))}
        </ul>
      )}
      <HowItWorks />
    </div>
  );
}

function label(h: HistoryItem): string {
  const side = h.marketMetadata?.title ?? (h.isYes ? 'Up' : 'Down');
  if (h.eventType === 'order_filled') return `Called ${side}`;
  if (h.eventType === 'payout_claimed') return `Won · paid to wallet`;
  if (h.eventType === 'position_lost') return `Lost`;
  if (h.eventType === 'order_failed') return `Not filled · refunded`;
  return h.eventType;
}

function amount(h: HistoryItem): string {
  if (h.eventType === 'order_filled') return money(micro(h.totalCostUsd ?? h.depositAmountUsd));
  if (h.eventType === 'payout_claimed') return `+${money(micro(h.payoutAmountUsd))}`;
  return '';
}

function HowItWorks() {
  return (
    <section className="how">
      <h3>How it works</h3>
      <ol>
        <li>Pick Up or Down on a live Bitcoin round. Your USDC stays in your own Solana wallet until you approve the trade.</li>
        <li>Jupiter fills the order. The result is decided by Chainlink's 60-second Bitcoin average at the start and end of the round.</li>
        <li>If you're right, each share pays $1 in USDC to your own wallet. Collect it straight away, or Jupiter pays it automatically within 24 hours. Every step is a Solana transaction you can check on Solscan.</li>
      </ol>
    </section>
  );
}

function ConnectSheet({ wallet, onClose }: { wallet: WalletApi; onClose: () => void }) {
  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="sheet" role="dialog" aria-modal="true" aria-label="Connect a wallet" onClick={(e) => e.stopPropagation()}>
        <h2>Connect a Solana wallet</h2>
        <p>Swipa never holds your money. You approve every trade in your wallet, and winnings are paid back to it.</p>
        {wallet.wallets.length > 0 ? (
          <div className="wallet-list">
            {wallet.wallets.map((w) => (
              <button key={w.name} onClick={() => void wallet.connect(w)} disabled={wallet.connecting}>
                <img src={w.icon} width={28} height={28} alt="" />
                <span>{w.name}</span>
              </button>
            ))}
          </div>
        ) : (
          <>
            <p className="fine">No wallet found in this browser. On a phone, open Swipa inside your wallet app:</p>
            <div className="wallet-list">
              {walletBrowseLinks().map((link) => (
                <a key={link.name} href={link.href}><span>Open in {link.name}</span></a>
              ))}
            </div>
          </>
        )}
        {wallet.error && <p className="error">{wallet.error}</p>}
        <button className="text" onClick={onClose}>Not now</button>
      </div>
    </div>
  );
}

function describe(err: unknown): string {
  if (err instanceof JupError) {
    if (err.code === 'INSUFFICIENT_FUNDS') return 'Not enough USDC in this wallet for that amount.';
    if (err.code === 'unsupported_region') return 'Jupiter does not take buy orders from your region.';
    if (err.code === 'no_shares_available') return 'Nobody is selling that side right now. Try a smaller amount or the other side.';
    if (err.status === 429) return 'Jupiter is busy. Try again in a few seconds.';
    return err.message;
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/reject|declin|cancel/i.test(message)) return 'You cancelled in your wallet. Nothing was spent.';
  return message;
}
