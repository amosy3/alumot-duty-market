import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { Env } from './env';

// Google's public keys for Firebase Auth ID tokens. jose caches them per Worker instance.
const FIREBASE_JWKS = createRemoteJWKSet(
  new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'),
);

export interface Identity {
  uid: string;
  email: string;
  emailVerified: boolean;
  name: string | null;
}

/** Local development only: a typed email instead of a real login, and only on localhost. */
export function devAuthEnabled(req: Request, env: Env): boolean {
  if (env.DEV_AUTH !== '1') return false;
  const host = new URL(req.url).hostname;
  return host === 'localhost' || host === '127.0.0.1';
}

export async function identify(req: Request, env: Env): Promise<Identity | null> {
  if (devAuthEnabled(req, env)) {
    const email = req.headers.get('x-dev-email')?.trim().toLowerCase();
    if (email) return { uid: `dev:${email}`, email, emailVerified: req.headers.get('x-dev-unverified') !== '1', name: null };
  }

  const header = req.headers.get('authorization') ?? '';
  if (!header.startsWith('Bearer ') || !env.FIREBASE_PROJECT_ID) return null;
  try {
    const { payload } = await jwtVerify(header.slice(7), FIREBASE_JWKS, {
      issuer: `https://securetoken.google.com/${env.FIREBASE_PROJECT_ID}`,
      audience: env.FIREBASE_PROJECT_ID,
      algorithms: ['RS256'],
    });
    const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
    if (typeof payload.sub !== 'string' || !payload.sub || !email) return null;
    return {
      uid: payload.sub,
      email,
      emailVerified: payload.email_verified === true,
      name: typeof payload.name === 'string' ? payload.name : null,
    };
  } catch {
    return null;
  }
}

export function adminEmails(env: Env): string[] {
  return (env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}
