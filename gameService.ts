import {
  addDoc,
  collection,
  doc,
  getDoc,
  runTransaction,
  serverTimestamp,
  setDoc,
} from 'firebase/firestore';
import { db } from './firebase';

// Shared game settings (10% house edge, BluePay KES ready)
export const DEMO_SETTINGS = {
  startingBalance: 1000,
  growthRate: 0.12,
  houseEdgePercent: 10, // 10% house edge: P(crash >= m) = (1 - 0.10) / m
  minStake: 5,
  maxStake: 5000,
  maxPayout: 100000,
  maxCrash: 1000,
  topUpAmount: 500,
};

export type ActiveGame = {
  gameId: string;
  stake: number;
  startedAt: number;
  crashPoint: number;
};

export type WalletInitResult = {
  balance: number;
  growthRate: number;
  currency: string;
  limits: {
    minStake: number;
    maxStake: number;
  };
};

function randomFloat(): number {
  if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
    const arr = new Uint32Array(1);
    window.crypto.getRandomValues(arr);
    return arr[0] / 2 ** 32;
  }
  return Math.random();
}

/**
 * Generates a crash point with the configured house edge (10% by default).
 * Formula: P(crash >= m) = (1 - edge) / m
 * Matches functions/src/crashEngine.ts (houseCrashPoint).
 */
export function generateDemoCrashPoint(edgePercent = DEMO_SETTINGS.houseEdgePercent): number {
  const edge = Math.min(20, Math.max(1, edgePercent)) / 100;
  const r = Math.min(randomFloat(), 1 - 1e-12); // avoid division by zero
  const raw = Math.floor((100 * (1 - edge)) / (1 - r)) / 100;
  return Math.max(1, Math.min(DEMO_SETTINGS.maxCrash, raw));
}

export function multiplierAt(elapsedMs: number): number {
  const seconds = Math.max(0, elapsedMs / 1000);
  return Math.floor(Math.exp(DEMO_SETTINGS.growthRate * seconds) * 100) / 100;
}

export function payoutFor(stake: number, multiplier: number): number {
  return Math.min(
    DEMO_SETTINGS.maxPayout,
    Math.floor(stake * multiplier * 100) / 100
  );
}

/**
 * Ensures the signed-in user has a demo wallet document in Firestore.
 * Runs directly on the client so no Firebase Blaze Cloud Functions are required.
 */
