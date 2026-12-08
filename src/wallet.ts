// Solana wallets through the Wallet Standard (Phantom, Solflare, Backpack...).
// The app never sees a key: it hands the wallet Jupiter's unsigned
// transaction bytes and gets signed bytes back.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { getWallets } from '@wallet-standard/app';
import type { Wallet, WalletAccount } from '@wallet-standard/base';

const CHAIN = 'solana:mainnet';
const STORAGE_KEY = 'swipa-solana-wallet';

type ConnectFeature = { connect: (input?: { silent?: boolean }) => Promise<{ accounts: readonly WalletAccount[] }> };
type DisconnectFeature = { disconnect: () => Promise<void> };
type EventsFeature = { on: (event: 'change', listener: (props: { accounts?: readonly WalletAccount[] }) => void) => () => void };
type SignFeature = {
  signTransaction: (...inputs: Array<{ account: WalletAccount; transaction: Uint8Array; chain?: string }>) => Promise<ReadonlyArray<{ signedTransaction: Uint8Array }>>;
};

function feature<T>(wallet: Wallet, name: string): T | undefined {
  return (wallet.features as Record<string, unknown>)[name] as T | undefined;
}

function usable(wallet: Wallet): boolean {
  return wallet.chains.some((chain) => chain.startsWith('solana:'))
    && Boolean(feature(wallet, 'standard:connect'))
    && Boolean(feature(wallet, 'solana:signTransaction'));
}

function remember(name: string | null): void {
  try { if (name) localStorage.setItem(STORAGE_KEY, name); else localStorage.removeItem(STORAGE_KEY); } catch { /* storage unavailable */ }
}

function remembered(): string | null {
  try { return localStorage.getItem(STORAGE_KEY); } catch { return null; }
}

export function useSolanaWallet() {
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [account, setAccount] = useState<WalletAccount | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const registry = getWallets();
    const refresh = () => setWallets(registry.get().filter(usable));
    refresh();
    const offRegister = registry.on('register', refresh);
    const offUnregister = registry.on('unregister', refresh);
    return () => { offRegister(); offUnregister(); };
  }, []);

  const connect = useCallback(async (target: Wallet, silent = false) => {
    setConnecting(true);
    setError(null);
    try {
      const { accounts } = await feature<ConnectFeature>(target, 'standard:connect')!.connect(silent ? { silent: true } : undefined);
      const first = accounts.find((a) => a.chains.some((c) => c.startsWith('solana:'))) ?? accounts[0] ?? null;
      if (!first) throw new Error('No Solana account was shared.');
      setWallet(target);
      setAccount(first);
      remember(target.name);
    } catch (err) {
      if (!silent) setError(err instanceof Error ? err.message : 'The wallet did not connect.');
    } finally {
      setConnecting(false);
    }
  }, []);

  // Reconnect silently to the wallet used last time.
  useEffect(() => {
    if (account || !wallets.length) return;
    const name = remembered();
    const previous = name ? wallets.find((w) => w.name === name) : undefined;
    if (previous) void connect(previous, true);
  }, [wallets, account, connect]);

  // Follow account switches inside the wallet.
  useEffect(() => {
    if (!wallet) return;
    const events = feature<EventsFeature>(wallet, 'standard:events');
    if (!events) return;
    return events.on('change', ({ accounts }) => {
      if (!accounts) return;
      setAccount(accounts[0] ?? null);
      if (!accounts.length) { setWallet(null); remember(null); }
    });
  }, [wallet]);

  const disconnect = useCallback(async () => {
    if (wallet) await feature<DisconnectFeature>(wallet, 'standard:disconnect')?.disconnect().catch(() => undefined);
    setWallet(null);
    setAccount(null);
    remember(null);
  }, [wallet]);

  const signTransaction = useCallback(async (transaction: Uint8Array): Promise<Uint8Array> => {
    if (!wallet || !account) throw new Error('Connect a wallet first.');
    const chain = account.chains.includes(CHAIN) ? CHAIN : account.chains.find((c) => c.startsWith('solana:'));
    const [result] = await feature<SignFeature>(wallet, 'solana:signTransaction')!.signTransaction({ account, transaction, chain });
    if (!result?.signedTransaction) throw new Error('The wallet returned no signature.');
    return result.signedTransaction;
  }, [wallet, account]);

  return useMemo(() => ({
    wallets, wallet, address: account?.address ?? null, connecting, error,
    connect, disconnect, signTransaction, clearError: () => setError(null),
  }), [wallets, wallet, account, connecting, error, connect, disconnect, signTransaction]);
}

/** Deep links that open this page inside a phone wallet's own browser. */
export function walletBrowseLinks(): Array<{ name: string; href: string }> {
  const url = encodeURIComponent(window.location.href);
  const ref = encodeURIComponent(window.location.origin);
  return [
    { name: 'Phantom', href: `https://phantom.app/ul/browse/${url}?ref=${ref}` },
    { name: 'Solflare', href: `https://solflare.com/ul/v1/browse/${url}?ref=${ref}` },
  ];
}

export const shortAddress = (address: string) => `${address.slice(0, 4)}…${address.slice(-4)}`;
