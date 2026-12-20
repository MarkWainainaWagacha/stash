import { initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';
import { HttpsError, onCall, onRequest } from 'firebase-functions/v2/https';
import { defineInt, defineSecret, defineString } from 'firebase-functions/params';
import * as logger from 'firebase-functions/logger';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { SETTINGS, hasCrashed, multiplierAt, newCrashPoint as pickCrashPoint, payoutFor, stakeLimits } from './crashEngine.js';
import {
  IntaSendError, Invoice, PayoutBatch, cancelBatch, findPayoutByKey, mpesaStkPush, paymentStatus, payoutOutcome, sendMoneyStatus, sendMpesa,
} from './intasend.js';

initializeApp();
const db = getFirestore();
const REGION = 'europe-west1';

// ---- Configuration -------------------------------------------------------------------------
// PAYMENTS_MODE (functions/.env): demo = fake credits, no payments (default) | sandbox = IntaSend test keys | live = real money.
const PAYMENTS_MODE = defineString('PAYMENTS_MODE', { default: 'demo' });
const HOUSE_EDGE_PERCENT = defineInt('HOUSE_EDGE_PERCENT', { default: 10 });
const INTASEND_SECRET_KEY = defineSecret('INTASEND_SECRET_KEY');
const INTASEND_WEBHOOK_CHALLENGE = defineSecret('INTASEND_WEBHOOK_CHALLENGE');

const isReal = () => ['sandbox', 'live'].includes(PAYMENTS_MODE.value());
const modeName = () => (isReal() ? PAYMENTS_MODE.value() : 'demo');

const STARTING_DEMO_CREDITS = 1000;
const MIN_DEPOSIT = 10, MAX_DEPOSIT = 20000;
const MIN_WITHDRAW = 50, MAX_WITHDRAW = 20000, DAILY_WITHDRAW_CAP = 50000;
const minStake = () => stakeLimits(isReal()).minStake;
const maxStake = () => stakeLimits(isReal()).maxStake;
const limits = () => ({ minStake: minStake(), maxStake: maxStake(), minDeposit: MIN_DEPOSIT, maxDeposit: MAX_DEPOSIT, minWithdraw: MIN_WITHDRAW, maxWithdraw: MAX_WITHDRAW });

// ---- Helpers ---------------------------------------------------------------------------------
const r2 = (n: number) => Math.round(n * 100) / 100;
function requireUser(request: { auth?: { uid: string } | null }): string {
  if (!request.auth?.uid) throw new HttpsError('unauthenticated', 'Sign in to continue.');
  return request.auth.uid;
}
/** The player's own phone number, derived from their sign-in address (254XXXXXXXXX@phone.pakakumi.app). */
function phoneOf(request: { auth?: { token?: { email?: string } } | null }): string {
  const m = /^(254[17]\d{8})@phone\.pakakumi\.app$/.exec(request.auth?.token?.email ?? '');
  if (!m) throw new HttpsError('failed-precondition', 'Your account has no valid Kenyan phone number.');
  return m[1];
}
function requireReal() {
  if (!isReal()) throw new HttpsError('failed-precondition', 'Payments are disabled. This is a demo build with no cash value.');
}
function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
const eatDay = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);


const newCrashPoint = () => pickCrashPoint(isReal(), HOUSE_EDGE_PERCENT.value());
function currentMultiplier(startedAt: Timestamp, nowMs: number): number {
  return multiplierAt(nowMs - startedAt.toMillis());
}

// ---- Wallet & game -------------------------------------------------------------------------------
export const ensureDemoWallet = onCall({ region: REGION, maxInstances: 10 }, async (request) => {
  const uid = requireUser(request);
  const real = isReal();
  const currency = real ? 'KES' : 'DEMO_CREDITS';
  const userRef = db.doc(`users/${uid}`);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef);
    if (!snap.exists) {
      tx.create(userRef, { balance: real ? 0 : STARTING_DEMO_CREDITS, currency, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
      if (!real) tx.create(userRef.collection('ledger').doc(), { type: 'DEMO_GRANT', amount: STARTING_DEMO_CREDITS, createdAt: FieldValue.serverTimestamp(), note: 'Initial demo credits; no cash value.' });
    } else if (snap.get('currency') !== currency) {
      throw new HttpsError('failed-precondition', 'This account was created in a different mode (demo vs real). Use a new account or reset test data.');
    }
  });
  const result = await userRef.get();
  const activeSnap = await db.collection('privateGames').where('uid', '==', uid).where('status', '==', 'RUNNING').limit(1).get();
  const activeDoc = activeSnap.docs[0];
  const activeGame = activeDoc ? { gameId: activeDoc.id, startedAt: (activeDoc.get('startedAt') as Timestamp).toMillis() } : null;
  return { balance: result.get('balance') ?? 0, currency, mode: modeName(), limits: limits(), growthRate: SETTINGS.growthRate, activeGame };
});

