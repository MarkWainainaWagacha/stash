# Browser-Only Setup: GitHub + Firebase Spark + Vercel (IntaSend)

No terminal, no VS Code, and **no Firebase Blaze plan** required.

## Step 1: Upload to GitHub
1. Extract the zip and upload the contents inside `pakakumi-complete/` to your GitHub repository on the `main` branch.
2. In GitHub **Settings → Secrets and variables → Actions → Secrets**, add:
   - `FIREBASE_SERVICE_ACCOUNT` = the JSON of a **fresh** service account key from Firebase Console (**Project Settings → Service accounts → Generate new private key**).
3. In Firebase Console **Authentication → Sign-in method**, make sure **Email/Password** is enabled (powers phone-number + password login and free recovery-email password resets).

## Step 2: Connect the same GitHub repo to Vercel (free Hobby plan)
1. Go to [vercel.com](https://vercel.com), sign in with GitHub, and click **Add New → Project**.
2. Import your repository.
3. Under **Environment Variables**, add:
   - `INTASEND_SECRET_KEY` = your `ISSecretKey_test_...` (sandbox) or `ISSecretKey_live_...` (live)
   - `INTASEND_WEBHOOK_CHALLENGE` = any secret phrase you choose (e.g., `pakakumi_secret_2026`)
   - `FIREBASE_SERVICE_ACCOUNT` = the same fresh Firebase service account JSON
4. Click **Deploy** and copy your Vercel URL (e.g., `https://pakakumi.vercel.app`).

*(Note: IntaSend automatically uses sandbox vs. live based on your secret key prefix—`ISSecretKey_test_` vs. `ISSecretKey_live_`.)*

## Step 3: Link IntaSend webhook & your frontend
1. In your **IntaSend Dashboard → Webhooks**:
   - URL: `https://YOUR-VERCEL-URL.vercel.app/api/webhook`
   - Challenge: the exact same phrase you put in `INTASEND_WEBHOOK_CHALLENGE`
2. In your GitHub repo **Settings → Secrets and variables → Actions → Variables** (not Secrets), add:
   - `VITE_API_URL` = `https://YOUR-VERCEL-URL.vercel.app` (no trailing slash)
3. Open the **Actions** tab on GitHub and click **Run workflow** on **Build and deploy Pakakumi (Spark plan)**.

Once deployed, the **Deposit** and **Withdraw** buttons in your app will connect straight to your Vercel IntaSend API.
