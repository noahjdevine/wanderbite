import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import { drawingsAdminEnabled } from '@/lib/drawings/flag';
import { sanitizeBrowserPath } from '@/lib/sensitive-url';

/** Same shape as `hasSupabaseAuthCookie`. Chunked `.0` counts. The PKCE verifier does not. */
function isSupabaseSessionCookie(name: string, value: string): boolean {
  return /^sb-.+-auth-token(?:\.\d+)?$/.test(name) && value.length > 0;
}

function isPublicPath(pathname: string): boolean {
  return (
    pathname === '/' ||
    pathname === '/how-it-works' ||
    pathname.startsWith('/how-it-works/') ||
    pathname === '/pricing' ||
    pathname.startsWith('/pricing/') ||
    pathname === '/restaurants' ||
    pathname.startsWith('/restaurants/') ||
    pathname === '/partner' ||
    pathname.startsWith('/partner/') ||
    pathname === '/roulette' ||
    pathname.startsWith('/roulette/') ||
    pathname === '/email/unsubscribe'
  );
}

const PROTECTED_ROUTES = [
  '/checkout',
  '/dashboard',
  '/billing',
  '/challenges',
  '/journey',
  '/journal',
  '/passport',
  '/account',
  '/profile',
  '/onboarding',
  '/admin',
  '/suggest',
  '/restaurants',
] as const;

export async function updateSession(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  // Flag off: do not refresh a session and do not query. The page 404s.
  if (
    (pathname === '/admin/drawings' || pathname.startsWith('/admin/drawings/')) &&
    !drawingsAdminEnabled()
  ) {
    return NextResponse.next({ request });
  }

  const code = request.nextUrl.searchParams.get('code');
  const authType = request.nextUrl.searchParams.get('type');

  // Recovery emails that fall back to Site URL (?code= on /) → dedicated handler.
  if (code && pathname === '/') {
    const recoveryUrl = request.nextUrl.clone();
    recoveryUrl.pathname = '/auth/recovery';
    return NextResponse.redirect(recoveryUrl);
  }

  // Recovery with explicit type=recovery on any non-handler path.
  if (
    code &&
    authType === 'recovery' &&
    pathname !== '/auth/callback' &&
    pathname !== '/auth/recovery' &&
    pathname !== '/reset-password'
  ) {
    const recoveryUrl = request.nextUrl.clone();
    recoveryUrl.pathname = '/auth/recovery';
    return NextResponse.redirect(recoveryUrl);
  }

  // Anonymous visitors on public pages do not need a session refresh.
  const hasSessionCookie = request.cookies
    .getAll()
    .some((cookie) => isSupabaseSessionCookie(cookie.name, cookie.value));
  if (isPublicPath(pathname) && !hasSessionCookie) {
    return NextResponse.next({ request });
  }

  const response = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, options)
          );
        },
      },
    }
  );

  const {
    data: { user },
  } = await supabase.auth.getUser();

  // Auth entry routes + callback: don't force session redirects here (matcher also skips many of these)
  if (
    pathname.startsWith('/auth/') ||
    pathname === '/login' ||
    pathname === '/signin' ||
    pathname === '/signup' ||
    pathname.startsWith('/signup/')
  ) {
    return response;
  }

  // Public routes with a session cookie: refresh, then allow both signed-in and signed-out.
  if (isPublicPath(pathname)) {
    return response;
  }

  const isProtected = PROTECTED_ROUTES.some(
    (route) => pathname === route || pathname.startsWith(`${route}/`)
  );
  if (!user && isProtected) {
    const loginUrl = new URL('/signin', request.url);
    loginUrl.searchParams.set(
      'redirectTo',
      sanitizeBrowserPath(pathname, request.nextUrl.search)
    );
    return NextResponse.redirect(loginUrl);
  }

  if (user) {
    return response;
  }

  // Unauthenticated: redirect to login only for routes that require it (e.g. onboarding)
  if (pathname === '/onboarding') {
    return NextResponse.redirect(new URL('/signin', request.url));
  }

  return response;
}
