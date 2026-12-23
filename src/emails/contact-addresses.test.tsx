import { render, toPlainText } from '@react-email/components';
import { describe, expect, it } from 'vitest';
import { SUPPORT_EMAIL } from '@/lib/contact';
import { RedemptionReminderEmail } from '@/emails/redemption-reminder';
import { SubscriptionConfirmationEmail } from '@/emails/subscription-confirmation';

describe('transactional email contact addresses', () => {
  it('shows support@wanderbite.co in the redemption reminder HTML and plain text', async () => {
    const html = await render(
      <RedemptionReminderEmail
        baseUrl="https://wanderbite.co"
        restaurantNames={['North Grill']}
        daysLeft={3}
        unsubscribeUrl="https://wanderbite.co/unsubscribe"
      />,
    );
    const text = toPlainText(html);
    expect(html).toContain(SUPPORT_EMAIL);
    expect(html).toContain(`mailto:${SUPPORT_EMAIL}`);
    expect(html).not.toContain('@wanderbite.com');
    expect(text).toContain(SUPPORT_EMAIL);
    expect(text).not.toContain('@wanderbite.com');
  });

  it('shows support@wanderbite.co in the subscription confirmation HTML and plain text', async () => {
    const html = await render(
      <SubscriptionConfirmationEmail baseUrl="https://wanderbite.co" />,
    );
    const text = toPlainText(html);
    expect(html).toContain(SUPPORT_EMAIL);
    expect(html).toContain(`mailto:${SUPPORT_EMAIL}`);
    expect(html).not.toContain('@wanderbite.com');
    expect(text).toContain(SUPPORT_EMAIL);
    expect(text).not.toContain('@wanderbite.com');
  });
});
