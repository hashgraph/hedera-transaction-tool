// @vitest-environment happy-dom
/* What the details page tells the user about review integrity, with the real transaction bytes,
 * the real hash check and the real signature verification. Only the boundaries are faked (stores,
 * the organization cache, the mirror-node signature computation). */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import {
  AccountCreateTransaction,
  AccountId,
  Client,
  Hbar,
  PrivateKey,
  Timestamp,
  TransactionId,
} from '@hiero-ledger/sdk';

import { TransactionStatus, type ITransactionFull } from '@shared/interfaces';
import TransactionDetails from '@renderer/pages/TransactionDetails/TransactionDetails.vue';
import { ToastManager } from '@renderer/utils/ToastManager.ts';

const lookupMock = vi.hoisted(() => vi.fn());
const userStore = vi.hoisted(() => ({
  keyPairs: [] as unknown[],
  selectedOrganization: { userId: 1, serverUrl: 'https://org.example.com', admin: false },
}));

vi.mock('@shared/constants', async importOriginal => ({
  ...(await importOriginal<object>()),
  FEATURE_REVIEWER_ENABLED: true,
}));
vi.mock('vue-router', () => ({
  useRouter: () => ({
    currentRoute: { value: { params: { id: '101' } } },
    back: vi.fn(),
    push: vi.fn(),
    previousTab: undefined,
  }),
  useRoute: () => ({ params: { id: '101' }, query: {} }),
  onBeforeRouteLeave: vi.fn(),
}));
vi.mock('@renderer/stores/storeUser', () => ({ default: vi.fn(() => userStore) }));
vi.mock('@renderer/stores/storeNetwork', () => ({
  default: vi.fn(() => ({ network: 'testnet', mirrorNodeBaseURL: 'https://mirror' })),
}));
vi.mock('@renderer/stores/storeContacts', () => ({
  default: vi.fn(() => ({ contacts: [], getContact: () => undefined })),
}));
vi.mock('@renderer/stores/storeNotifications.ts', () => ({
  default: vi.fn(() => ({ currentOrganizationNotifications: [], markAsReadIds: vi.fn() })),
}));
vi.mock('@renderer/composables/useSetDynamicLayout', () => ({
  default: vi.fn(),
  LOGGED_IN_LAYOUT: 'LOGGED_IN_LAYOUT',
}));
vi.mock('@renderer/composables/useWebsocketSubscription', () => ({ default: vi.fn() }));
vi.mock('@renderer/caches/AppCache.ts', () => ({
  AppCache: {
    inject: () => ({
      backendTransaction: { lookup: lookupMock, forget: vi.fn() },
      computeSignatureKey: vi.fn().mockResolvedValue(null),
    }),
  },
}));
vi.mock('@renderer/services/organization', () => ({ getTransactionGroupById: vi.fn() }));
vi.mock('@renderer/services/transactionService', () => ({ getTransaction: vi.fn() }));
vi.mock('@renderer/services/transactionGroupsService', () => ({ getGroup: vi.fn() }));
vi.mock('@renderer/components/Transaction/Details/txTypeComponentMapping', () => ({
  default: { ACCOUNT_CREATE: { template: '<div />' } },
}));
vi.mock('@renderer/utils', async importOriginal => ({
  ...(await importOriginal<object>()),
  isLoggedInOrganization: vi.fn(() => true),
}));

import { buildReviewAttestationMessage } from '@renderer/utils/reviewerReviewVerification';
import { computeTransactionHash } from '@renderer/utils/sdk';
import { uint8ToHex } from '@renderer/utils';

const frozenBytes = (nanos = 0) => {
  const client = Client.forTestnet();
  const bytes = new AccountCreateTransaction()
    .setKeyWithoutAlias(PrivateKey.generateED25519().publicKey)
    .setInitialBalance(new Hbar(1))
    .setTransactionId(
      TransactionId.withValidStart(
        AccountId.fromString('0.0.1234'),
        new Timestamp(1_700_000_000, nanos),
      ),
    )
    .freezeWith(client)
    .toBytes();
  client.close();
  return bytes;
};

