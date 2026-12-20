// =====================================================================================
//  PAA CRASH ENGINE: all of the game's maths and tunable numbers live in this file.
//  Edit the SETTINGS block below, rebuild, and redeploy:  firebase deploy --only functions
//  (the house edge itself is set separately in functions/.env as HOUSE_EDGE_PERCENT)
// =====================================================================================
import { randomBytes } from 'node:crypto';

export const SETTINGS = {
  /** How fast the multiplier climbs: multiplier = e^(growthRate x seconds).
   *  0.06 = slow, 0.12 = default (2x at ~6s, 10x at ~19s), 0.25 = fast. The game screen reads this value from the server. */
  growthRate: 0.12,

  /** Hard ceiling on any crash point in real modes (a safety limit on how big one win can get). */
  maxCrash: 1000,

  /** Limits for the fake-credit demo mode. */
  demo: { minStake: 1, maxStake: 5000, maxPayout: 100000, minCrash: 1.01, maxCrash: 5 },

  /** Limits for sandbox / live (real KES). Size maxStake and maxPayout to your IntaSend float. */
  real: { minStake: 5, maxStake: 5000, maxPayout: 100000 },

  /** The house edge is clamped to this range (percent) so a typo can never make the game lose money or become unplayable. */
  edgeMinPercent: 1,
  edgeMaxPercent: 20,
};

export const stakeLimits = (real: boolean) => (real ? SETTINGS.real : SETTINGS.demo);

/** Where the multiplier is, `elapsedMs` after the round started (rounded down to 2 decimals). */
export function multiplierAt(elapsedMs: number): number {
  const seconds = Math.max(0, elapsedMs / 1000);
  return Math.floor(Math.exp(SETTINGS.growthRate * seconds) * 100) / 100;
}

/** Uniform random number in [0, 1) from the operating system's secure random source. */
function secureRandom(): number {
  return randomBytes(6).readUIntBE(0, 6) / 2 ** 48;
}

/** Demo-only: crash anywhere between minCrash and maxCrash with equal chance. Generous to players; never use for real money. */
function demoCrashPoint(): number {
  const { minCrash, maxCrash } = SETTINGS.demo;
  const value = minCrash + secureRandom() * (maxCrash - minCrash);
  return Math.max(minCrash, Math.min(maxCrash, Math.floor(value * 100) / 100));
}

/** Real modes: P(crash >= m) = (1 - edge) / m, so any fixed cash-out target returns about (1 - edge) of the stake on average.
 *  Lower crashes are common, high ones are rare, and about `edge` of rounds crash instantly at 1.00x. */
function houseCrashPoint(edgePercent: number): number {
  const edge = Math.min(SETTINGS.edgeMaxPercent, Math.max(SETTINGS.edgeMinPercent, edgePercent)) / 100;
  const raw = Math.floor((100 * (1 - edge)) / (1 - secureRandom())) / 100;
  return Math.max(1, Math.min(SETTINGS.maxCrash, raw));
}

/** Pick the hidden crash point for a new round. */
export function newCrashPoint(real: boolean, edgePercent: number): number {
  return real ? houseCrashPoint(edgePercent) : demoCrashPoint();
}

/** What a player is paid for cashing out at `multiplier` (capped by the mode's maxPayout). */
export function payoutFor(stake: number, multiplier: number, real: boolean): number {
  return Math.min(stakeLimits(real).maxPayout, Math.floor(stake * multiplier * 100) / 100);
}

/** True once the multiplier has reached the hidden crash point. */
export const hasCrashed = (multiplier: number, crashPoint: number) => multiplier >= crashPoint;
