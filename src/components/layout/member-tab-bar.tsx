'use client';

import { Suspense, useEffect, type ReactNode } from 'react';
import Link, { useLinkStatus } from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { BookOpen, Compass, Loader2, Target, Trophy } from 'lucide-react';
import { GlassTabBar, type GlassTabLinkProps } from '@/components/wb/glass-tab-bar';
import { cn } from '@/lib/utils';
import { useSupabaseUser } from '@/hooks/use-supabase-user';
import {
  CHALLENGES_TAB_HREF,
  DISCOVER_TAB_HREF,
  PASSPORT_TAB_HREF,
  PROGRESS_TAB_HREF,
  resolveMemberTabHref,
  shouldShowMemberTabBar,
} from '@/lib/member-tab-bar';

/** Distinct from the header nav, which is already named "Main". */
export const MEMBER_TAB_NAV_LABEL = 'Member';

const MEMBER_TAB_ITEMS = [
  { href: DISCOVER_TAB_HREF, label: 'Discover', icon: Compass },
  { href: CHALLENGES_TAB_HREF, label: 'Challenges', icon: Target },
  { href: PROGRESS_TAB_HREF, label: 'Progress', icon: Trophy },
  { href: PASSPORT_TAB_HREF, label: 'Passport', icon: BookOpen },
] as const;

function MemberTabLinkBody({ children }: { children: ReactNode }) {
  const { pending } = useLinkStatus();
  return (
    <span
      className={cn(
        'relative flex w-full flex-col items-center justify-center gap-0.5',
        pending && 'opacity-60',
      )}
      data-pending={pending ? 'true' : undefined}
    >
      {pending ? (
        <>
          <span className="sr-only">Loading</span>
          <Loader2
            className="absolute top-0 right-1 size-3 animate-spin motion-reduce:animate-none"
            aria-hidden
          />
        </>
      ) : null}
      {children}
    </span>
  );
}

function MemberTabLink({ href, className, children, ...props }: GlassTabLinkProps) {
  return (
    <Link href={href} className={className} {...props}>
      <MemberTabLinkBody>{children}</MemberTabLinkBody>
    </Link>
  );
}

function MemberTabBar() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const activeHref = resolveMemberTabHref(pathname, searchParams.toString());

  useEffect(() => {
    const root = document.documentElement;
    root.classList.add('wb-member-tabbar-on');
    return () => root.classList.remove('wb-member-tabbar-on');
  }, []);

  return (
    <GlassTabBar
      className="wb-member-tabbar"
      ariaLabel={MEMBER_TAB_NAV_LABEL}
      activeHref={activeHref}
      items={MEMBER_TAB_ITEMS}
      linkComponent={MemberTabLink}
    />
  );
}

/**
 * The content wrapper stays the same element when auth resolves. useSupabaseUser
 * starts signed out and becomes signed in after getUser(), and swapping the
 * parent would remount the page and the footer. Padding is a class on that
 * stable div. The bar is a sibling and is hidden at the xl breakpoint in CSS.
 */
export function MemberTabBarSlot({ children }: { children: ReactNode }) {
  const { signedIn } = useSupabaseUser();
  const pathname = usePathname();
  const visible = shouldShowMemberTabBar(pathname, signedIn);

  return (
    <>
      <div className={visible ? 'wb-member-tabbar-slot wb-member-tabbar-pad' : 'wb-member-tabbar-slot'}>
        {children}
      </div>
      {visible ? (
        <Suspense fallback={null}>
          <MemberTabBar />
        </Suspense>
      ) : null}
    </>
  );
}
