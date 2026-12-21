import { generateTransactionReviewerRejectionContent } from './transaction-reviewer-rejection';
import { Notification } from '@entities';

jest.mock('@app/common/templates/layout', () => ({
  emailBackendHeading: jest.fn(url => (url ? `<BACKEND:${url}>` : '')),
  emailWarning: jest.fn(msg => `<WARNING:${msg}>`),
  renderTransactionEmailLayout: jest.fn((title, body) => `<LAYOUT title="${title}">${body}</LAYOUT>`),
  escapeHtml: jest.requireActual('@app/common/templates/layout').escapeHtml,
}));

jest.mock('@app/common/templates/index', () => ({
  getNetworkString: jest.fn((network: string) => {
    if (!network) return '';
    return network.charAt(0).toUpperCase() + network.slice(1).toLowerCase();
  }),
}));

import { emailWarning, renderTransactionEmailLayout } from '@app/common/templates/layout';

const makeNotification = (network = 'mainnet', appUrl?: string) =>
  ({
    additionalData: { transactionId: 'tx-123', network, ...(appUrl ? { appUrl } : {}) },
  }) as unknown as Notification;

describe('transaction-reviewer-rejection template', () => {
  it('says "one or more" instead of a count when a notification belongs to a group', () => {
    const n = makeNotification();
    (n.additionalData as Record<string, unknown>).groupId = 3;

    const result = generateTransactionReviewerRejectionContent(n);

    expect(result).toContain('<strong>One or more</strong> transactions were rejected by a reviewer');
  });

  beforeEach(() => jest.clearAllMocks());

  it('returns empty string and skips the layout when called with no notifications', () => {
    expect(generateTransactionReviewerRejectionContent()).toBe('');
    expect(renderTransactionEmailLayout).not.toHaveBeenCalled();
  });

  it('uses the singular phrasing for one notification', () => {
    const result = generateTransactionReviewerRejectionContent(makeNotification());
    expect(result).toContain('<strong>1</strong> transaction was rejected by a reviewer.');
  });

  it('uses the plural phrasing for several notifications', () => {
    const result = generateTransactionReviewerRejectionContent(
      makeNotification(),
      makeNotification('testnet'),
    );
    expect(result).toContain('<strong>2</strong> transactions were rejected by a reviewer.');
  });

  it('renders inside the layout with the rejection title and warning', () => {
    generateTransactionReviewerRejectionContent(makeNotification());
    expect(renderTransactionEmailLayout).toHaveBeenCalledWith(
      'Transaction Rejected',
      expect.any(String),
    );
    expect(emailWarning).toHaveBeenCalled();
  });

  it('includes the network breakdown and backend heading', () => {
    const result = generateTransactionReviewerRejectionContent(
      makeNotification('mainnet', 'https://backend.example'),
    );
    expect(result).toContain('Mainnet');
    expect(result).toContain('<BACKEND:https://backend.example>');
  });
});
