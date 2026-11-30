'use client';

import { createContext, createElement, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import { createClient } from '@/lib/supabase/client';

type SessionSnapshot = {
  pathname: string;
  user: User | null;
  ready: boolean;
  optimisticSignedIn: boolean;
};

type SupabaseUserValue = {
  user: User | null;
  loading: boolean;
  signedIn: boolean;
};

const SupabaseUserContext = createContext<SupabaseUserValue | null>(null);

/**
 * Auth cookie written by @supabase/ssr. Chunked as `.0`, `.1`, …
 * Excludes the PKCE `auth-token-code-verifier` cookie.
 */
export function hasSupabaseAuthCookie(): boolean {
  if (typeof document === 'undefined') return false;
  return document.cookie.split(/;\s*/).some((part) => {
    const name = part.slice(0, part.indexOf('='));
    const value = part.slice(name.length + 1);
    return /^sb-.+-auth-token(?:\.\d+)?$/.test(name) && value.length > 0;
  });
}

/**
 * One client session for the whole tree. The header stays mounted across a
 * server-action sign-in redirect, so getUser() runs again when the path
 * changes. A session cookie already on the document is the optimistic first
 * value for that navigation, before the read returns. The first paint stays
 * signed out so the server HTML and the client hydration match. Navbar, the
 * drawer, the footer, and the tab bar all read this context.
 */
export function SupabaseUserProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const clientRef = useRef<SupabaseClient | null>(null);
  const [snapshot, setSnapshot] = useState<SessionSnapshot>({
    pathname,
    user: null,
    ready: false,
    optimisticSignedIn: false,
  });

  if (snapshot.pathname !== pathname) {
    setSnapshot({
      pathname,
      user: null,
      ready: false,
      optimisticSignedIn: hasSupabaseAuthCookie(),
    });
  }

  function client(): SupabaseClient {
    clientRef.current ??= createClient();
    return clientRef.current;
  }

  useEffect(() => {
    const {
      data: { subscription },
    } = client().auth.onAuthStateChange((event, session) => {
      if (event === 'INITIAL_SESSION') return;
      setSnapshot((current) => ({
        pathname: current.pathname,
        user: session?.user ?? null,
        ready: true,
        optimisticSignedIn: false,
      }));
    });

    return () => subscription.unsubscribe();
  }, []);

  useEffect(() => {
    let cancelled = false;
    void client().auth.getUser().then(
      ({ data }) => {
        if (cancelled) return;
        setSnapshot({
          pathname,
          user: data.user ?? null,
          ready: true,
          optimisticSignedIn: false,
        });
      },
      () => {
        if (cancelled) return;
        setSnapshot({
          pathname,
          user: null,
          ready: true,
          optimisticSignedIn: false,
        });
      },
    );

    return () => {
      cancelled = true;
    };
  }, [pathname]);

  const known = snapshot.ready && snapshot.pathname === pathname;
  const signedIn = known ? snapshot.user != null : snapshot.optimisticSignedIn;
  const value: SupabaseUserValue = {
    user: known ? snapshot.user : null,
    loading: !known && !signedIn,
    signedIn,
  };

  return createElement(SupabaseUserContext.Provider, { value }, children);
}

export function useSupabaseUser(): SupabaseUserValue {
  const value = useContext(SupabaseUserContext);
  if (!value) {
    throw new Error('useSupabaseUser must be used within SupabaseUserProvider');
  }
  return value;
}
