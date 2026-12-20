import type { VercelRequest, VercelResponse } from '@vercel/node';
import { FieldValue, getAdminDb } from './_lib/firebaseAdmin';
import { verifyBluePaySignature } from './_lib/bluepay';

export const config = {
  api: {
    bodyParser: false,
  },
};

async function readRawBody(req: VercelRequest): Promise<Buffer> {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');

  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // BluePay signs webhooks with your API secret (optional override supported).
  const signingSecret = (process.env.BLUEPAY_WEBHOOK_SECRET || process.env.BLUEPAY_API_SECRET || '').trim();
  if (!signingSecret) {
    return res.status(500).json({ error: 'BLUEPAY_API_SECRET is not configured in Vercel.' });
  }

  const rawBody = await readRawBody(req);
  const sigHeader = (req.headers['x-bluepay-signature'] as string | undefined) || undefined;
  if (!verifyBluePaySignature(rawBody, sigHeader, signingSecret)) {
    return res.status(401).json({ error: 'Invalid BluePay webhook signature' });
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
  } catch {
    return res.status(400).json({ error: 'Invalid JSON payload' });
  }

  const eventName = String(payload.event || req.headers['x-bluepay-event'] || '').toLowerCase();
  const data = (payload.data && typeof payload.data === 'object' ? payload.data : payload) as Record<string, unknown>;

  const db = getAdminDb();

  try {
    // 1. B2C payout webhook events
    if (eventName === 'mpesa.b2c.success' || eventName === 'mpesa.b2c.failed') {
      const externalRef = typeof data.external_reference === 'string'
        ? data.external_reference
        : (typeof data.reference === 'string' ? data.reference : null);
      const payoutId = typeof data.id === 'string' ? data.id : null;

      let wdDoc = externalRef ? await db.collection('withdrawals').doc(externalRef).get() : null;
      if ((!wdDoc || !wdDoc.exists) && payoutId) {
        const q = await db.collection('withdrawals').where('payoutId', '==', payoutId).limit(1).get();
        wdDoc = q.empty ? null : q.docs[0];
      }

      if (wdDoc && wdDoc.exists) {
        if (eventName === 'mpesa.b2c.success') {
          await wdDoc.ref.update({
            status: 'PAID',
            providerRef: typeof data.mpesa_receipt === 'string' ? data.mpesa_receipt : null,
            updatedAt: FieldValue.serverTimestamp(),
          });
        } else {
          await db.runTransaction(async (tx) => {
            const fresh = await tx.get(wdDoc!.ref);
            const wd = fresh.data() || {};
            if (wd.status === 'FAILED' || wd.status === 'PAID') return; // idempotent

            const refundAmount = Number(wd.amount || 0);
            const userRef = db.collection('users').doc(wd.uid);
            const userSnap = await tx.get(userRef);
            const cur = typeof userSnap.data()?.balance === 'number' ? userSnap.data()!.balance : 0;
            const refunded = Math.round((cur + refundAmount) * 100) / 100;

            tx.update(userRef, { balance: refunded, updatedAt: FieldValue.serverTimestamp() });
            tx.update(wdDoc!.ref, {
              status: 'FAILED',
              failedReason: String(data.result_desc || data.reason || data.error || 'B2C failed'),
              updatedAt: FieldValue.serverTimestamp(),
            });
            tx.set(userRef.collection('ledger').doc(), {
              uid: wd.uid,
              type: 'WITHDRAWAL_REFUND',
              amount: refundAmount,
              withdrawalId: wdDoc!.id,
              balanceAfter: refunded,
              createdAt: FieldValue.serverTimestamp(),
            });
          });
        }
      }

      return res.status(200).json({ ok: true });
    }

    // 2. Ignore B2C wallet top-up confirmation events (not player deposits)
    if (eventName === 'mpesa.b2c_wallet_topup.received') {
      return res.status(200).json({ ok: true, ignored: true });
    }

    // 3. Collection (player deposit) webhook from BluePay STK Push
    const accountRef = typeof data.account_reference === 'string'
      ? data.account_reference
      : (typeof data.external_reference === 'string' ? data.external_reference : null);
    const checkoutRequestId = typeof data.checkout_request_id === 'string'
      ? data.checkout_request_id
      : null;

    const status = String(data.status || '').toUpperCase();
    const isPaid = eventName === 'mpesa.payment.received'
      || status === 'SUCCESS'
      || status === 'COMPLETED'
      || data.paid === true;
    const isFailed = eventName === 'mpesa.payment.failed' || status === 'FAILED' || status === 'CANCELLED';

    if (accountRef || checkoutRequestId) {
      let depDoc = accountRef ? await db.collection('deposits').doc(accountRef).get() : null;
      if ((!depDoc || !depDoc.exists) && checkoutRequestId) {
        const q = await db.collection('deposits').where('checkoutRequestId', '==', checkoutRequestId).limit(1).get();
        depDoc = q.empty ? null : q.docs[0];
      }

      if (depDoc && depDoc.exists) {
        if (isPaid) {
          await db.runTransaction(async (tx) => {
            const fresh = await tx.get(depDoc!.ref);
            const dep = fresh.data() || {};
            if (dep.status === 'COMPLETED') return; // idempotent

            const expectedAmount = Number(dep.amount) || 0;
            const reportedAmount = data.amount !== undefined ? Number(data.amount) : expectedAmount;
            if (!Number.isFinite(reportedAmount) || reportedAmount < expectedAmount) {
              throw new Error(`Deposit amount mismatch: expected ${expectedAmount}, got ${reportedAmount}`);
            }

            const userRef = db.collection('users').doc(dep.uid);
            const userSnap = await tx.get(userRef);
            const cur = typeof userSnap.data()?.balance === 'number' ? userSnap.data()!.balance : 0;
            const nextBalance = Math.round((cur + expectedAmount) * 100) / 100;

            tx.update(userRef, {
              balance: nextBalance,
              updatedAt: FieldValue.serverTimestamp(),
            });
            tx.update(depDoc!.ref, {
              status: 'COMPLETED',
              providerRef: typeof data.mpesa_receipt === 'string' ? data.mpesa_receipt : null,
              updatedAt: FieldValue.serverTimestamp(),
            });
            tx.set(userRef.collection('ledger').doc(), {
              uid: dep.uid,
              type: 'DEPOSIT',
              amount: expectedAmount,
              depositId: depDoc!.id,
              balanceAfter: nextBalance,
              createdAt: FieldValue.serverTimestamp(),
            });
          });
        } else if (isFailed) {
          await db.runTransaction(async (tx) => {
            const fresh = await tx.get(depDoc!.ref);
            const dep = fresh.data() || {};
            if (dep.status === 'COMPLETED') return; // never downgrade completed deposit
            tx.update(depDoc!.ref, {
              status: 'FAILED',
              failedReason: String(data.result_desc || data.reason || ''),
              updatedAt: FieldValue.serverTimestamp(),
            });
          });
        }
      }
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
}
