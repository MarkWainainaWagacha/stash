// Minimal IntaSend REST client (Node 24 built-in fetch).
// One base URL serves sandbox and live: the secret key prefix (ISSecretKey_test_ / ISSecretKey_live_) picks the environment.
// Docs: https://developers.intasend.com

const BASE = 'https://api.intasend.com/api/v1';

/** `definite` = IntaSend answered with a 4xx, so the request was rejected and nothing happened.
 *  Not definite (timeout, network error, 5xx) = we cannot know whether it went through. */
export class IntaSendError extends Error {
  constructor(message: string, readonly status: number, readonly definite: boolean, readonly body?: unknown) {
    super(message);
  }
}

function detail(body: unknown): string {
  const b = body as { errors?: { detail?: string }[]; detail?: string } | undefined;
  return b?.errors?.[0]?.detail ?? b?.detail ?? 'Request failed';
}

async function call<T>(method: 'GET' | 'POST', path: string, secretKey: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    throw new IntaSendError(`Network error talking to IntaSend: ${(e as Error).message}`, 0, false);
  }
  const text = await res.text();
  let json: unknown;
  try { json = text ? JSON.parse(text) : {}; } catch { json = { detail: text.slice(0, 200) }; }
  if (!res.ok) throw new IntaSendError(detail(json), res.status, res.status >= 400 && res.status < 500, json);
  return json as T;
}

// ---- Collections (deposits) ----
export type Invoice = {
  invoice_id: string; state: string; provider?: string; value: string | number; currency: string;
  account?: string; api_ref?: string | null; provider_ref?: string | null; failed_reason?: string | null; failed_code?: string | null;
};

export async function mpesaStkPush(key: string, p: { amount: number; phone254: string; apiRef: string }): Promise<{ invoiceId: string }> {
  const r = await call<{ invoice: { invoice_id: string } }>('POST', '/payment/mpesa-stk-push/', key, {
    amount: p.amount, phone_number: p.phone254, api_ref: p.apiRef,
  });
  return { invoiceId: r.invoice.invoice_id };
}

/** Returns null when IntaSend says the invoice does not exist. */
export async function paymentStatus(key: string, invoiceId: string): Promise<Invoice | null> {
  const r = await call<{ invoice?: Invoice; detail?: string }>('POST', '/payment/status/', key, { invoice_id: invoiceId });
  return r.invoice ?? null;
}

// ---- Send money (withdrawals) ----
export type PayoutTx = {
  transaction_id: string; status: string; status_code: string; status_description?: string;
  account: string; amount: string | number; provider_reference?: string | null; idempotency_key?: string | null;
};
export type PayoutBatch = { file_id: string; tracking_id: string; status: string; status_code: string; transactions: PayoutTx[] };

export async function sendMpesa(key: string, p: { phone254: string; amount: number; idempotencyKey: string; batchRef: string }): Promise<PayoutBatch> {
  return call<PayoutBatch>('POST', '/send-money/initiate/', key, {
    currency: 'KES',
    provider: 'MPESA-B2C',
    requires_approval: 'NO', // our own server already validated and reserved the funds
    batch_reference: p.batchRef,
    transactions: [{ name: 'Pakakumi player', account: p.phone254, amount: String(p.amount), narrative: 'Pakakumi withdrawal', idempotency_key: p.idempotencyKey }],
  });
}

export async function sendMoneyStatus(key: string, trackingId: string): Promise<PayoutBatch> {
  return call<PayoutBatch>('POST', '/send-money/status/', key, { tracking_id: trackingId });
}

/** Find a payout transaction by the idempotency key we sent (used when initiate's outcome is unknown). */
export async function findPayoutByKey(key: string, idempotencyKey: string): Promise<PayoutTx | null> {
  const r = await call<{ results?: PayoutTx[] }>('GET', `/send-money/transactions/?idempotency_key=${encodeURIComponent(idempotencyKey)}`, key);
  return r.results?.[0] ?? null;
}

/** TS100 = paid. TF* / TC* = failed or cancelled. Anything else is still in flight. */
export function payoutOutcome(statusCode: string): 'PAID' | 'FAILED' | 'PENDING' {
  if (statusCode === 'TS100') return 'PAID';
  if (statusCode.startsWith('TF') || statusCode.startsWith('TC')) return 'FAILED';
  return 'PENDING';
}

/** Cancel a batch that has not started sending (for example one stuck on BF105 low balance). */
export async function cancelBatch(key: string, fileId: string): Promise<void> {
  await call<unknown>('POST', '/send-money/cancel/', key, { file_id: fileId });
}
