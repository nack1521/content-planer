import { NextResponse, type NextRequest } from 'next/server';
import { updateSession } from '@/utils/supabase/proxy';

const V1_BYPASS_PREFIXES = ['/v1', '/api/v1', '/api/auth'] as const;

function isV1Route(pathname: string): boolean {
  return V1_BYPASS_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}

export async function proxy(request: NextRequest) {
  if (isV1Route(request.nextUrl.pathname)) {
    return NextResponse.next();
  }
  return await updateSession(request);
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for:
     * - v1 runtime & Better Auth routes (/v1, /api/v1, /api/auth)
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico, favicon.svg, icon.svg
     * - static image extensions (svg, png, jpg, jpeg, gif, webp)
     */
    '/((?!v1(?:/|$)|api/v1(?:/|$)|api/auth(?:/|$)|_next/static|_next/image|favicon.ico|favicon.svg|icon.svg|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
