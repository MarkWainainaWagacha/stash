# Deployment Guide (Free Firebase Spark Plan)

This build has been updated so you **do not** need the Firebase Blaze (pay-as-you-go) plan. It uses only free Spark-tier services:

- **Firebase Authentication** (Email/Password + free Password Reset emails)
- **Cloud Firestore** (demo wallets, ledger, and public rounds)
- **Firebase Hosting** (serves the built React + Vite frontend)

The legacy `functions/` directory is kept only as a reference if you ever decide to upgrade to Blaze later for server-side real-money M-Pesa/IntaSend payments. It is no longer referenced in `firebase.json` or deploy scripts.

## 1. One-time Firebase Console setup

1. Open your project (`pakakumi-1b0ff`) in the [Firebase Console](https://console.firebase.google.com/).
2. Go to **Authentication → Sign-in method** and enable **Email/Password**.
3. (Optional) Under **Authentication → Templates → Password reset**, customize the sender name or email text.
4. Go to **Firestore Database** and confirm a database exists (in production mode; your `firestore.rules` will secure it).

## 2. Install, build, and deploy

From the project root:

```bash
npm --prefix frontend install
npm run build
npm install -g firebase-tools
firebase login
firebase deploy --only firestore:rules,firestore:indexes,hosting
```

Your app will deploy on the free **Spark** plan with zero billing account required.
