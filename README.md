# Pakakumi — Firebase full-stack starter

A complete starter for the **Paa crash-game** experience: React/Vite frontend, Firebase Authentication, Firestore, 2nd-generation Cloud Functions, server-authoritative demo wallet, game history, security rules, App Check wiring, and deployment workflow.

> **Important:** The default mode is `demo` (fake credits, no payments). The IntaSend M-Pesa deposit/withdrawal integration is built in but stays off until you set `PAYMENTS_MODE=sandbox` (test keys) or `live` (real money) in `functions/.env`. It is not a licensed gambling product: before `live` you need a gambling licence, IntaSend approval for your business model, real age/identity verification and an independent game audit. See `docs/PAYMENTS.md`.

## Included

- `frontend/`: React + TypeScript player app with free phone-number + password login (Kenyan numbers, no SMS), Paa crash UI, stake controls, auto cash-out setting, live multiplier display, wallet balance, and recent rounds.
- `functions/`: callable Cloud Functions for wallet initialization, starting a demo round, and cashing out. Game outcomes and wallet changes are calculated server-side.
- `firestore.rules`: clients cannot write balances, game state, ledger entries, or payment records.
- `firebase.json`, `.firebaserc.example`, `.env.example`: Firebase setup templates.
- `.github/workflows/firebase-deploy.yml`: optional GitHub Actions deployment workflow.
- `docs/`: setup, security, deployment, and payment integration notes.

## Requirements

- Node.js 20 or newer
- npm
- Firebase project with Authentication (Email/Password), Firestore, Functions and App Check enabled
- Firebase CLI: `npm install -g firebase-tools`

## 1. Configure Firebase

1. Create a Firebase project in the Firebase Console.
2. Enable **Authentication → Sign-in method → Email/Password** (used under the hood for free phone-number login; no SMS is sent, so there is no SMS cost).
3. Create a **Cloud Firestore** database.
4. Upgrade to the **Blaze** plan to deploy Cloud Functions. Set a billing budget and alerts; alerts do not automatically cap spending.
5. In Project settings, create a Web App and copy its Firebase config into `frontend/.env` (copy from `.env.example`).
6. Copy `.firebaserc.example` to `.firebaserc` and replace `YOUR_FIREBASE_PROJECT_ID`.
7. For local development, App Check enforcement is not enabled by this starter. Configure reCAPTCHA Enterprise or the appropriate provider and enable enforcement in the Firebase Console before production.

## 2. Install dependencies

From the project root:

```bash
npm install
npm --prefix frontend install
npm --prefix functions install
```

## 3. Run locally

```bash
npm run dev
```

The frontend runs at the Vite URL shown in the terminal. For callable Functions locally, start the emulators in another terminal:

```bash
firebase emulators:start --only auth,firestore,functions
```

Set `VITE_USE_EMULATORS=true` in `frontend/.env` for emulator mode. Create a test account through the UI.

## 4. Deploy

```bash
firebase login
firebase use YOUR_FIREBASE_PROJECT_ID
npm run build
firebase deploy --only firestore,functions,hosting
```

Hosting is configured to serve `frontend/dist`. Build first (`npm run build`).

## Demo wallet and game behavior

- New accounts receive **1,000 demo credits** through a server-side callable function.
- Starting a round deducts the demo stake in a Firestore transaction.
- The crash point is stored only in a server-only document (`privateGames`). It is never sent to the browser.
- Cash-out is validated by the server using server time and the private crash point.
- A settled round writes a ledger entry and public history record.
- Demo mode uses a player-favoured random crash point. In `sandbox`/`live` modes a house-edge distribution is used (`HOUSE_EDGE_PERCENT`). Neither is a certified provably-fair implementation.

## IntaSend (M-Pesa)

Deposits (STK push) and withdrawals (B2C payout) are implemented in `functions/src/index.ts` and `functions/src/intasend.ts`, with webhook re-verification, idempotent crediting and automatic refunds. Setup, testing and go-live steps are in `docs/PAYMENTS.md`. Secret keys live in Firebase Functions secrets, never in frontend variables or Git.

## Important production work still required

Before public or real-money operation, obtain legal approval and complete: age/KYC and geofencing controls, responsible-play controls, independent game/RNG audit, provable fairness design, abuse/rate limiting, admin authorization and audit trails, payment-provider approval, webhook signature verification, withdrawal reconciliation, monitoring/alerts, backups, privacy policy/terms, incident response and penetration testing. The included sample is a foundation for development, not a production certification.
