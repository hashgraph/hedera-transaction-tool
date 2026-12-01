// @vitest-environment happy-dom
import { describe, test, expect, beforeEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent } from 'vue';

/**
 * Hoisted mock fns — referenced from inside vi.mock factories, which run
 * before module imports.
 */
const toastErrorMock = vi.hoisted(() => vi.fn());
const toastSuccessMock = vi.hoisted(() => vi.fn());
// Records ConfirmTransactionHandler.setShow(...) calls so tests can see the confirm modal close.
const confirmSetShowMock = vi.hoisted(() => vi.fn());

vi.mock('@renderer/utils/ToastManager', () => ({
  ToastManager: {
    inject: () => ({ error: toastErrorMock, success: toastSuccessMock }),
  },
}));

/**
 * Replace each child handler module with a barebones stub. This avoids
 * pulling the real handlers' deps (stores, services, SDK) into the test,
 * and exposes the methods that TransactionProcessor calls via refs
 * (setShow, handle, setNext) so its ref-bound calls don't blow up.
 */
function stubHandler(
  name: string,
  emits: string[],
  options: { props?: string[]; setShow?: (value: boolean) => void } = {},
) {
  return defineComponent({
    name,
    emits,
    props: options.props ?? [],
    methods: {
      handle() {},
      setNext() {},
      setShow(value: boolean) {
        options.setShow?.(value);
      },
    },
    template: '<div></div>',
  });
}

vi.mock(
  '@renderer/components/Transaction/TransactionProcessor/components/CheckKeySettingHandler.vue',
  () => ({ default: stubHandler('CheckKeySettingHandler', []) }),
);
vi.mock(
  '@renderer/components/Transaction/TransactionProcessor/components/ValidateRequestHandler.vue',
  () => ({ default: stubHandler('ValidateRequestHandler', []) }),
);
vi.mock(
  '@renderer/components/Transaction/TransactionProcessor/components/ConfirmTransactionHandler.vue',
  () => ({
    default: stubHandler('ConfirmTransactionHandler', [], {
      props: ['loading'],
      setShow: (value: boolean) => confirmSetShowMock(value),
    }),
  }),
);
vi.mock(
  '@renderer/components/Transaction/TransactionProcessor/components/MultipleAccountUpdateRequestHandler.vue',
  () => ({
    default: stubHandler('MultipleAccountUpdateRequestHandler', [
      'transaction:sign:begin',
      'transaction:sign:success',
      'transaction:sign:fail',
      'transaction:executed',
      'transaction:stored',
      'transaction:group:submit:success',
      'transaction:group:submit:fail',
      'loading:begin',
      'loading:end',
    ]),
  }),
);
vi.mock(
  '@renderer/components/Transaction/TransactionProcessor/components/BigFileOrganizationRequestHandler.vue',
  () => ({
    default: stubHandler('BigFileOrganizationRequestHandler', [
      'transaction:group:submit:success',
      'transaction:group:submit:fail',
      'loading:begin',
      'loading:end',
    ]),
  }),
);
vi.mock(
  '@renderer/components/Transaction/TransactionProcessor/components/BigFilePersonalRequestHandler.vue',
  () => ({
    default: stubHandler('BigFilePersonalRequestHandler', [
      'transaction:sign:begin',
      'transaction:sign:success',
      'transaction:sign:fail',
      'transaction:executed',
      'transaction:stored',
    ]),
  }),
);
vi.mock(
  '@renderer/components/Transaction/TransactionProcessor/components/OrganizationRequestHandler.vue',
  () => ({
    default: stubHandler(
      'OrganizationRequestHandler',
      [
        'transaction:submit:success',
        'transaction:submit:fail',
        'transaction:reviewers:changed',
        'loading:begin',
        'loading:end',
      ],
      { props: ['observers', 'approvers', 'reviewerDigest', 'adHocReviewers'] },
    ),
  }),
);
vi.mock(
  '@renderer/components/Transaction/TransactionProcessor/components/SignPersonalRequestHandler.vue',
  () => ({
    default: stubHandler('SignPersonalRequestHandler', [
      'transaction:sign:begin',
      'transaction:sign:success',
      'transaction:sign:fail',
    ]),
  }),
);
vi.mock(
  '@renderer/components/Transaction/TransactionProcessor/components/ExecutePersonalRequestHandler.vue',
  () => ({
    default: stubHandler('ExecutePersonalRequestHandler', [
      'transaction:executed',
      'transaction:stored',
    ]),
  }),
);

import TransactionProcessor from '@renderer/components/Transaction/TransactionProcessor/TransactionProcessor.vue';

function mountProcessor(extraProps: Record<string, unknown> = {}) {
  return mount(TransactionProcessor, {
    props: {
      hasDataChanged: false,
      saveDraft: async () => {},
      ...extraProps,
    },
  });
}

