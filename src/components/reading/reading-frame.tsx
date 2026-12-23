import type { ReactNode } from 'react';
import { PRIVACY_EMAIL, SUPPORT_EMAIL } from '@/lib/contact';

/**
 * Night intro and cream sheet for /contact, /privacy, /terms, and /rules.
 * The class lives in wanderbite-theme.css so privacy and terms page sources
 * can stay byte-for-byte the attested LEGAL_CONTENT_ID.
 */
export function ReadingFrame({
  children,
  contactNotice = false,
}: {
  children: ReactNode;
  contactNotice?: boolean;
}) {
  return (
    <div className="wb-reading">
      {contactNotice ? <LegalContactNotice /> : null}
      {children}
    </div>
  );
}

function LegalContactNotice() {
  return (
    <p className="wb-reading-notice">
      To reach us, email{' '}
      <a href={`mailto:${PRIVACY_EMAIL}`}>{PRIVACY_EMAIL}</a> for privacy
      requests or <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a> for
      anything else. Please don&apos;t use the wanderbite.com addresses listed
      below.
    </p>
  );
}
