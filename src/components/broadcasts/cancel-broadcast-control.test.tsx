import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import messages from '@app-messages';

import {
  CancelBroadcastControl,
  type CancelBroadcastControlProps,
} from './cancel-broadcast-control';

function render(overrides: Partial<CancelBroadcastControlProps> = {}) {
  const props: CancelBroadcastControlProps = {
    status: 'sending',
    pendingCount: 3,
    confirming: false,
    cancelling: false,
    onRequest: () => {},
    onConfirm: () => {},
    onDismiss: () => {},
    ...overrides,
  };
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <CancelBroadcastControl {...props} />
    </NextIntlClientProvider>
  );
}

describe('CancelBroadcastControl', () => {
  it('renders the cancel button for active and queued broadcasts', () => {
    for (const status of ['draft', 'scheduled', 'sending']) {
      const html = render({ status });
      expect(html).toContain('Cancel broadcast');
      expect(html).toContain('Stop this broadcast and cancel pending recipients');
    }
  });

  it('renders an inline confirmation with the pending recipient count', () => {
    const html = render({ confirming: true, pendingCount: 3 });
    expect(html).toContain('3 pending recipients will not be messaged.');
    expect(html).toContain('This cannot be undone.');
    expect(html).toContain('Yes, cancel');
    expect(html).toContain('>Cancel<');
  });

  it('handles a confirmation when there are no pending recipients', () => {
    const html = render({ confirming: true, pendingCount: 0 });
    expect(html).toContain('This broadcast will be marked cancelled.');
  });

  it('shows a disabled loading state while cancelling', () => {
    const html = render({ confirming: true, cancelling: true });
    expect(html).toContain('Cancelling…');
    expect(html.match(/disabled=""/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('renders nothing for terminal broadcasts', () => {
    for (const status of ['sent', 'failed', 'cancelled']) {
      expect(render({ status })).toBe('');
      expect(render({ status, confirming: true })).toBe('');
    }
  });
});