export const startCrashGame = onCall({ region: REGION, maxInstances: 20, enforceAppCheck: false }, async (request) => {
  const uid = requireUser(request);
  const stake = Number(request.data?.stake);
  if (!Number.isInteger(stake) || stake < minStake() || stake > maxStake()) throw new HttpsError('invalid-argument', `Stake must be a whole number between ${minStake()} and ${maxStake()}.`);
  const userRef = db.doc(`users/${uid}`);
  const gameId = randomUUID();
  const privateRef = db.doc(`privateGames/${gameId}`);
  const publicRef = db.doc(`publicRounds/${gameId}`);
  const now = Timestamp.now();
  const crashPoint = newCrashPoint();
  const real = isReal();
  await db.runTransaction(async (tx) => {
    const userSnap = await tx.get(userRef);
    if (!userSnap.exists) throw new HttpsError('failed-precondition', 'Wallet not initialized. Refresh and try again.');
    const balance = Number(userSnap.get('balance') ?? 0);
    if (balance < stake) throw new HttpsError('failed-precondition', real ? 'Insufficient balance. Deposit to play.' : 'Insufficient demo credits.');
    const activeQuery = db.collection('privateGames').where('uid', '==', uid).where('status', '==', 'RUNNING').limit(1);
    const activeSnap = await tx.get(activeQuery);
    if (!activeSnap.empty) throw new HttpsError('failed-precondition', 'You already have an active round.');
    tx.update(userRef, { balance: r2(balance - stake), updatedAt: FieldValue.serverTimestamp() });
    tx.create(userRef.collection('ledger').doc(), { type: real ? 'STAKE' : 'DEMO_STAKE', amount: -stake, gameId, createdAt: FieldValue.serverTimestamp() });
    tx.create(privateRef, { uid, stake, crashPoint, status: 'RUNNING', startedAt: now, createdAt: FieldValue.serverTimestamp() });
    tx.create(publicRef, { stake, result: 'RUNNING', multiplier: 1, createdAt: FieldValue.serverTimestamp() });
  });
  return { gameId, startedAt: now.toMillis(), demo: !real };
});

export const cashOutCrashGame = onCall({ region: REGION, maxInstances: 20, enforceAppCheck: false }, async (request) => {
  const uid = requireUser(request);
  const gameId = String(request.data?.gameId ?? '');
  if (!/^[0-9a-f-]{30,40}$/i.test(gameId)) throw new HttpsError('invalid-argument', 'Invalid game reference.');
  const privateRef = db.doc(`privateGames/${gameId}`);
  const publicRef = db.doc(`publicRounds/${gameId}`);
  const nowMs = Date.now();
  const real = isReal();
  let response = null as { payout: number; multiplier: number; balance: number } | null;
  await db.runTransaction(async (tx) => {
    const gameSnap = await tx.get(privateRef);
    if (!gameSnap.exists || gameSnap.get('uid') !== uid) throw new HttpsError('not-found', 'Round not found.');
    if (gameSnap.get('status') !== 'RUNNING') throw new HttpsError('failed-precondition', 'This round has already ended.');
    const startedAt = gameSnap.get('startedAt') as Timestamp;
    const crashPoint = Number(gameSnap.get('crashPoint'));
    const multiplier = currentMultiplier(startedAt, nowMs);
    const userRef = db.doc(`users/${uid}`);
    const userSnap = await tx.get(userRef);
    const currentBalance = Number(userSnap.get('balance') ?? 0);
    if (hasCrashed(multiplier, crashPoint)) {
      tx.update(privateRef, { status: 'CRASHED', settledAt: FieldValue.serverTimestamp(), settledMultiplier: crashPoint });
      tx.update(publicRef, { result: 'CRASHED', multiplier: crashPoint, settledAt: FieldValue.serverTimestamp() });
      response = { payout: 0, multiplier: crashPoint, balance: currentBalance };
      return;
    }
    const stake = Number(gameSnap.get('stake'));
    const payout = payoutFor(stake, multiplier, real);
    const newBalance = r2(currentBalance + payout);
    tx.update(userRef, { balance: newBalance, updatedAt: FieldValue.serverTimestamp() });
    tx.create(userRef.collection('ledger').doc(), { type: real ? 'PAYOUT' : 'DEMO_PAYOUT', amount: payout, gameId, multiplier, createdAt: FieldValue.serverTimestamp() });
    tx.update(privateRef, { status: 'CASHED_OUT', settledAt: FieldValue.serverTimestamp(), settledMultiplier: multiplier, payout });
    tx.update(publicRef, { result: 'CASHED_OUT', multiplier, payout, settledAt: FieldValue.serverTimestamp() });
    response = { payout, multiplier, balance: newBalance };
  });
  if (!response) throw new HttpsError('internal', 'Could not settle round.');
  if (response.payout === 0) throw new HttpsError('failed-precondition', 'The round crashed before your cash-out reached the server.');
  return response;
});

