import { describe, expect, test, vi, beforeEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';

import { TransactionStatus, type ITransactionFull } from '@shared/interfaces';

import ReviewerSection from '@renderer/pages/TransactionDetails/components/ReviewerSection.vue';
import type { ReviewHashStatus } from '@renderer/services/reviewerReviewService';

const userStore = vi.hoisted(() => ({
  selectedOrganization: { userId: 7, serverUrl: 'http://org' },
  personal: { id: 'p1' },
  keyPairs: [{ public_key: 'pk1' }] as { public_key: string }[],
}));

vi.mock('@renderer/stores/storeUser', () => ({ default: vi.fn(() => userStore) }));
vi.mock('@renderer/stores/storeContacts', () => ({
  default: vi.fn(() => ({ getContact: () => undefined })),
}));

// The signature check itself is covered in the service spec; here a signed record verifies
// unless a test says otherwise
const verifySignatureMock = vi.hoisted(() => vi.fn());
vi.mock('@renderer/utils/reviewerReviewVerification', async importOriginal => ({
  ...(await importOriginal<object>()),
  verifyReviewSignature: verifySignatureMock,
}));

const member = (
  userId: number,
  keyId: number,
  accepted: boolean | null,
  note: string | null = null,
) => ({
  userId,
  userKey: { id: keyId, publicKey: `pk${keyId}` },
  accepted,
  note,
  signature: accepted === null ? null : 'aa',
  actionedAt: null,
});

const makeTransaction = (status: TransactionStatus, members = [member(7, 1, null)]) =>
  ({
    id: 1,
    transactionId: '0.0.1@1.0',
    transactionHash: '0xhash',
    status,
    reviewerLists: [{ id: 10, name: 'Treasury', description: null, threshold: 2, members }],
  }) as unknown as ITransactionFull;

const mountSection = async (
  transaction: ITransactionFull,
  hashStatus: ReviewHashStatus = 'consistent',
) => {
  const wrapper = mount(ReviewerSection, { props: { transaction, hashStatus } });
  await flushPromises();
  return wrapper;
};

describe('ReviewerSection.vue', () => {
  beforeEach(() => {
    userStore.keyPairs = [{ public_key: 'pk1' }];
    verifySignatureMock
      .mockReset()
      .mockImplementation((_id, _hash, m) => (m.signature === null ? null : 'verified'));
  });

  test('shows the list name with threshold progress counting only verified acceptances', async () => {
    verifySignatureMock.mockImplementation((_id, _hash, m) =>
      m.userId === 2 ? 'invalid' : 'verified',
    );
    const wrapper = await mountSection(
      makeTransaction(TransactionStatus.READY_FOR_REVIEW, [member(1, 2, true), member(2, 3, true)]),
    );
    expect(wrapper.text()).toContain('Treasury (1 of 2)');
    expect(wrapper.text()).toContain('Invalid record');
    expect(wrapper.findAll('[data-testid="span-checkmark-reviewer"]')).toHaveLength(1);
    expect(wrapper.find('[data-testid="span-checkmark-reviewer-list"]').exists()).toBe(false);
  });

  test('checks the list once its threshold is met', async () => {
    const wrapper = await mountSection(
      makeTransaction(TransactionStatus.READY_FOR_REVIEW, [member(1, 2, true), member(2, 3, true)]),
    );
    expect(wrapper.find('[data-testid="span-checkmark-reviewer-list"]').exists()).toBe(true);
  });

  test('does not label pending members', async () => {
    const wrapper = await mountSection(makeTransaction(TransactionStatus.READY_FOR_REVIEW));
    expect(wrapper.text()).not.toContain('Pending');
    expect(wrapper.find('[data-testid="span-checkmark-reviewer"]').exists()).toBe(false);
  });

  test('flags a record whose key is no longer available as unverifiable and does not count it', async () => {
    verifySignatureMock.mockImplementation(() => 'unverifiable');
    const wrapper = await mountSection(
      makeTransaction(TransactionStatus.READY_FOR_REVIEW, [member(1, 2, true)]),
    );
    expect(wrapper.text()).toContain('Treasury (0 of 2)');
    expect(wrapper.text()).toContain('Unverifiable');
  });

  test('checks each record against the transaction hash the server sent', async () => {
    await mountSection(makeTransaction(TransactionStatus.READY_FOR_REVIEW, [member(1, 2, true)]));
    expect(verifySignatureMock).toHaveBeenCalledWith(
      1,
      '0xhash',
      expect.objectContaining({ userId: 1 }),
    );
  });

  test('shows a verified rejection without repeating its note', async () => {
    const wrapper = await mountSection(
      makeTransaction(TransactionStatus.READY_FOR_REVIEW, [member(1, 2, false, 'too risky')]),
    );
    expect(wrapper.text()).not.toContain('too risky');
    expect(wrapper.find('[data-testid="span-rejected-reviewer"]').exists()).toBe(true);
    expect(wrapper.find('.text-danger:not(.bi)').exists()).toBe(true);
  });

  test.each(['unchecked', 'mismatch'] as const)(
    'treats signed records as unverifiable, and counts none, when the hash status is %s',
    async hashStatus => {
      const wrapper = await mountSection(
        makeTransaction(TransactionStatus.READY_FOR_REVIEW, [
          member(1, 2, true),
          member(2, 3, false, 'no'),
        ]),
        hashStatus,
      );
      expect(verifySignatureMock).not.toHaveBeenCalled();
      expect(wrapper.text()).toContain('Treasury (0 of 2)');
      expect(wrapper.findAll('.text-warning')).toHaveLength(2);
      expect(wrapper.find('[data-testid="span-checkmark-reviewer"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="span-rejected-reviewer"]').exists()).toBe(false);
    },
  );

  test('shows no verdicts while the hash check is still running', async () => {
    const wrapper = await mountSection(
      makeTransaction(TransactionStatus.READY_FOR_REVIEW, [member(1, 2, true)]),
      'checking',
    );
    expect(wrapper.text()).not.toContain('Unverifiable');
    expect(wrapper.find('[data-testid="span-checkmark-reviewer"]').exists()).toBe(false);
  });

  test('renders nothing for a transaction from a server that sends no reviewer lists', async () => {
    const transaction = { ...makeTransaction(TransactionStatus.READY_FOR_REVIEW), reviewerLists: undefined };
    const wrapper = await mountSection(transaction);
    expect(wrapper.find('[data-testid="section-reviewers"]').exists()).toBe(false);
  });
});
