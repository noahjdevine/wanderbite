import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_DELETION_STARTED } from '@/lib/account/deletion-copy';

const search = vi.hoisted(() => ({ value: '' }));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(search.value),
}));

import { AccountDeletionNotice } from '@/components/account/account-deletion-notice';

afterEach(() => {
  cleanup();
  search.value = '';
});

describe('AccountDeletionNotice', () => {
  it('shows the confirmation only for the started query', () => {
    search.value = 'account-deletion=started';
    render(<AccountDeletionNotice />);
    expect(screen.getByRole('status').textContent).toBe(ACCOUNT_DELETION_STARTED);
  });

  it('renders nothing on the plain home page', () => {
    search.value = '';
    const view = render(<AccountDeletionNotice />);
    expect(view.container.textContent).toBe('');
  });
});