export const checkCrashGame = onCall({ region: REGION, maxInstances: 20 }, async (request) => {
  const uid = requireUser(request);
  const gameId = String(request.data?.gameId ?? '');
  if (!/^[0-9a-f-]{30,40}$/i.test(gameId)) throw new HttpsError('invalid-argument', 'Invalid game reference.');
  const privateRef = db.doc(`privateGames/${gameId}`);
  const publicRef = db.doc(`publicRounds/${gameId}`);
  let crashed = false;
  let crashMultiplier = 0;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(privateRef);
    if (!snap.exists || snap.get('uid') !== uid) throw new HttpsError('not-found', 'Round not found.');
    if (snap.get('status') === 'CRASHED') { crashed = true; crashMultiplier = Number(snap.get('crashPoint')); return; }
    if (snap.get('status') !== 'RUNNING') return;
    const multiplier = currentMultiplier(snap.get('startedAt') as Timestamp, Date.now());
    const crashPoint = Number(snap.get('crashPoint'));
    if (hasCrashed(multiplier, crashPoint)) {
      tx.update(privateRef, { status: 'CRASHED', settledAt: FieldValue.serverTimestamp(), settledMultiplier: crashPoint });
      tx.update(publicRef, { result: 'CRASHED', multiplier: crashPoint, settledAt: FieldValue.serverTimestamp() });
      crashed = true; crashMultiplier = crashPoint;
    }
  });
  return { crashed, multiplier: crashMultiplier };
});

// ---- Deposits (IntaSend M-Pesa STK push) ------------------------------------------------------------
export const createDepositIntent = onCall({ region: REGION, maxInstances: 10, secrets: [INTASEND_SECRET_KEY] }, async (request) => {
  requireReal();
  const uid = requireUser(request);
  const phone = phoneOf(request);
  const amount = Number(request.data?.amount);
  if (!Number.isInteger(amount) || amount < MIN_DEPOSIT || amount > MAX_DEPOSIT) throw new HttpsError('invalid-argument', `Deposit must be a whole number between ${MIN_DEPOSIT} and ${MAX_DEPOSIT} KES.`);
  const userSnap = await db.doc(`users/${uid}`).get();
  if (!userSnap.exists) throw new HttpsError('failed-precondition', 'Wallet not initialized. Refresh and try again.');
  // One payment prompt at a time (a prompt expires after a couple of minutes).
  const pending = await db.collection('deposits').where('uid', '==', uid).where('status', 'in', ['CREATING', 'PENDING']).limit(5).get();
  if (pending.docs.some((d) => Date.now() - (d.get('createdAt') as Timestamp).toMillis() < 3 * 60 * 1000)) {
    throw new HttpsError('resource-exhausted', 'You already have a payment waiting. Finish it on your phone or wait a minute.');
  }
  const depositId = randomUUID();
  const ref = db.doc(`deposits/${depositId}`);
  await ref.create({ uid, amount, phone, status: 'CREATING', createdAt: Timestamp.now() });
  try {
    const { invoiceId } = await mpesaStkPush(INTASEND_SECRET_KEY.value(), { amount, phone254: phone, apiRef: depositId });
    await ref.update({ status: 'PENDING', invoiceId, updatedAt: FieldValue.serverTimestamp() });
  } catch (e) {
    logger.error('STK push failed', { depositId, error: (e as Error).message });
    if (e instanceof IntaSendError && e.definite) {
      await ref.update({ status: 'FAILED', reason: e.message, updatedAt: FieldValue.serverTimestamp() });
      throw new HttpsError('failed-precondition', `M-Pesa request was rejected: ${e.message}`);
    }
    throw new HttpsError('unavailable', 'Could not reach M-Pesa. If you receive a prompt, complete it; your balance will update automatically.');
  }
  return { depositId };
});

