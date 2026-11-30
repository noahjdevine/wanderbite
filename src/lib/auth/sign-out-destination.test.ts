import { describe, expect, it } from 'vitest';
import {
  isProtectedMemberPath,
  isPublicPath,
  signInHrefAfterSignOut,
} from '@/lib/auth/sign-out-destination';

describe('signInHrefAfterSignOut', () => {
  it('sends a protected page to sign-in and keeps a return path', () => {
    for (const path of ['/journal', '/challenges', '/dashboard', '/account', '/onboarding']) {
      expect(isProtectedMemberPath(path)).toBe(true);
      expect(signInHrefAfterSignOut(path)).toBe(`/signin?redirectTo=${encodeURIComponent(path)}`);
    }
    expect(signInHrefAfterSignOut('/journal/notes/abc')).toBe(
      '/signin?redirectTo=%2Fjournal%2Fnotes%2Fabc',
    );
    expect(signInHrefAfterSignOut('/journey', '?view=passport')).toBe(
      '/signin?redirectTo=%2Fjourney%3Fview%3Dpassport',
    );
  });

  it('drops one-time secrets from the return path', () => {
    expect(signInHrefAfterSignOut('/billing', '?code=secret&session=xyz')).toBe(
      '/signin?redirectTo=%2Fbilling%3Fsession%3Dxyz',
    );
  });

  it('sends a public page to sign-in without a protected return path', () => {
    expect(isPublicPath('/pricing')).toBe(true);
    expect(isProtectedMemberPath('/pricing')).toBe(false);
    expect(isProtectedMemberPath('/restaurants')).toBe(false);
    expect(isProtectedMemberPath('/')).toBe(false);
    expect(signInHrefAfterSignOut('/pricing')).toBe('/signin');
    expect(signInHrefAfterSignOut('/restaurants', '?city=mckinney')).toBe('/signin');
    expect(signInHrefAfterSignOut('/')).toBe('/signin');
  });
});
