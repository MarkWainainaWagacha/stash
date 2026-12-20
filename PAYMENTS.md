# Payments: IntaSend (M-Pesa) integration

The backend supports three modes, set by `PAYMENTS_MODE` in `functions/.env`:

| Mode | Money | Wallet | Use |
|---|---|---|---|
| `demo` (default) | none | 1,000 fake credits, payments disabled | public demo |
| `sandbox` | none (IntaSend test keys) | KES, starts at 0 | build and test the real flows |
| `live` | **real** | KES, starts at 0 | production |

An account created in one mode cannot be used in another (a demo wallet is never mixed with a KES wallet).

## How it works

**Deposit:** `createDepositIntent` creates a `deposits/{id}` record and sends an M-Pesa STK push to the player's own registered number (taken from the sign-in address, never from the client). The balance is credited only after IntaSend's API itself confirms the invoice is `COMPLETE`, with the matching `api_ref`, amount and `KES`. Webhooks and the in-app poller both go through the same idempotent settle step, so nothing is credited twice.

**Withdrawal:** `requestWithdrawal` reserves the money in a Firestore transaction first, then submits an M-Pesa B2C payout to the player's own number with an idempotency key. If IntaSend rejects it, or reports a failure, the money is refunded automatically. If the outcome is unknown (timeout), the reconciler looks the payout up by its idempotency key. If IntaSend's own wallet is short (`BF105`), the batch is cancelled and then refunded, so a payout can never fire after the refund.

**Safety rails (constants at the top of `functions/src/index.ts`):** deposits 10–20,000 KES; withdrawals 50–20,000 KES, 50,000 KES per day; one withdrawal at a time; no withdrawal during a live round; one pending deposit prompt at a time.

**Game engine:** all game maths and tunable numbers (growth speed, stake limits, payout cap, maximum crash) are in `functions/src/crashEngine.ts`. In `sandbox`/`live` the crash point uses a house-edge distribution, set by `HOUSE_EDGE_PERCENT` (default 4) in `functions/.env`. The demo distribution is deliberately player-favoured and must never be used with real money.

## Setup

1. Create an IntaSend **sandbox** account at https://sandbox.intasend.com and copy the secret key (`ISSecretKey_test_…`) from Settings → API Keys.
2. Store the secrets (do this before the first deploy, in every mode, because the functions bind them). Without a terminal: Google Cloud console → Security → Secret Manager → Create secret, once for each name below. With the CLI:
   ```
   firebase functions:secrets:set INTASEND_SECRET_KEY
   firebase functions:secrets:set INTASEND_WEBHOOK_CHALLENGE
   ```
   For the second, make up a long random string (30+ characters) and keep it. In demo mode any placeholder works.
3. Set `PAYMENTS_MODE=sandbox` in `functions/.env`.
4. Deploy: `firebase deploy --only firestore,functions,hosting`. Note the URL printed for `intasendWebhook`.
5. In the IntaSend dashboard go to Settings → Webhooks → New. Endpoint: that URL. Challenge: the same string as in step 2. Events: `collection_event` and `send_money_event`.
6. Test in sandbox:
   - Register with your own Safaricom number, deposit 10 KES, enter your PIN, and watch the balance update.
   - Withdraw to your number. For payouts, sandbox only guarantees success for the test account `254708374149`; payouts to other numbers may not complete in sandbox.
   - Cancel an STK prompt and confirm the deposit shows Failed and the balance does not change.
7. To go live: sign up at https://payment.intasend.com, get `_live_` keys, update the secret (`firebase functions:secrets:set INTASEND_SECRET_KEY`), recreate the webhook in the live dashboard, then set `PAYMENTS_MODE=live` and redeploy.

If you deploy from GitHub Actions, the service account also needs permission to read and bind Secret Manager secrets (for example the Secret Manager Admin role) in addition to the roles needed for functions.

## Operating it

- **Float:** deposits land in your IntaSend wallet (first as "clearing"). Withdrawals are paid from the same wallet, so keep enough available balance. Low float makes payouts fail and refund.
- **Fees:** IntaSend fees are charged to you, not the player. Price the edge accordingly.
- **Reconciliation:** compare the `deposits` and `withdrawals` collections with the IntaSend dashboard regularly. A deposit with status `REVIEW` had an amount or currency mismatch and needs a manual decision.
- **Webhook failures** are not retried by IntaSend. Failed deliveries can be replayed from the dashboard, and the app also reconciles pending payments on its own every few seconds.
- **Exposure:** per-round payout is capped at `MAX_PAYOUT` and stakes at `MAX_STAKE`. Size these to your float.

## Before real money

This code is a starting point, not a compliance package. Before `live`:

1. Get a gambling licence and any approvals required in Kenya (the Betting Control and Licensing Board), and confirm in writing with IntaSend that your business category and game are permitted on your account.
2. Complete IntaSend's business/KYC onboarding.
3. Add real age and identity verification. The checkbox at signup is not verification.
4. Have the game's random-number generation and payout maths independently audited, and publish clear terms, limits and responsible-gambling tools (self-exclusion, deposit limits).
5. Phone login here is password-only with no OTP, so a stolen password means a stolen wallet. Add SMS or another second factor, plus App Check, before opening to the public.
6. Handle player data under Kenya's Data Protection Act, and account for betting taxes.