const reviewerKey = PrivateKey.generateED25519();

// A member record as the organization would serve it after the reviewer signed
const signedMember = (
  hash: string,
  accepted: boolean,
  note: string | null,
  overrides: Record<string, unknown> = {},
) => {
  const signature = reviewerKey.sign(buildReviewAttestationMessage(101, accepted, note, hash));
  return {
    userId: 2,
    userKey: { id: 20, publicKey: reviewerKey.publicKey.toStringRaw() },
    accepted,
    note,
    signature: uint8ToHex(signature),
    actionedAt: null,
    ...overrides,
  };
};

const makeTransaction = async (
  members: unknown[],
  { servedHash, bytes }: { servedHash?: string; bytes?: Uint8Array } = {},
) => {
  const unsigned = bytes ?? frozenBytes();
  return {
    id: 101,
    transactionId: '0.0.1234@1700000000.0',
    transactionHash: servedHash ?? (await computeTransactionHash(unsigned))!,
    name: 'tx',
    description: '',
    type: 'ACCOUNT_CREATE',
    status: TransactionStatus.READY_FOR_REVIEW,
    transactionBytes: uint8ToHex(unsigned),
    unsignedTransactionBytes: uint8ToHex(unsigned),
    creatorKeyId: 77,
    isManual: false,
    signers: [],
    observers: [],
    reviewerLists: [{ id: 1, name: 'Treasury', description: null, threshold: 1, members }],
  } as unknown as ITransactionFull;
};

const mountPage = async (transaction: ITransactionFull) => {
  lookupMock.mockResolvedValue(transaction);
  const wrapper = mount(TransactionDetails, {
    global: {
      provide: { [ToastManager.injectKey]: new ToastManager() },
      stubs: {
        TransactionDetailsHeader: true,
        TransactionDetailsStatusStepper: true,
        SignatureStatus: true,
        UsersGroup: true,
        ExpiringBadge: true,
        AppLoader: true,
        DateTimeString: true,
        TransactionId: true,
      },
    },
  });
  await flushPromises();
  return wrapper;
};

const header = (wrapper: Awaited<ReturnType<typeof mountPage>>) =>
  wrapper.findComponent({ name: 'TransactionDetailsHeader' });

