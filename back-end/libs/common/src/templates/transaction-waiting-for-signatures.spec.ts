import { generateTransactionWaitingForSignaturesContent } from './transaction-waiting-for-signatures';
import { Notification } from '@entities';

jest.mock('@app/common/templates/layout', () => ({
  emailBackendHeading: jest.fn((url) => (url ? `<BACKEND:${url}>` : '')),
  emailWarning: jest.fn((msg) => `<WARNING:${msg}>`),
  renderTransactionEmailLayout: jest.fn((title, body) => `<LAYOUT title="${title}">${body}</LAYOUT>`),
  escapeHtml: jest.requireActual('@app/common/templates/layout').escapeHtml,
}));

jest.mock('@app/common/templates/index', () => ({
  getNetworkString: jest.fn((network: string) => {
    if (!network) return '';
    return network.charAt(0).toUpperCase() + network.slice(1).toLowerCase();
  }),
}));

import {
  emailWarning,
  renderTransactionEmailLayout,
} from '@app/common/templates/layout';

const makeNotification = (overrides?: Partial<{ transactionId: string; network: string }>) =>
  ({
    additionalData: {
      transactionId: overrides?.transactionId ?? 'tx-123',
      network: overrides?.network ?? 'mainnet',
    },
  } as unknown as Notification);

describe('transaction-waiting-for-signatures templates', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('grouped transactions', () => {
    it('says "one or more" instead of a count when a notification belongs to a group', () => {
      const n = makeNotification();
      (n.additionalData as Record<string, unknown>).groupId = 3;

      const result = generateTransactionWaitingForSignaturesContent(n);

      expect(result).toContain('<strong>one or more</strong> transactions waiting for your signature');
      expect(result).not.toContain('<strong>1</strong> transaction waiting');
    });
  });

  describe('empty input', () => {
    it('returns empty string when called with no arguments', () => {
      expect(generateTransactionWaitingForSignaturesContent()).toBe('');
    });

    it('does not call any layout utilities when empty', () => {
      generateTransactionWaitingForSignaturesContent();
      expect(renderTransactionEmailLayout).not.toHaveBeenCalled();
      expect(emailWarning).not.toHaveBeenCalled();
    });
  });

  describe('high-level copy', () => {
    it('uses singular noun and bolded count for one notification', () => {
      const result = generateTransactionWaitingForSignaturesContent(makeNotification());
      expect(result).toContain('You have <strong>1</strong> transaction waiting for your signature');
      expect(result).not.toContain('1 transactions');
    });

    it('uses plural noun and bolded count for multiple notifications', () => {
      const result = generateTransactionWaitingForSignaturesContent(
        makeNotification(),
        makeNotification(),
        makeNotification(),
      );
      expect(result).toContain('You have <strong>3</strong> transactions waiting for your signature');
    });

    it('uses the unified CTA text', () => {
      const result = generateTransactionWaitingForSignaturesContent(makeNotification());
      expect(result).toContain('View details in the Hedera Transaction Tool');
    });
  });

  describe('network breakdown', () => {
    it('renders a single-network breakdown', () => {
      const result = generateTransactionWaitingForSignaturesContent(
        makeNotification({ network: 'mainnet' }),
        makeNotification({ network: 'mainnet' }),
      );
      expect(result).toContain('<strong>2</strong> transactions on Mainnet');
    });

    it('renders a multi-network breakdown joined by comma', () => {
      const result = generateTransactionWaitingForSignaturesContent(
        makeNotification({ network: 'mainnet' }),
        makeNotification({ network: 'mainnet' }),
        makeNotification({ network: 'testnet' }),
      );
      expect(result).toContain('<strong>2</strong> transactions on Mainnet');
      expect(result).toContain('<strong>1</strong> transaction on Testnet');
    });
  });

  describe('privacy', () => {
    it('does not embed the transactionId', () => {
      const result = generateTransactionWaitingForSignaturesContent(
        makeNotification({ transactionId: '0.0.999@1234567890.000' }),
      );
      expect(result).not.toContain('0.0.999@1234567890.000');
      expect(result).not.toContain('0.0.999');
    });

    it('does not embed validStart timestamps', () => {
      const notification = {
        additionalData: {
          transactionId: 'tx-1',
          network: 'mainnet',
          validStart: '2099-12-31T23:59:59.000Z',
        },
      } as unknown as Notification;
      const result = generateTransactionWaitingForSignaturesContent(notification);
      expect(result).not.toContain('2099-12-31T23:59:59.000Z');
      expect(result).not.toContain('2099');
    });
  });

  describe('layout integration', () => {
    it('calls renderTransactionEmailLayout with correct title', () => {
      generateTransactionWaitingForSignaturesContent(makeNotification());
      expect(renderTransactionEmailLayout).toHaveBeenCalledWith(
        'Transaction Signature Request',
        expect.any(String),
      );
    });

    it('calls emailWarning with the admin contact message', () => {
      generateTransactionWaitingForSignaturesContent(makeNotification());
      expect(emailWarning).toHaveBeenCalledWith(
        "If this wasn't expected, please contact your administrator.",
      );
    });

    it('returns the output of renderTransactionEmailLayout', () => {
      const result = generateTransactionWaitingForSignaturesContent(makeNotification());
      expect(result).toContain('<LAYOUT title="Transaction Signature Request">');
    });

    it('renders the backend heading above the intro when appUrl is set', () => {
      const n = makeNotification();
      (n.additionalData as Record<string, unknown>).appUrl = 'https://www.acmeproduction.com';
      const result = generateTransactionWaitingForSignaturesContent(n);
      expect(result).toContain('<BACKEND:https://www.acmeproduction.com>');
      expect(result.indexOf('<BACKEND:')).toBeLessThan(result.indexOf('waiting for your signature'));
    });

    it('omits the backend heading when appUrl is not set', () => {
      const result = generateTransactionWaitingForSignaturesContent(makeNotification());
      expect(result).not.toContain('<BACKEND:');
    });

    it('handles missing additionalData gracefully', () => {
      expect(() =>
        generateTransactionWaitingForSignaturesContent({} as Notification),
      ).not.toThrow();
    });
  });
});