async function settleDeposit(depositId: string, inv: Invoice): Promise<void> {
  const ref = db.doc(`deposits/${depositId}`);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const status = snap.get('status');
    if (status !== 'PENDING' && status !== 'CREATING') return; // already settled: idempotent
    if (inv.api_ref !== depositId) return;
    const knownInvoice = snap.get('invoiceId');
    if (knownInvoice && knownInvoice !== inv.invoice_id) return;
    if (inv.state === 'COMPLETE') {
      const amount = Number(snap.get('amount'));
      if (Number(inv.value) !== amount || inv.currency !== 'KES') {
        tx.update(ref, { status: 'REVIEW', reason: `Amount/currency mismatch: ${inv.value} ${inv.currency}`, invoiceId: inv.invoice_id, updatedAt: FieldValue.serverTimestamp() });
        return;
      }
      const userRef = db.doc(`users/${snap.get('uid')}`);
      const userSnap = await tx.get(userRef);
      tx.update(userRef, { balance: r2(Number(userSnap.get('balance') ?? 0) + amount), updatedAt: FieldValue.serverTimestamp() });
      tx.create(userRef.collection('ledger').doc(), { type: 'DEPOSIT', amount, depositId, mpesaRef: inv.provider_ref ?? null, createdAt: FieldValue.serverTimestamp() });
      tx.update(ref, { status: 'COMPLETED', invoiceId: inv.invoice_id, mpesaRef: inv.provider_ref ?? null, updatedAt: FieldValue.serverTimestamp() });
    } else if (inv.state === 'FAILED' || inv.state === 'CANCELED') {
      tx.update(ref, { status: 'FAILED', reason: inv.failed_reason ?? inv.state, invoiceId: inv.invoice_id, updatedAt: FieldValue.serverTimestamp() });
    }
    // PENDING / PROCESSING / RETRY / PARTIAL / ON-HOLD: keep waiting.
  });
}
async function reconcileDeposit(key: string, depositId: string, invoiceIdHint?: string): Promise<void> {
  const snap = await db.doc(`deposits/${depositId}`).get();
  if (!snap.exists || !['PENDING', 'CREATING'].includes(snap.get('status'))) return;
  const invoiceId = (snap.get('invoiceId') as string | undefined) ?? invoiceIdHint;
  if (!invoiceId) return;
  const inv = await paymentStatus(key, invoiceId); // source of truth: always confirm with IntaSend
  if (inv) await settleDeposit(depositId, inv);
}

