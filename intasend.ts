// Minimal IntaSend REST client for Vercel Serverless Functions.
// One base URL serves sandbox and live: the secret key prefix
// (ISSecretKey_test_ vs ISSecretKey_live_) picks the environment automatically.
// Docs: https://developers.intasend.com

const BASE = 'https://api.intasend.com/api/v1';

export class IntaSendError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly definite: boolean,
    readonly body?: unknown
  ) {
    super(message);
  }
}

function detail(body: unknown): string {
  const b = body as { errors?: { detail?: string }[]; detail?: string } | undefined;
  return b?.errors?.[0]?.detail ?? b?.detail ?? 'Request failed';
}

async function call<T>(
  method: 'GET' | 'POST',
  path: string,
  secretKey: string,
  body?: unknown
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    throw new IntaSendError(
      `Network error talking to IntaSend: ${(e as Error).message}`,
      0,
      false
    );
  }
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { detail: text.slice(0, 200) };
  }
  if (!res.ok) {
    throw new IntaSendError(
      detail(json),
      res.status,
      res.status >= 400 && res.status < 500,
      json
    );
  }
  return json as T;
}

export type Invoice = {
  invoice_id: string;
  state: string;
  provider?: string;
  value: string | number;
  currency: string;
  account?: string;
  api_ref?: string | null;
  provider_ref?: string | null;
  failed_reason?: string | null;
  failed_code?: string | null;
};

export async function mpesaStkPush(
  secretKey: string,
  p: { amount: number; phone254: string; apiRef: string }
): Promise<{ invoiceId: string }> {
  const r = await call<{ invoice: { invoice_id: string } }>(
    'POST',
    '/payment/mpesa-stk-push/',
    secretKey,
    {
      amount: p.amount,
      phone_number: p.phone254,
      api_ref: p.apiRef,
    }
  );
  return { invoiceId: r.invoice.invoice_id };
}

export async function paymentStatus(
  secretKey: string,
  invoiceId: string
): Promise<Invoice | null> {
  const r = await call<{ invoice?: Invoice; detail?: string }>(
    'POST',
    '/payment/status/',
    secretKey,
    { invoice_id: invoiceId }
  );
  return r.invoice ?? null;
}

export type PayoutTx = {
  transaction_id: string;
  status: string;
  status_code: string;
  status_description?: string;
  account: string;
  amount: string | number;
  provider_reference?: string | null;
  idempotency_key?: string | null;
};

export type PayoutBatch = {
  file_id: string;
  tracking_id: string;
  status: string;
  status_code: string;
  transactions: PayoutTx[];
};

export async function sendMpesa(
  secretKey: string,
  p: { phone254: string; amount: number; idempotencyKey: string; batchRef: string }
): Promise<PayoutBatch> {
  return call<PayoutBatch>('POST', '/send-money/initiate/', secretKey, {
    currency: 'KES',
    provider: 'MPESA-B2C',
    requires_approval: 'NO',
    batch_reference: p.batchRef,
    transactions: [
      {
        name: 'Pakakumi player',
        account: p.phone254,
        amount: String(p.amount),
        narrative: 'Pakakumi withdrawal',
        idempotency_key: p.idempotencyKey,
      },
    ],
  });
}

export function payoutOutcome(statusCode: string): 'PAID' | 'FAILED' | 'PENDING' {
  if (statusCode === 'TS100') return 'PAID';
  if (statusCode.startsWith('TF') || statusCode.startsWith('TC')) return 'FAILED';
  return 'PENDING';
}
