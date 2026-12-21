import { NextResponse, type NextRequest } from 'next/server';
import { getIronSession } from 'iron-session';
import { sessionOptions, type SessionData } from '@/lib/session';

// Every /api/admin route reads or changes CMS data, uploads to R2 or reseeds
// tables, and none of them checked the admin session. Require a logged-in
// admin here for all of them, except the login, logout and session routes the
// login page needs.
const OPEN = new Set(['/api/admin/auth/login', '/api/admin/auth/logout', '/api/admin/auth/session']);

export async function proxy(request: NextRequest) {
  if (OPEN.has(request.nextUrl.pathname)) return NextResponse.next();

  const response = NextResponse.next();
  try {
    const session = await getIronSession<SessionData>(request, response, sessionOptions);
    if (session.isLoggedIn) return response;
  } catch (error) {
    console.error('Admin session check failed:', error);
  }
  return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
}

export const config = {
  matcher: '/api/admin/:path*',
};