// ---- Withdrawals (IntaSend M-Pesa B2C) -------------------------------------------------------------------
export const requestWithdrawal = onCall({ region: REGION, maxInstances: 10, secrets: [INTASEND_SECRET_KEY] }, async (request) => {
  requireReal();
  const uid = requireUser(request);
  const phone = phoneOf(request);
  const amount = Number(request.data?.amount);
  if (!Number.isInteger(amount) || amount < MIN_WITHDRAW || amount > MAX_WITHDRAW) throw new HttpsError('invalid-argument', `Withdrawal must be a whole number between ${MIN_WITHDRAW} and ${MAX_WITHDRAW} KES.`);
  const key = INTASEND_SECRET_KEY.value();
  const withdrawalId = randomUUID();
  const userRef = db.doc(`users/${uid}`);
  const wdRef = db.doc(`withdrawals/${withdrawalId}`);
  const day = eatDay();
  let balanceAfter = 0;
  // Reserve the funds first, atomically, so the money can never be spent twice.
  await db.runTransaction(async (tx) => {
    const userSnap = await tx.get(userRef);
    if (!userSnap.exists) throw new HttpsError('failed-precondition', 'Wallet not initialized.');
    const running = await tx.get(db.collection('privateGames').where('uid', '==', uid).where('status', '==', 'RUNNING').limit(1));
    if (!running.empty) throw new HttpsError('failed-precondition', 'Finish your active round before withdrawing.');
    if (userSnap.get('withdrawalInFlight')) throw new HttpsError('failed-precondition', 'You already have a withdrawal in progress.');
    const balance = Number(userSnap.get('balance') ?? 0);
    if (balance < amount) throw new HttpsError('failed-precondition', 'Insufficient balance.');
    const todayTotal = userSnap.get('withdrawDay') === day ? Number(userSnap.get('withdrawDayTotal') ?? 0) : 0;
    if (todayTotal + amount > DAILY_WITHDRAW_CAP) throw new HttpsError('resource-exhausted', `Daily withdrawal limit of ${DAILY_WITHDRAW_CAP} KES reached.`);
    balanceAfter = r2(balance - amount);
    tx.update(userRef, { balance: balanceAfter, withdrawalInFlight: true, withdrawDay: day, withdrawDayTotal: todayTotal + amount, updatedAt: FieldValue.serverTimestamp() });
    tx.create(userRef.collection('ledger').doc(), { type: 'WITHDRAWAL_RESERVE', amount: -amount, withdrawalId, createdAt: FieldValue.serverTimestamp() });
    tx.create(wdRef, { uid, amount, phone, day, status: 'REQUESTED', createdAt: Timestamp.now() });
  });
  try {
    const batch = await sendMpesa(key, { phone254: phone, amount, idempotencyKey: withdrawalId, batchRef: `wd-${withdrawalId}` });
    await wdRef.update({ status: 'SENT', trackingId: batch.tracking_id, fileId: batch.file_id, updatedAt: FieldValue.serverTimestamp() });
  } catch (e) {
    logger.error('Payout initiate failed', { withdrawalId, error: (e as Error).message });
    if (e instanceof IntaSendError && e.definite) {
      await settleWithdrawal(withdrawalId, 'FAILED', e.message);
      throw new HttpsError('failed-precondition', 'The withdrawal could not be processed and your balance was restored. Please try again later.');
    }
    await wdRef.update({ status: 'UNKNOWN', updatedAt: FieldValue.serverTimestamp() }); // reconciled later by syncPayments / webhook
  }
  return { withdrawalId, balance: balanceAfter };
});

async function settleWithdrawal(withdrawalId: string, outcome: 'PAID' | 'FAILED', info?: string | null): Promise<void> {
  const ref = db.doc(`withdrawals/${withdrawalId}`);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const status = snap.get('status');
    if (status === 'PAID' || status === 'FAILED') return; // idempotent
    const userRef = db.doc(`users/${snap.get('uid')}`);
    const userSnap = await tx.get(userRef);
    const amount = Number(snap.get('amount'));
    if (outcome === 'PAID') {
      tx.update(ref, { status: 'PAID', mpesaRef: info ?? null, updatedAt: FieldValue.serverTimestamp() });
      tx.update(userRef, { withdrawalInFlight: false, updatedAt: FieldValue.serverTimestamp() });
      tx.create(userRef.collection('ledger').doc(), { type: 'WITHDRAWAL_PAID', amount: 0, withdrawalId, mpesaRef: info ?? null, createdAt: FieldValue.serverTimestamp() });
    } else {
      const sameDay = userSnap.get('withdrawDay') === snap.get('day');
      tx.update(ref, { status: 'FAILED', reason: info ?? 'Failed', updatedAt: FieldValue.serverTimestamp() });
      tx.update(userRef, {
        balance: r2(Number(userSnap.get('balance') ?? 0) + amount), withdrawalInFlight: false, updatedAt: FieldValue.serverTimestamp(),
        ...(sameDay ? { withdrawDayTotal: Math.max(0, Number(userSnap.get('withdrawDayTotal') ?? 0) - amount) } : {}),
      });
      tx.create(userRef.collection('ledger').doc(), { type: 'WITHDRAWAL_REFUND', amount, withdrawalId, createdAt: FieldValue.serverTimestamp() });
    }
  });
}
async function reconcileWithdrawal(key: string, withdrawalId: string, trackingHint?: string): Promise<void> {
  const ref = db.doc(`withdrawals/${withdrawalId}`);
  const snap = await ref.get();
  if (!snap.exists || ['PAID', 'FAILED'].includes(snap.get('status'))) return;
  const trackingId = (snap.get('trackingId') as string | undefined) ?? trackingHint;
  if (trackingId) {
    let batch: PayoutBatch = await sendMoneyStatus(key, trackingId);
    if (batch.status_code === 'BF105') { // failed on low IntaSend balance: cancel the batch first so it can never pay out after we refund
      try { await cancelBatch(key, batch.file_id); } catch (e) { logger.warn('Cancel batch failed', { withdrawalId, error: (e as Error).message }); }
      batch = await sendMoneyStatus(key, trackingId);
    }
    if (batch.status_code === 'BE111') { await settleWithdrawal(withdrawalId, 'FAILED', 'Payout cancelled (provider float low)'); return; }
    const tx = batch.transactions.find((t) => t.idempotency_key === withdrawalId) ?? (batch.transactions.length === 1 ? batch.transactions[0] : undefined);
    if (!tx) return;
    const outcome = payoutOutcome(tx.status_code);
    if (outcome === 'PAID') await settleWithdrawal(withdrawalId, 'PAID', tx.provider_reference ?? null);
    else if (outcome === 'FAILED') await settleWithdrawal(withdrawalId, 'FAILED', tx.status_description ?? tx.status_code);
    else if (!snap.get('trackingId')) await ref.update({ status: 'SENT', trackingId, updatedAt: FieldValue.serverTimestamp() });
    return;
  }
  // No tracking id: the initiate call's outcome was unknown. Wait a little, then look the payout up by its idempotency key.
  if (Date.now() - (snap.get('createdAt') as Timestamp).toMillis() < 2 * 60 * 1000) return;
  const found = await findPayoutByKey(key, withdrawalId);
  if (!found) { await settleWithdrawal(withdrawalId, 'FAILED', 'Payout was never submitted'); return; }
  const outcome = payoutOutcome(found.status_code);
  if (outcome === 'PAID') await settleWithdrawal(withdrawalId, 'PAID', found.provider_reference ?? null);
  else if (outcome === 'FAILED') await settleWithdrawal(withdrawalId, 'FAILED', found.status_description ?? found.status_code);
}

