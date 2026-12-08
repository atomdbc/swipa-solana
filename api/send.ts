// Sends a transaction the user has already signed in their own wallet.
//
// Jupiter submits buy orders itself (POST /execute). A payout claim is the one
// transaction the app has to send to Solana directly, and public Solana RPC
// rejects browser origins, so it goes through here. Only fully signed
// transactions are accepted; this function holds no keys and signs nothing.

const RPC = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export async function POST(request: Request): Promise<Response> {
  let signedTransaction: unknown;
  try {
    ({ signedTransaction } = (await request.json()) as { signedTransaction?: unknown });
  } catch {
    return json({ error: 'invalid JSON' }, 400);
  }
  if (typeof signedTransaction !== 'string' || signedTransaction.length < 100 || signedTransaction.length > 2000
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(signedTransaction)) {
    return json({ error: 'signedTransaction must be a base64 Solana transaction' }, 400);
  }
  const response = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'sendTransaction',
      params: [signedTransaction, { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 5 }],
    }),
    signal: AbortSignal.timeout(10000),
  });
  const body = (await response.json().catch(() => null)) as { result?: string; error?: { message?: string } } | null;
  if (!body?.result) return json({ error: body?.error?.message ?? `RPC returned ${response.status}` }, 502);
  return json({ signature: body.result });
}
