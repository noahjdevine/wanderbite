import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '../../../..');

function source(rel: string): string {
  return readFileSync(path.join(ROOT, rel), 'utf8');
}

describe('checkout success pages', () => {
  it('sends signed-out visitors to sign in and does not claim membership', () => {
    const checkout = source('src/app/checkout/success/page.tsx');
    const legacy = source('src/app/(site)/success/page.tsx');
    expect(checkout).toMatch(/checkoutSuccessSignInPath/);
    expect(checkout).not.toMatch(/You're subscribed|payment went through|subscription_status/);
    expect(legacy).toMatch(/redirect\(checkoutSuccessPath/);
    expect(legacy).not.toMatch(/You're subscribed|payment went through/);
  });

  it('does not let the client read membership from the browser database', () => {
    const client = source('src/components/checkout/checkout-success-client.tsx');
    expect(client).toMatch(/getCheckoutSuccessStatus/);
    expect(client).not.toMatch(/subscription_status/);
    expect(client).not.toMatch(/checkout=success/);
  });
});