describe('details page review integrity (real hashing and signatures)', () => {
  beforeEach(() => {
    lookupMock.mockReset();
  });

  test('a transaction whose served hash matches its bytes is reviewable and shows no alert', async () => {
    const wrapper = await mountPage(await makeTransaction([]));
    expect(wrapper.find('[data-testid="alert-review-hash-mismatch"]').exists()).toBe(false);
    expect(header(wrapper).props('reviewBlocked')).toBe(false);
  });

  test('blocks review and says so when the served hash is not the hash of the bytes', async () => {
    const wrapper = await mountPage(
      await makeTransaction([], { servedHash: (await computeTransactionHash(frozenBytes(9)))! }),
    );
    expect(wrapper.find('[data-testid="alert-review-hash-mismatch"]').exists()).toBe(true);
    expect(header(wrapper).props('reviewBlocked')).toBe(true);
  });

  test('blocks review, without calling it inconsistent, when there are no unsigned bytes to compare', async () => {
    const transaction = await makeTransaction([]);
    (transaction as { unsignedTransactionBytes?: string }).unsignedTransactionBytes = undefined;
    const wrapper = await mountPage(transaction);
    expect(wrapper.find('[data-testid="alert-review-hash-mismatch"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="alert-review-hash-unchecked"]').exists()).toBe(true);
    expect(header(wrapper).props('reviewBlocked')).toBe(true);
  });

  test('shows a genuine rejection in the banner with the reviewer and their reason', async () => {
    const transaction = await makeTransaction([]);
    const hash = transaction.transactionHash;
    transaction.reviewerLists![0].members = [signedMember(hash, false, 'amount is wrong')] as never;

    const wrapper = await mountPage(transaction);

    const alert = wrapper.find('[data-testid="alert-review-rejection"]');
    expect(alert.exists()).toBe(true);
    expect(alert.text()).toContain('This transaction was rejected');
    expect(alert.find('li').text()).toBe('User 2: amount is wrong');
  });

  test('does not raise the rejection banner when the hash could not be checked against the bytes', async () => {
    const transaction = await makeTransaction([]);
    const hash = transaction.transactionHash;
    transaction.reviewerLists![0].members = [signedMember(hash, false, 'amount is wrong')] as never;
    (transaction as { unsignedTransactionBytes?: string }).unsignedTransactionBytes = undefined;

    const wrapper = await mountPage(transaction);

    expect(wrapper.find('[data-testid="alert-review-rejection"]').exists()).toBe(false);
  });

  test('lists a reviewer once, not once per list, when one rejection covers several lists', async () => {
    const transaction = await makeTransaction([]);
    const hash = transaction.transactionHash;
    const [first] = transaction.reviewerLists!;
    first.members = [signedMember(hash, false, 'amount is wrong')] as never;
    transaction.reviewerLists = [
      first,
      {
        ...first,
        id: first.id + 1,
        members: [signedMember(hash, false, 'amount is wrong')] as never,
      },
    ];

    const wrapper = await mountPage(transaction);

    expect(wrapper.findAll('[data-testid="li-review-rejection"]')).toHaveLength(1);
  });

  test('keeps a second rejection from the same reviewer when its note differs', async () => {
    const transaction = await makeTransaction([]);
    const hash = transaction.transactionHash;
    const [first] = transaction.reviewerLists!;
    first.members = [signedMember(hash, false, 'amount is wrong')] as never;
    transaction.reviewerLists = [
      first,
      {
        ...first,
        id: first.id + 1,
        members: [signedMember(hash, false, 'wrong account too')] as never,
      },
    ];

    const wrapper = await mountPage(transaction);

    expect(wrapper.findAll('[data-testid="li-review-rejection"]')).toHaveLength(2);
  });

  test('does not let a forged rejection raise the banner (note changed after it was signed)', async () => {
    const transaction = await makeTransaction([]);
    const hash = transaction.transactionHash;
    transaction.reviewerLists![0].members = [
      signedMember(hash, false, 'amount is wrong', { note: 'something else entirely' }),
    ] as never;

    const wrapper = await mountPage(transaction);

    expect(wrapper.find('[data-testid="alert-review-rejection"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('Invalid record');
  });

  test('does not let a rejection signed for another transaction raise the banner here', async () => {
    const transaction = await makeTransaction([]);
    const otherHash = (await computeTransactionHash(frozenBytes(7)))!;
    transaction.reviewerLists![0].members = [signedMember(otherHash, false, 'nope')] as never;

    const wrapper = await mountPage(transaction);

    expect(wrapper.find('[data-testid="alert-review-rejection"]').exists()).toBe(false);
  });

  test('counts a genuine accept toward the list and shows no banner', async () => {
    const transaction = await makeTransaction([]);
    transaction.reviewerLists![0].members = [
      signedMember(transaction.transactionHash, true, null),
    ] as never;

    const wrapper = await mountPage(transaction);

    expect(wrapper.text()).toContain('Treasury (1 of 1)');
    expect(wrapper.find('[data-testid="alert-review-rejection"]').exists()).toBe(false);
  });

  test('names every reviewer who rejected, one line each', async () => {
    const transaction = await makeTransaction([]);
    const hash = transaction.transactionHash;
    const second = PrivateKey.generateED25519();
    const message = buildReviewAttestationMessage(101, false, null, hash);
    transaction.reviewerLists![0].members = [
      signedMember(hash, false, 'first reason'),
      {
        userId: 3,
        userKey: { id: 30, publicKey: second.publicKey.toStringRaw() },
        accepted: false,
        note: null,
        signature: uint8ToHex(second.sign(message)),
        actionedAt: null,
      },
    ] as never;

    const wrapper = await mountPage(transaction);

    const lines = wrapper.findAll('[data-testid="li-review-rejection"]').map(li => li.text());
    expect(lines).toEqual(['User 2: first reason', 'User 3']);
  });
});
