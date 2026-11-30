import { sanitizeBrowserPath } from '@/lib/sensitive-url';

/**
 * Routes that skip the session refresh when no auth cookie is present.
 * Kept in step with `updateSession`: a public path is not a protected page,
 * even when it also appears in the protected list (`/restaurants`).
 */
export function isPublicPath(pathname: string): boolean {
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

/** Paths where a signed-out request is redirected to `/signin`. */
export function isProtectedMemberPath(pathname: string): boolean {
  if (isPublicPath(pathname)) return false;
  return PROTECTED_ROUTES.some(
    (route) => pathname === route || pathname.startsWith(`${route}/`),
  );
}

/**
 * Where a signed-out member should land. Protected pages keep `redirectTo`
 * so signing back in can return. Public pages go to the sign-in screen.
 */
export function signInHrefAfterSignOut(pathname: string, search = ''): string {
  if (!isProtectedMemberPath(pathname)) return '/signin';
  const redirectTo = sanitizeBrowserPath(pathname, search);
  return `/signin?redirectTo=${encodeURIComponent(redirectTo)}`;
}

/**
 * Full document navigation. A client `router.refresh()` of the current
 * protected route can reuse the segment cache and leave that page rendered.
 */
export function leaveToPublicPage(href: string): void {
  if (typeof window === 'undefined') return;
  window.location.replace(href);
}
