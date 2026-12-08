# Swipa on Solana

One Up or Down call on a live Bitcoin round, paid in USDC from your own Solana wallet. If you're right, the winnings go back to that wallet.

**Live:** https://swipa-solana.vercel.app (open it inside Phantom or Solflare on a phone, or in a desktop browser with the wallet extension)

<img src="docs/trade-screen-light.jpg" alt="Swipa trade screen: a live 5-minute Bitcoin round, the price to beat, and one-tap Up or Down" width="320">

Swipa already runs as a Telegram app for Nigerian traders making five-minute Bitcoin calls on Polymarket. Many of them come from offshore "binary options" brokers that hold the money, set the price and decide when a withdrawal goes through. This build moves the core Swipa flow onto Solana:

- **Your wallet, not our account.** You connect Phantom or Solflare and sign every trade. Swipa holds no keys and no balances.
- **A price you can check.** Each round is settled on Chainlink's 60-second BTC/USD average at the start and end of the round. The app shows that same number, not a house price.
- **Payouts you can see.** A winning share pays $1 in USDC to your wallet. You can collect it straight away, or Jupiter pays it automatically within 24 hours. Every buy and payout is a Solana transaction with a Solscan link.

## Built during the hackathon (8 December 2026)

Everything in this repository was written during the Solana Perps & Prediction Markets hackathon. Nothing here existed before the event. The existing Swipa product (Telegram, Polymarket, Privy) is a separate codebase and was not changed.

| Piece | What it does |
| - | - |
| `src/jup.ts` | Jupiter Prediction API client. It discovers the live 5- and 15-minute BTC rounds, builds the buy order (`POST /orders`), sends the signed transaction to `POST /execute`, then tracks the fill, positions, history and claims. All calls go through one rate-limited queue, so the app works without an API key. |
| `src/wallet.ts` | Wallet Standard connection with no adapter library. It passes Jupiter's unsigned transaction bytes to the wallet and gets signed bytes back. On phones it offers "Open in Phantom" and "Open in Solflare" deep links. |
| `api/btc.ts` | Price relay for the round's start price, the live Chainlink 60-second average and the close, plus a short history for the chart. |
| `api/send.ts` | Sends a payout claim the user has already signed. Public Solana RPC rejects browser origins. |
| `src/App.tsx`, `src/Chart.tsx` | The Swipa trade screen (countdown, price vs. price to beat, live chart, one-tap Up/Down with stake and payout) and a "Your calls" history with wins, losses, net result and Solscan links. |

## How a call works

1. The app reads the current round from `GET /prediction/v1/events?category=crypto&subcategory=btc&filter=live`. Up and Down are separate markets, and each is bought on its YES side.
2. You pick a side and an amount (minimum $5). Jupiter returns an unsigned transaction, and your wallet shows it for approval.
3. The signed transaction goes to Jupiter's `/execute`. Jupiter's keepers fill it on the underlying market, and the app polls the order until it is filled or refunded.
4. When the round closes, the market settles on the Chainlink average. A winning position becomes claimable: you can collect it in the app, or Jupiter pays it automatically within 24 hours.

## Honest limits

- **Where the liquidity comes from.** The 5- and 15-minute BTC rounds tradable through Jupiter today are Polymarket markets routed through Jupiter's Prediction API. Jupiter's own Solana-native rounds (Jupiter Forecast, program `2sVcg2dBSUzXkmdZ8M5cp1LbnzDrWJmr6hktkHwB8nY3`) had no on-chain activity after 6 Dec 2026 06:45 UTC, so this build could not use them. When Forecast rounds run again, the same screen can trade them through the same API (provider `bisonfi`).
- **The live price trails spot.** "Bitcoin · 60s average" is the settlement series, so it lags the exchange spot price by up to about half a minute. The market price of Up and Down reacts to spot first.
- **Fees.** Fees follow Jupiter's published table (about 0.07 × shares × p × (1 − p), rounded up to the cent). The payout shown before you buy is an estimate; the fill decides it.
- **Regions.** Jupiter rejects buy orders from US, South Korean and Australian IP addresses.
- **No edge is claimed.** Swipa does not tell you which side to pick and does not promise profit.

## Run it

```sh
npm install
npm run dev        # http://localhost:5188, with /api served by Vite
npm run build
```

Optional: set `VITE_JUP_API_KEY` to use a Jupiter API key. Without one, requests are spaced to Jupiter's keyless limit of 0.5 per second. Deploy to Vercel as is: `api/*.ts` become functions.
