'use client';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { currentOriginPathname, posthogBeforeSend } from '@/lib/posthog-before-send';

const posthogKey = process.env.NEXT_PUBLIC_POSTHOG_KEY?.trim();
const posthogHost =
  process.env.NEXT_PUBLIC_POSTHOG_HOST?.trim() || 'https://us.i.posthog.com';

type PostHogClient = {
  capture: (event: string, properties?: Record<string, unknown>) => void;
  init: (
    key: string,
    options: {
      api_host: string;
      person_profiles: 'identified_only';
      capture_pageview: false;
      capture_pageleave: true;
      autocapture: false;
      disable_session_recording: true;
      before_send: typeof posthogBeforeSend;
    },
  ) => void;
  config: unknown;
};

function PageView({ client }: { client: PostHogClient }) {
  const pathname = usePathname();

  useEffect(() => {
    if (pathname && client) {
      client.capture('$pageview', { $current_url: currentOriginPathname() });
    }
  }, [pathname, client]);

  return null;
}

export function PostHogProvider({ children }: { children: React.ReactNode }) {
  const [client, setClient] = useState<PostHogClient | null>(null);

  useEffect(() => {
    if (!posthogKey) return;
    let cancelled = false;
    let started = false;
    let idleId = 0;
    let timerId = 0;

    const start = () => {
      if (started || cancelled) return;
      started = true;
      void import('posthog-js').then((mod) => {
        if (cancelled) return;
        const posthog = mod.default;
        if (!posthog.config) {
          posthog.init(posthogKey, {
            api_host: posthogHost,
            person_profiles: 'identified_only',
            capture_pageview: false,
            capture_pageleave: true,
            autocapture: false,
            disable_session_recording: true,
            before_send: posthogBeforeSend,
          });
        }
        setClient(posthog);
      });
    };

    const schedule = () => {
      if (typeof window.requestIdleCallback === 'function') {
        idleId = window.requestIdleCallback(start, { timeout: 2000 });
      } else {
        timerId = window.setTimeout(start, 200);
      }
    };

    if (document.readyState === 'complete') schedule();
    else window.addEventListener('load', schedule, { once: true });
    window.addEventListener('pointerdown', start, { once: true, passive: true });
    window.addEventListener('keydown', start, { once: true });

    return () => {
      cancelled = true;
      window.removeEventListener('load', schedule);
      window.removeEventListener('pointerdown', start);
      window.removeEventListener('keydown', start);
      if (idleId !== 0 && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId);
      }
      if (timerId !== 0) window.clearTimeout(timerId);
    };
  }, []);

  if (!posthogKey) {
    return <>{children}</>;
  }

  return (
    <>
      {children}
      {client ? <PageView client={client} /> : null}
    </>
  );
}