// ---- Reconciliation (called by the app while a payment is pending; also a safety net if a webhook is missed) ----
export const syncPayments = onCall({ region: REGION, maxInstances: 10, secrets: [INTASEND_SECRET_KEY] }, async (request) => {
  const uid = requireUser(request);
  if (!isReal()) return { checked: 0 };
  const key = INTASEND_SECRET_KEY.value();
  let checked = 0;
  const deposits = await db.collection('deposits').where('uid', '==', uid).where('status', '==', 'PENDING').limit(10).get();
  for (const d of deposits.docs) { await reconcileDeposit(key, d.id).catch((e) => logger.warn('deposit sync', { id: d.id, error: String(e) })); checked++; }
  for (const status of ['REQUESTED', 'SENT', 'UNKNOWN']) {
    const wds = await db.collection('withdrawals').where('uid', '==', uid).where('status', '==', status).limit(10).get();
    for (const w of wds.docs) { await reconcileWithdrawal(key, w.id).catch((e) => logger.warn('withdrawal sync', { id: w.id, error: String(e) })); checked++; }
  }
  return { checked };
});

// ---- Webhook ------------------------------------------------------------------------------------------------------
// IntaSend webhooks are not signed, only a shared "challenge" string, so every event is re-verified with the API before any money moves.
export const intasendWebhook = onRequest({ region: REGION, maxInstances: 10, secrets: [INTASEND_SECRET_KEY, INTASEND_WEBHOOK_CHALLENGE] }, async (req, res) => {
  if (req.method !== 'POST') { res.status(405).send(''); return; }
  if (!isReal()) { res.status(200).send('payments disabled'); return; }
  const ev = (req.body ?? {}) as Record<string, any>;
  if (!safeEqual(String(ev.challenge ?? ''), INTASEND_WEBHOOK_CHALLENGE.value())) { res.status(401).send(''); return; }
  const key = INTASEND_SECRET_KEY.value();
  try {
    if (ev.topic === 'collection_event') {
      const depositId = String(ev.api_ref ?? '');
      if (/^[0-9a-f-]{36}$/i.test(depositId) && ev.invoice_id) await reconcileDeposit(key, depositId, String(ev.invoice_id));
    } else if (ev.topic === 'send_money_event' && Array.isArray(ev.transactions)) {
      for (const t of ev.transactions) {
        const id = String(t?.idempotency_key ?? '');
        if (/^[0-9a-f-]{36}$/i.test(id)) await reconcileWithdrawal(key, id, ev.tracking_id ? String(ev.tracking_id) : undefined);
      }
    }
    res.status(200).send('ok');
  } catch (e) {
    logger.error('Webhook processing failed', { topic: ev.topic, error: String(e) });
    res.status(500).send('error'); // shows as FAILED in the IntaSend dashboard, where it can be replayed
  }
});
