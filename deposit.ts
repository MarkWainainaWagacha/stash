import type { VercelRequest, VercelResponse } from '@vercel/node';
import { applyCors } from './_lib/cors';
import { FieldValue, getAdminDb, verifyBearerUser } from './_lib/firebaseAdmin';
import { BluePayError, getBluePayConfig, missingBluePayEnv, mpesaStkPush } from './_lib/bluepay';

const MIN_DEPOSIT = 10;
const MAX_DEPOSIT = 20000;

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (applyCors(req, res)) return;
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const cfg = getBluePayConfig();
  if (!cfg) {
    return res.status(500).json({
      error: `Missing BluePay env vars in Vercel: ${missingBluePayEnv().join(', ')}`,
    });
  }

  try {
    const { uid } = await verifyBearerUser(req);
    const amount = Number(req.body?.amount);
    if (!Number.isInteger(amount) || amount < MIN_DEPOSIT || amount > MAX_DEPOSIT) {
      return res.status(400).json({
        error: `Enter a whole amount between ${MIN_DEPOSIT} and ${MAX_DEPOSIT} KES.`,
      });
    }

    const db = getAdminDb();
    const userSnap = await db.collection('users').doc(uid).get();
    const phone254 = userSnap.data()?.phone as string | undefined;
    if (!phone254 || !/^254[17]\d{8}$/.test(phone254)) {
      return res.status(400).json({
        error: 'No valid Kenyan phone number is linked to this account.',
      });
    }

    const depRef = db.collection('deposits').doc();
    await depRef.set({
      uid,
      phone: phone254,
      amount,
      currency: 'KES',
      provider: 'BLUEPAY',
      accountRef: depRef.id,
      status: 'CREATING',
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    try {
      const { stkRequestId, checkoutRequestId, accountRef } = await mpesaStkPush(cfg, {
        amount,
        phone254,
        accountRef: depRef.id,
      });

      await depRef.update({
        stkRequestId,
        checkoutRequestId,
        accountRef,
        status: 'PENDING',
        updatedAt: FieldValue.serverTimestamp(),
      });

      return res.status(200).json({
        depositId: depRef.id,
        checkoutRequestId,
        status: 'PENDING',
      });
    } catch (err) {
      const msg = err instanceof BluePayError ? err.message : (err as Error).message;
      const definite = err instanceof BluePayError && err.definite;
      await depRef.update({
        status: definite ? 'FAILED' : 'UNKNOWN',
        error: msg,
        errorCode: err instanceof BluePayError ? err.errorCode || null : null,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return res.status(502).json({ error: msg });
    }
  } catch (err) {
    const msg = (err as Error).message || 'Request failed';
    const status = msg.startsWith('Unauthorized') ? 401 : 500;
    return res.status(status).json({ error: msg });
  }
}