export async function ensureDemoWallet(
  uid: string,
  extraProfile?: { email?: string | null; phone?: string | null }
): Promise<WalletInitResult> {
  const userRef = doc(db, 'users', uid);
  const snap = await getDoc(userRef);

  if (!snap.exists()) {
    await setDoc(userRef, {
      uid,
      email: extraProfile?.email ?? null,
      phone: extraProfile?.phone ?? null,
      balance: DEMO_SETTINGS.startingBalance,
      currency: 'CR',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    await addDoc(collection(db, 'users', uid, 'ledger'), {
      uid,
      type: 'DEMO_GRANT',
      amount: DEMO_SETTINGS.startingBalance,
      balanceAfter: DEMO_SETTINGS.startingBalance,
      createdAt: serverTimestamp(),
    });

    return {
      balance: DEMO_SETTINGS.startingBalance,
      growthRate: DEMO_SETTINGS.growthRate,
      currency: 'CR',
      limits: {
        minStake: DEMO_SETTINGS.minStake,
        maxStake: DEMO_SETTINGS.maxStake,
      },
    };
  }

  const data = snap.data();
  const balance = typeof data.balance === 'number' ? data.balance : 0;

  return {
    balance,
    growthRate: DEMO_SETTINGS.growthRate,
    currency: 'CR',
    limits: {
      minStake: DEMO_SETTINGS.minStake,
      maxStake: DEMO_SETTINGS.maxStake,
    },
  };
}

/**
 * Adds free demo credits (only for testing on the Spark plan).
 */
export async function topUpDemoCredits(uid: string): Promise<number> {
  const userRef = doc(db, 'users', uid);
  const nextBalance = await runTransaction(db, async (tx) => {
    const snap = await tx.get(userRef);
    const current =
      snap.exists() && typeof snap.data().balance === 'number'
        ? snap.data().balance
        : 0;
    const updated = Math.round((current + DEMO_SETTINGS.topUpAmount) * 100) / 100;
    tx.set(
      userRef,
      {
        uid,
        balance: updated,
        currency: 'CR',
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
    return updated;
  });

  await addDoc(collection(db, 'users', uid, 'ledger'), {
    uid,
    type: 'DEMO_TOPUP',
    amount: DEMO_SETTINGS.topUpAmount,
    balanceAfter: nextBalance,
    createdAt: serverTimestamp(),
  });

  return nextBalance;
}

/**
 * Deducts the stake atomically in Firestore and starts a new demo round.
 */
export async function startDemoRound(
  uid: string,
  stake: number
): Promise<{ game: ActiveGame; balance: number }> {
  if (
    !Number.isFinite(stake) ||
    stake < DEMO_SETTINGS.minStake ||
    stake > DEMO_SETTINGS.maxStake
  ) {
    throw new Error(
      `Stake must be between ${DEMO_SETTINGS.minStake} and ${DEMO_SETTINGS.maxStake} CR.`
    );
  }

  const cleanStake = Math.round(stake * 100) / 100;
  const userRef = doc(db, 'users', uid);

  const newBalance = await runTransaction(db, async (tx) => {
    const snap = await tx.get(userRef);
    if (!snap.exists()) {
      throw new Error('Wallet not initialized. Please reload the page.');
    }
    const current = typeof snap.data().balance === 'number' ? snap.data().balance : 0;
    if (current < cleanStake) {
      throw new Error('Insufficient demo balance.');
    }
    const updated = Math.round((current - cleanStake) * 100) / 100;
    tx.update(userRef, {
      balance: updated,
      updatedAt: serverTimestamp(),
    });
    return updated;
  });

  const game: ActiveGame = {
    gameId: `demo_${Date.now()}_${Math.floor(randomFloat() * 1e6)}`,
    stake: cleanStake,
    startedAt: Date.now(),
    crashPoint: generateDemoCrashPoint(),
  };

  await addDoc(collection(db, 'users', uid, 'ledger'), {
    uid,
    type: 'BET',
    amount: -cleanStake,
    gameId: game.gameId,
    balanceAfter: newBalance,
    createdAt: serverTimestamp(),
  });

  return { game, balance: newBalance };
}

/**
 * Credits the player's demo payout and records the round in publicRounds.
 */
export async function cashOutDemoRound(
  uid: string,
  game: ActiveGame,
  targetMultiplier?: number
): Promise<{ payout: number; multiplier: number; balance: number }> {
  const elapsed = Date.now() - game.startedAt;
  const rawM = Math.max(1, multiplierAt(elapsed));
  const effectiveM =
    typeof targetMultiplier === 'number' && targetMultiplier >= 1.01
      ? Math.min(rawM, targetMultiplier)
      : rawM;

  if (effectiveM >= game.crashPoint) {
    await recordDemoCrash(uid, game);
    throw new Error(
      `Crashed at ${game.crashPoint.toFixed(2)}x. Your stake was lost.`
    );
  }

  const finalM = Math.floor(effectiveM * 100) / 100;
  const payout = payoutFor(game.stake, finalM);
  const userRef = doc(db, 'users', uid);

  const newBalance = await runTransaction(db, async (tx) => {
    const snap = await tx.get(userRef);
    const current =
      snap.exists() && typeof snap.data().balance === 'number'
        ? snap.data().balance
        : 0;
    const updated = Math.round((current + payout) * 100) / 100;
    tx.update(userRef, {
      balance: updated,
      updatedAt: serverTimestamp(),
    });
    return updated;
  });

  await Promise.all([
    addDoc(collection(db, 'users', uid, 'ledger'), {
      uid,
      type: 'CASHOUT',
      amount: payout,
      multiplier: finalM,
      gameId: game.gameId,
      balanceAfter: newBalance,
      createdAt: serverTimestamp(),
    }),
    addDoc(collection(db, 'publicRounds'), {
      uid,
      result: 'CASHED_OUT',
      multiplier: finalM,
      stake: game.stake,
      createdAt: serverTimestamp(),
    }),
  ]);

  return { payout, multiplier: finalM, balance: newBalance };
}

/**
 * Records a crashed demo round in publicRounds.
 */
export async function recordDemoCrash(
  uid: string,
  game: ActiveGame
): Promise<void> {
  await addDoc(collection(db, 'publicRounds'), {
    uid,
    result: 'CRASHED',
    multiplier: game.crashPoint,
    stake: game.stake,
    createdAt: serverTimestamp(),
  });
}
