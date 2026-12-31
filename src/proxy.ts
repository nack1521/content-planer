import { NextResponse, type NextRequest } from 'next/server';
import { updateSession } from '@/utils/supabase/proxy';

function isOldRoute(pathname: string): boolean {
  return pathname === '/old' || pathname.startsWith('/old/');
}

export async function proxy(request: NextRequest) {
  if (!isOldRoute(request.nextUrl.pathname)) {
    return NextResponse.next();
  }
  return await updateSession(request);
}

export const config = {
  matcher: ['/old', '/old/:path*'],
};
