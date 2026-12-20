import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import type { VercelRequest } from '@vercel/node';

function initAdmin() {
  if (getApps().length > 0) return;

  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) {
    throw new Error('Missing FIREBASE_SERVICE_ACCOUNT environment variable in Vercel.');
  }

  let parsed: Record<string, string>;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('FIREBASE_SERVICE_ACCOUNT is not valid JSON.');
  }

  initializeApp({
    credential: cert(parsed as Parameters<typeof cert>[0]),
  });
}

export function getAdminAuth() {
  initAdmin();
  return getAuth();
}

export function getAdminDb() {
  initAdmin();
  return getFirestore();
}

export { FieldValue };

export async function verifyBearerUser(req: VercelRequest): Promise<{ uid: string; email?: string }> {
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) {
    throw new Error('Unauthorized: missing Bearer token.');
  }
  const decoded = await getAdminAuth().verifyIdToken(match[1]);
  return { uid: decoded.uid, email: decoded.email };
}
