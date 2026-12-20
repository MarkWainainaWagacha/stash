import type { VercelRequest, VercelResponse } from '@vercel/node';
import { applyCors } from './_lib/cors';
import { FieldValue, getAdminDb, verifyBearerUser } from './_lib/firebaseAdmin';
import { BluePayError, getBluePayConfig, missingBluePayEnv, sendMpesaPayout } from './_lib/bluepay';

const MIN_WITHDRAW = 50;
const MAX_WITHDRAW = 20000;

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
    if (!Number.isInteger(amount) || amount < MIN_WITHDRAW || amount > MAX_WITHDRAW) {
      return res.status(400).json({
        error: `Enter a whole amount between ${MIN_WITHDRAW} and ${MAX_WITHDRAW} KES.`,
      });
    }

    const db = getAdminDb();
    const userRef = db.collection('users').doc(uid);
    const wdRef = db.collection('withdrawals').doc();

    const txResult = await db.runTransaction(async (tx) => {
      const userSnap = await tx.get(userRef);
      if (!userSnap.exists) {
        throw new Error('Wallet not found.');
      }
      const data = userSnap.data() || {};
      const phone254 = data.phone as string | undefined;
      if (!phone254 || !/^254[17]\d{8}$/.test(phone254)) {
        throw new Error('No valid Kenyan phone number is linked to this account.');
      }
      const balance = typeof data.balance === 'number' ? data.balance : 0;
      if (balance < amount) {
        throw new Error('Insufficient balance for this withdrawal.');
      }

      const nextBalance = Math.round((balance - amount) * 100) / 100;
      tx.update(userRef, {
        balance: nextBalance,
        updatedAt: FieldValue.serverTimestamp(),
      });
      tx.set(wdRef, {
        uid,
        phone: phone254,
        amount,
        provider: 'BLUEPAY',
        reference: wdRef.id,
        status: 'REQUESTED',
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      tx.set(userRef.collection('ledger').doc(), {
        uid,
        type: 'WITHDRAWAL_RESERVE',
        amount: -amount,
        withdrawalId: wdRef.id,
        balanceAfter: nextBalance,
        createdAt: FieldValue.serverTimestamp(),
      });

      return { phone254, balance: nextBalance };
    });

    try {
      const result = await sendMpesaPayout(cfg, {
        phone254: txResult.phone254,
        amount,
        reference: wdRef.id,
        description: 'Pakakumi withdrawal',
      });

      await wdRef.update({
        status: result.status === 'SUCCESS' ? 'PAID' : 'SENT',
        payoutId: result.payoutId,
        transactionFee: result.transactionFee,
        updatedAt: FieldValue.serverTimestamp(),
      });

      return res.status(200).json({
        withdrawalId: wdRef.id,
        payoutId: result.payoutId,
        balance: txResult.balance,
        status: result.status === 'SUCCESS' ? 'PAID' : 'SENT',
      });
    } catch (err) {
      const msg = err instanceof BluePayError ? err.message : (err as Error).message;
      const definite = err instanceof BluePayError && err.definite;

      if (definite) {
        // Refund reserved balance since BluePay definitely rejected the payout.
        await db.runTransaction(async (tx) => {
          const userSnap = await tx.get(userRef);
          const cur = typeof userSnap.data()?.balance === 'number' ? userSnap.data()!.balance : 0;
          const refunded = Math.round((cur + amount) * 100) / 100;
          tx.update(userRef, { balance: refunded, updatedAt: FieldValue.serverTimestamp() });
          tx.update(wdRef, {
            status: 'FAILED',
            error: msg,
            errorCode: err instanceof BluePayError ? err.errorCode || null : null,
            updatedAt: FieldValue.serverTimestamp(),
          });
          tx.set(userRef.collection('ledger').doc(), {
            uid,
            type: 'WITHDRAWAL_REFUND',
            amount,
            withdrawalId: wdRef.id,
            balanceAfter: refunded,
            createdAt: FieldValue.serverTimestamp(),
          });
        });
      } else {
        await wdRef.update({
          status: 'UNKNOWN',
          error: msg,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }

      return res.status(502).json({ error: msg });
    }
  } catch (err) {
    const msg = (err as Error).message || 'Request failed';
    const status = msg.startsWith('Unauthorized') ? 401 : 400;
    return res.status(status).json({ error: msg });
  }
}
