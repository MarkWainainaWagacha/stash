import crypto from 'node:crypto';

export const BLUEPAY_BASE = 'https://bluepay.co.ke';

export interface BluePayConfig {
  apiSecret: string;
  accountId: string;
  channelId: string;
  callbackUrl?: string;
}

export class BluePayError extends Error {
  status: number;
  errorCode?: string;
  definite: boolean;

  constructor(message: string, status: number, errorCode?: string, definite = true) {
    super(message);
    this.name = 'BluePayError';
    this.status = status;
    this.errorCode = errorCode;
    this.definite = definite;
  }
}

export function getBluePayConfig(): BluePayConfig | null {
  const apiSecret = process.env.BLUEPAY_API_SECRET?.trim();
  const accountId = process.env.BLUEPAY_ACCOUNT_ID?.trim();
  const channelId = process.env.BLUEPAY_CHANNEL_ID?.trim();
  if (!apiSecret || !accountId || !channelId) return null;

  const callbackUrl = process.env.BLUEPAY_CALLBACK_URL?.trim() || undefined;
  return { apiSecret, accountId, channelId, callbackUrl };
}

export function missingBluePayEnv(): string[] {
  const missing: string[] = [];
  if (!process.env.BLUEPAY_API_SECRET?.trim()) missing.push('BLUEPAY_API_SECRET');
  if (!process.env.BLUEPAY_ACCOUNT_ID?.trim()) missing.push('BLUEPAY_ACCOUNT_ID');
  if (!process.env.BLUEPAY_CHANNEL_ID?.trim()) missing.push('BLUEPAY_CHANNEL_ID');
  return missing;
}

function isDefiniteHttpFailure(status: number): boolean {
  return status >= 400 && status < 500;
}

export async function mpesaStkPush(
  cfg: BluePayConfig,
  params: { amount: number; phone254: string; accountRef: string }
): Promise<{
  stkRequestId: string | number | null;
  checkoutRequestId: string | null;
  accountRef: string;
}> {
  const body: Record<string, unknown> = {
    api_secret: cfg.apiSecret,
    account_id: cfg.accountId,
    channel_id: cfg.channelId,
    phone: params.phone254,
    amount: params.amount,
    account_reference: params.accountRef,
  };
  if (cfg.callbackUrl) {
    body.callback_url = cfg.callbackUrl;
  }

  let res: Response;
  try {
    res = await fetch(`${BLUEPAY_BASE}/api/stk_push.php`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new BluePayError((err as Error).message || 'Network error calling BluePay STK', 502, 'NETWORK_ERROR', false);
  }

  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    throw new BluePayError(`Invalid JSON from BluePay (${res.status})`, res.status, undefined, false);
  }

  if (!res.ok || data.ok === false || data.success === false) {
    const msg = String(data.message || data.error || `BluePay STK failed (${res.status})`);
    const errorCode = typeof data.error_code === 'string' ? data.error_code : undefined;
    throw new BluePayError(msg, res.status, errorCode, isDefiniteHttpFailure(res.status));
  }

  return {
    stkRequestId: (data.stk_request_id as string | number | undefined) ?? null,
    checkoutRequestId: typeof data.checkout_request_id === 'string' ? data.checkout_request_id : null,
    accountRef: typeof data.account_reference === 'string' ? data.account_reference : params.accountRef,
  };
}

export async function sendMpesaPayout(
  cfg: BluePayConfig,
  params: { phone254: string; amount: number; reference: string; description?: string }
): Promise<{
  payoutId: string | null;
  status: string;
  transactionFee: number | null;
}> {
  const body: Record<string, unknown> = {
    api_secret: cfg.apiSecret,
    account_id: cfg.accountId,
    channel_id: cfg.channelId,
    phone: params.phone254,
    amount: params.amount,
    reference: params.reference,
    description: params.description || 'Pakakumi withdrawal',
  };
  if (cfg.callbackUrl) {
    body.callbackUrl = cfg.callbackUrl;
  }

  let res: Response;
  try {
    res = await fetch(`${BLUEPAY_BASE}/api/v1/b2c/payouts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new BluePayError((err as Error).message || 'Network error calling BluePay B2C', 502, 'NETWORK_ERROR', false);
  }

  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    throw new BluePayError(`Invalid JSON from BluePay B2C (${res.status})`, res.status, undefined, false);
  }

  if (!res.ok || data.ok === false || data.success === false) {
    const msg = String(data.message || data.error || `BluePay B2C failed (${res.status})`);
    const errorCode = typeof data.error_code === 'string' ? data.error_code : undefined;
    throw new BluePayError(msg, res.status, errorCode, isDefiniteHttpFailure(res.status));
  }

  const inner = (data.data && typeof data.data === 'object' ? data.data : {}) as Record<string, unknown>;
  const payout = (inner.payout && typeof inner.payout === 'object' ? inner.payout : inner) as Record<string, unknown>;

  const feeRaw = payout.transaction_fee ?? data.transaction_fee;
  const transactionFee = typeof feeRaw === 'number' && Number.isFinite(feeRaw) ? feeRaw : null;

  return {
    payoutId: typeof payout.id === 'string' ? payout.id : (typeof data.payout_id === 'string' ? data.payout_id : null),
    status: typeof payout.status === 'string' ? payout.status.toUpperCase() : 'PENDING',
    transactionFee,
  };
}

/**
 * Verifies BluePay's X-BluePay-Signature header (`v1=<hex_hmac_sha256>`)
 * over the exact raw request bytes using the API secret (or optional webhook secret override).
 */
export function verifyBluePaySignature(rawBody: Buffer, headerValue: string | undefined, secret: string): boolean {
  if (!headerValue || !secret) return false;
  const match = /^v1=([a-f0-9]{64})$/i.exec(headerValue.trim());
  if (!match) return false;

  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(match[1].toLowerCase(), 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