describe('TransactionProcessor.vue', () => {
  beforeEach(() => {
    toastErrorMock.mockReset();
    toastSuccessMock.mockReset();
    confirmSetShowMock.mockReset();
  });

  describe('handleSubmitFail (issue: silent failure when retries are exhausted)', () => {
    test('toasts the error message when OrganizationRequestHandler emits transaction:submit:fail with an Error', async () => {
      const wrapper = mountProcessor();
      const err = new Error('A transaction with this transactionId already exists.');

      const org = wrapper.findComponent({ name: 'OrganizationRequestHandler' });
      expect(org.exists()).toBe(true);
      org.vm.$emit('transaction:submit:fail', err);

      expect(toastErrorMock).toHaveBeenCalledTimes(1);
      expect(toastErrorMock).toHaveBeenCalledWith('A transaction with this transactionId already exists.');
    });

    test('falls back to a default message when the emitted value is not an Error', async () => {
      const wrapper = mountProcessor();

      const org = wrapper.findComponent({ name: 'OrganizationRequestHandler' });
      org.vm.$emit('transaction:submit:fail', 'just a string, not an Error');

      expect(toastErrorMock).toHaveBeenCalledWith('Failed to submit transaction');
    });

    test('also toasts when group-submission handlers emit transaction:group:submit:fail', async () => {
      const wrapper = mountProcessor();
      const err = new Error('group failed');

      // MultipleAccountUpdateRequestHandler shares handleSubmitFail.
      const mau = wrapper.findComponent({ name: 'MultipleAccountUpdateRequestHandler' });
      mau.vm.$emit('transaction:group:submit:fail', err);
      expect(toastErrorMock).toHaveBeenLastCalledWith('group failed');

      // BigFileOrganizationRequestHandler also shares it.
      const bigFile = wrapper.findComponent({ name: 'BigFileOrganizationRequestHandler' });
      bigFile.vm.$emit('transaction:group:submit:fail', new Error('big file failed'));
      expect(toastErrorMock).toHaveBeenLastCalledWith('big file failed');

      expect(toastErrorMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('reviewer data for create', () => {
    const org = (wrapper: ReturnType<typeof mountProcessor>) =>
      wrapper.findComponent({ name: 'OrganizationRequestHandler' });
    const adHoc = { members: [{ userId: 2, userKeyId: 20 }], threshold: 1 };
    const request = {} as never;

    test('passes the digest and ad-hoc reviewers to the organization handler, with the observers', async () => {
      const wrapper = mountProcessor();

      await (wrapper.vm as unknown as { process: (...a: unknown[]) => Promise<void> }).process(
        request,
        [5],
        [],
        { digest: 'digest-1', adHoc },
      );

      expect(org(wrapper).props()).toEqual(
        expect.objectContaining({ observers: [5], reviewerDigest: 'digest-1', adHocReviewers: adHoc }),
      );
    });

    test('passes nothing when no reviewer options are given', async () => {
      const wrapper = mountProcessor();

      await (wrapper.vm as unknown as { process: (...a: unknown[]) => Promise<void> }).process(request);

      expect(org(wrapper).props('reviewerDigest')).toBeNull();
      expect(org(wrapper).props('adHocReviewers')).toBeNull();
    });

    test('does not carry one submission\'s digest into the next', async () => {
      const wrapper = mountProcessor();
      const vm = wrapper.vm as unknown as { process: (...a: unknown[]) => Promise<void> };
      await vm.process(request, [], [], { digest: 'old', adHoc });

      await vm.process(request, [], []);

      expect(org(wrapper).props('reviewerDigest')).toBeNull();
      expect(org(wrapper).props('adHocReviewers')).toBeNull();
    });
  });

  describe('reviewers changed on create (409)', () => {
    const response = {
      statusCode: 409,
      code: 'REVIEWERS_CHANGED',
      mismatches: [{ index: 0, digest: 'fresh', groups: [] }],
    };

    test('closes the confirm modal and tells the form what changed, without toasting an error', () => {
      const onReviewersChanged = vi.fn();
      const wrapper = mountProcessor({ onReviewersChanged });

      wrapper
        .findComponent({ name: 'OrganizationRequestHandler' })
        .vm.$emit('transaction:reviewers:changed', response);

      expect(confirmSetShowMock).toHaveBeenLastCalledWith(false);
      expect(onReviewersChanged).toHaveBeenCalledWith(response);
      expect(toastErrorMock).not.toHaveBeenCalled();
    });

    test('stops the loading state so the form is usable again', async () => {
      const wrapper = mountProcessor({ onReviewersChanged: vi.fn() });
      const org = wrapper.findComponent({ name: 'OrganizationRequestHandler' });
      org.vm.$emit('loading:begin');
      await wrapper.vm.$nextTick();
      expect(wrapper.findComponent({ name: 'ConfirmTransactionHandler' }).props('loading')).toBe(true);

      org.vm.$emit('transaction:reviewers:changed', response);
      await wrapper.vm.$nextTick();

      expect(wrapper.findComponent({ name: 'ConfirmTransactionHandler' }).props('loading')).toBe(false);
    });

    test('is harmless when nothing is listening', () => {
      const wrapper = mountProcessor();

      expect(() =>
        wrapper
          .findComponent({ name: 'OrganizationRequestHandler' })
          .vm.$emit('transaction:reviewers:changed', response),
      ).not.toThrow();
    });
  });
});
