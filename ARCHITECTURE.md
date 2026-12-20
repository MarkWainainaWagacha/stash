# Architecture and data model

## Trust boundaries

The browser is untrusted. It may display the multiplier and send a cash-out request, but it cannot set balances, crash outcomes, payout amounts, ledger entries or game status. Firestore rules deny all client writes. Callable Functions use the Admin SDK and validate the authenticated UID.

## Collections

- `users/{uid}` — server-maintained demo balance and currency marker.
- `users/{uid}/ledger/{entryId}` — append-only demo credit/stake/payout records.
- `privateGames/{gameId}` — server-only stake, hidden crash point, start time and settlement state.
- `publicRounds/{gameId}` — public demo history; never contains the hidden crash point.
- `deposits/{id}`, `withdrawals/{id}` — reserved for a future approved payment implementation; no client writes.

## Callable functions

- `ensureDemoWallet()` — creates a 1,000-credit demo wallet once.
- `startCrashGame({stake})` — validates stake, ensures one active round, deducts stake atomically, stores the private outcome.
- `cashOutCrashGame({gameId})` — calculates multiplier on the server, checks hidden crash point, settles once and updates ledger.
- `checkCrashGame({gameId})` — settles a round as crashed once the server-side multiplier reaches the hidden crash point.
- `ensureDemoWallet()` returns any active round reference so a player can resume after refreshing.
- `createDepositIntent()` and `requestDemoWithdrawal()` — intentionally return a disabled error.

## Limitations to fix before production

This demo engine uses a basic random distribution and a client animation approximation. It does not implement synchronized global rounds, a verifiable seed/nonce fairness protocol, independent RNG certification, rate limiting, full admin tooling, KYC, geofencing or regulated gambling compliance. App Check is not enforced in the callable options yet; enable it only after configuring the provider and testing legitimate clients. The active-round query inside a Firestore transaction is useful for a starter but should be load-tested and redesigned with a per-user active-game pointer document for robust concurrency at scale.
