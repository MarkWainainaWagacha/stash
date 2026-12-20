# Vercel + BluePay Setup Guide (10% House Edge)

This build replaces IntaSend with **BluePay** (`api/_lib/bluepay.ts`, `api/deposit.ts`, `api/withdraw.ts`, `api/webhook.ts`) while keeping the **10% house edge** enforced in `frontend/src/gameService.ts` and `functions/src/crashEngine.ts`.

## 1. Security First: Rotate Your API Secret
Never commit or hardcode your `bp_sk_...` key in source files or GitHub. If you pasted a key in chat, click **Rotate** on **BluePay Dashboard -> API Keys** and use the new key strictly inside **Vercel Environment Variables**.

## 2. Vercel Environment Variables
In **Vercel -> Project Settings -> Environment Variables**, add:

- `BLUEPAY_API_SECRET` — your (rotated) `bp_sk_...` secret from **API Keys**
- `BLUEPAY_ACCOUNT_ID` — your Account ID (e.g., `BP-K38R-64XR`)
- `BLUEPAY_CHANNEL_ID` — your active Channel ID from **API Keys / Payment Channels** (e.g., `BP23356`)
- `BLUEPAY_CALLBACK_URL` — `https://YOUR-VERCEL-DOMAIN.vercel.app/api/webhook`
- `FIREBASE_SERVICE_ACCOUNT` — full JSON contents of your Firebase Admin service account key

Also set `VITE_API_URL` in your frontend build (`frontend/.env` or GitHub Actions variables) to `https://YOUR-VERCEL-DOMAIN.vercel.app`.

## 3. BluePay Dashboard Configuration
1. **Complete KYC** so the **B2C wallet** is enabled.
2. **Connect a Payment Channel** (required for STK Push collections) and copy its `Channel ID`.
3. **Callback URL / Webhooks:** set your Account Callback URL to `https://YOUR-VERCEL-DOMAIN.vercel.app/api/webhook`. BluePay signs every webhook with `X-BluePay-Signature: v1=<hmac_sha256>` using your `BLUEPAY_API_SECRET`.
4. **Top up both balances** when ready to test live:
   - **B2C wallet** (payout principal)
   - **Service tokens** (per-transaction platform fees; non-refundable if M-Pesa rejects)
