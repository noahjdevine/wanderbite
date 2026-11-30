import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (event: string, session: { user: { id: string } | null } | null) => void;

const listeners = vi.hoisted(() => [] as Listener[]);
const getUser = vi.hoisted(() => vi.fn());
const signOut = vi.hoisted(() => vi.fn());
const refresh = vi.hoisted(() => vi.fn());
const push = vi.hoisted(() => vi.fn());
const replace = vi.hoisted(() => vi.fn());
const leaveToPublicPage = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(search),
  useRouter: () => ({ push, replace, refresh, prefetch: vi.fn() }),
}));

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: {
      getUser,
      signOut,
      onAuthStateChange: (callback: Listener) => {
        listeners.push(callback);
        return {
          data: {
            subscription: {
              unsubscribe: () => {
                const index = listeners.indexOf(callback);
                if (index >= 0) listeners.splice(index, 1);
              },
            },
          },
        };
      },
    },
  }),
}));

vi.mock('@/lib/auth/sign-out-destination', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/sign-out-destination')>(
    '@/lib/auth/sign-out-destination',
  );
  return { ...actual, leaveToPublicPage };
});

import { SupabaseUserProvider } from '@/hooks/use-supabase-user';
import { Footer } from '@/components/layout/Footer';
import { MobileNav } from '@/components/layout/MobileNav';
import { Navbar } from '@/components/layout/Navbar';

let pathname = '/journal';
let search = '';

function ProtectedPage({ children }: { children?: ReactNode }) {
  return (
    <SupabaseUserProvider>
      <p>Private journal entry</p>
      {children}
    </SupabaseUserProvider>
  );
}

describe('sign-out from a protected page', () => {
  beforeEach(() => {
    pathname = '/journal';
    search = '';
    listeners.splice(0, listeners.length);
    getUser.mockReset();
    signOut.mockReset();
    refresh.mockReset();
    push.mockReset();
    replace.mockReset();
    leaveToPublicPage.mockReset();
    getUser.mockResolvedValue({ data: { user: { id: 'user-1' } } });
    signOut.mockImplementation(async () => {
      for (const listener of [...listeners]) listener('SIGNED_OUT', null);
      return { error: null };
    });
    window.history.pushState({}, '', '/journal');
  });

  afterEach(() => {
    cleanup();
    window.history.pushState({}, '', '/');
  });

  async function renderSignedIn(node: ReactNode, readyName: 'Sign Out' | 'Account menu' | 'Open menu') {
    render(node);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: readyName })).toBeTruthy();
    });
  }

  it('drops journal entries and leaves for sign-in from the footer', async () => {
    await renderSignedIn(
      <ProtectedPage>
        <Footer />
      </ProtectedPage>,
      'Sign Out',
    );

    fireEvent.click(within(screen.getByRole('contentinfo')).getByRole('button', { name: 'Sign Out' }));

    await waitFor(() => {
      expect(screen.queryByText('Private journal entry')).toBeNull();
    });
    expect(screen.getByRole('status').textContent).toBe('Signing out');
    expect(leaveToPublicPage).toHaveBeenCalledWith('/signin?redirectTo=%2Fjournal');
    expect(refresh).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it('drops private content from the account menu on challenges and the dashboard', async () => {
    for (const path of ['/challenges', '/dashboard'] as const) {
      cleanup();
      pathname = path;
      leaveToPublicPage.mockClear();
      window.history.pushState({}, '', path);
      await renderSignedIn(
        <SupabaseUserProvider>
          <p>Private member record</p>
          <Navbar />
        </SupabaseUserProvider>,
        'Account menu',
      );

      fireEvent.click(screen.getByRole('button', { name: 'Account menu' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Sign Out' }));

      await waitFor(() => {
        expect(screen.queryByText('Private member record')).toBeNull();
      });
      expect(leaveToPublicPage).toHaveBeenCalledWith(
        `/signin?redirectTo=${encodeURIComponent(path)}`,
      );
      expect(refresh).not.toHaveBeenCalled();
    }
  });

  it('drops private content from the mobile menu and keeps the passport query', async () => {
    pathname = '/journey';
    search = 'view=passport';
    window.history.pushState({}, '', '/journey?view=passport');
    await renderSignedIn(
      <SupabaseUserProvider>
        <p>Private passport stamps</p>
        <MobileNav />
      </SupabaseUserProvider>,
      'Account menu',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }));
    fireEvent.click(screen.getByRole('button', { name: 'Sign Out' }));

    await waitFor(() => {
      expect(screen.queryByText('Private passport stamps')).toBeNull();
    });
    expect(leaveToPublicPage).toHaveBeenCalledWith(
      '/signin?redirectTo=%2Fjourney%3Fview%3Dpassport',
    );
    expect(refresh).not.toHaveBeenCalled();
  });

  it('does not blank a public page, and ignores the initial session event', async () => {
    pathname = '/pricing';
    window.history.pushState({}, '', '/pricing');
    render(
      <SupabaseUserProvider>
        <p>Public pricing</p>
        <Footer />
      </SupabaseUserProvider>,
    );
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Sign Out' })).toBeTruthy();
    });

    for (const listener of [...listeners]) listener('INITIAL_SESSION', null);
    expect(leaveToPublicPage).not.toHaveBeenCalled();
    expect(screen.getByText('Public pricing')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Sign Out' }));
    expect(screen.getByText('Public pricing')).toBeTruthy();
    expect(leaveToPublicPage).toHaveBeenCalledWith('/signin');
    expect(refresh).not.toHaveBeenCalled();
  });
});
