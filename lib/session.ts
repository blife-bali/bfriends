import { getIronSession } from 'iron-session';
import { cookies } from 'next/headers';

export interface SessionData {
  userId: number;
  username: string;
  isLoggedIn: boolean;
}

// The cookie is sealed with SESSION_SECRET. The fallback is public (it is in
// this file), so anyone could forge an admin cookie with it: production must
// set the secret. Read lazily so a build without it still compiles.
function sessionPassword(): string {
  const secret = process.env.SESSION_SECRET?.trim();
  if (secret) return secret;
  if (process.env.NODE_ENV === 'production') throw new Error('SESSION_SECRET must be set');
  return 'complex_password_at_least_32_characters_long_for_bfriends_cms_admin';
}

export const sessionOptions = {
  get password() {
    return sessionPassword();
  },
  cookieName: 'bfriends_admin_session',
  cookieOptions: {
    secure: process.env.NODE_ENV === 'production',
    httpOnly: true,
    sameSite: 'lax' as const,
    maxAge: 60 * 60 * 8,
  },
};

export async function getSession() {
  const cookieStore = await cookies();
  return getIronSession<SessionData>(cookieStore, sessionOptions);
}
