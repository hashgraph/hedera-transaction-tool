// @vitest-environment happy-dom
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { mount } from '@vue/test-utils';

import type { IReviewerPreviewGroup, IReviewerPreviewMember } from '@shared/interfaces';

import BaseReviewerPreview from '@renderer/components/Transaction/Create/BaseTransaction/BaseReviewerPreview.vue';

const state = vi.hoisted(
  (): { userId: number; emails: Record<number, string> } => ({ userId: 1, emails: {} }),
);

vi.mock('@renderer/stores/storeUser', () => ({
  default: () => ({
    selectedOrganization: {
      isLoading: false,
      isServerActive: true,
      loginRequired: false,
      userId: state.userId,
    },
  }),
}));
vi.mock('@renderer/stores/storeContacts', () => ({
  default: () => ({
    getContact: (userId: number) =>
      state.emails[userId] ? { user: { email: state.emails[userId] } } : undefined,
  }),
}));

// The picker and select are tested on their own; here they just report what the creator chose.
vi.mock('@renderer/components/ReviewerGroups/SelectGroupMembersModal.vue', () => ({
  default: {
    name: 'SelectGroupMembersModal',
    props: ['show', 'alreadyAdded'],
    emits: ['confirm', 'update:show'],
    template: '<div data-testid="picker" />',
  },
}));
vi.mock('@renderer/components/ui/AppSelect.vue', () => ({
  default: {
    name: 'AppSelect',
    props: ['value', 'toggleText', 'items'],
    emits: ['update:value'],
    template: '<div data-testid="select-adhoc-threshold">{{ toggleText }}</div>',
  },
}));

const group = (id: number, members: number[], threshold = 1): IReviewerPreviewGroup => ({
  id,
  name: `Group ${id}`,
  description: null,
  threshold,
  members: members.map(userId => ({ userId, userKeyId: userId * 10 })),
});
const member = (userId: number): IReviewerPreviewMember => ({ userId, userKeyId: userId * 10 });

type Props = {
  groups?: IReviewerPreviewGroup[];
  pending?: boolean;
  failed?: boolean;
  adHocMembers?: IReviewerPreviewMember[];
  adHocThreshold?: number | null;
  previewUnavailable?: boolean;
};

function mountPreview(props: Props = {}) {
  return mount(BaseReviewerPreview, {
    props: {
      groups: [],
      pending: false,
      failed: false,
      adHocMembers: [],
      adHocThreshold: null,
      ...props,
      'onUpdate:adHocMembers': (v: IReviewerPreviewMember[]) =>
        wrapperRef.wrapper?.setProps({ adHocMembers: v }),
      'onUpdate:adHocThreshold': (v: number | null) =>
        wrapperRef.wrapper?.setProps({ adHocThreshold: v }),
    },
  });
}
// Lets the v-model handlers above write back into the mounted wrapper.
const wrapperRef: { wrapper: ReturnType<typeof mountPreview> | null } = { wrapper: null };
const mountLinked = (props: Props = {}) => {
  const wrapper = mountPreview(props);
  wrapperRef.wrapper = wrapper;
  return wrapper;
};

describe('BaseReviewerPreview.vue', () => {
  beforeEach(() => {
    state.userId = 1;
    state.emails = { 1: 'me@org.test', 2: 'ann@org.test', 3: 'bob@org.test' };
  });

  describe('preview unavailable (many transactions from one form)', () => {
    test('explains that matched reviewers are assigned on submit and ad-hoc ones apply to every account', () => {
      const wrapper = mountLinked({ previewUnavailable: true });

      const text = wrapper.get('[data-testid="text-preview-unavailable"]').text();
      expect(text).toContain("can't be previewed");
      expect(text).toContain('applied to every account');
    });

    test('hides the matched groups and the empty-state and failed lines', () => {
      const wrapper = mountLinked({
        previewUnavailable: true,
        groups: [group(7, [2], 1)],
        failed: true,
      });

      expect(wrapper.find('[data-testid="list-matched-groups"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="text-reviewers-failed"]').exists()).toBe(false);
    });

    test('still lets the creator add and remove ad-hoc reviewers', async () => {
      const wrapper = mountLinked({ previewUnavailable: true, adHocMembers: [member(2)] });

      expect(wrapper.find('[data-testid="li-adhoc-reviewer-2"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="button-add-reviewer"]').exists()).toBe(true);
      await wrapper.get('[data-testid="button-remove-adhoc-reviewer-2"]').trigger('click');
      expect(wrapper.find('[data-testid="li-adhoc-reviewer-2"]').exists()).toBe(false);
    });

    test('does not show the unavailable message for an ordinary preview', () => {
      const wrapper = mountLinked();

      expect(wrapper.find('[data-testid="text-preview-unavailable"]').exists()).toBe(false);
    });
  });

  describe('matched groups', () => {
    test('shows each matched group with its threshold and members', () => {
      const wrapper = mountLinked({ groups: [group(7, [2, 3], 2)] });

      const card = wrapper.get('[data-testid="card-matched-group-7"]');
      expect(card.text()).toContain('Group 7');
      expect(card.text()).toContain('2 of 2');
      expect(card.text()).toContain('ann@org.test');
      expect(card.text()).toContain('bob@org.test');
    });

    test('marks the creator as "you" when they are a member', () => {
      const wrapper = mountLinked({ groups: [group(7, [1, 2])] });

      const card = wrapper.get('[data-testid="card-matched-group-7"]');
      expect(card.text()).toContain('me@org.test');
      expect(card.text()).toContain('(you)');
      expect(card.text().match(/\(you\)/g)).toHaveLength(1);
    });

    test('does not mark anyone as "you" when the creator is not known', () => {
      state.userId = -1; // no logged in organization user matches any member
      const wrapper = mountLinked({ groups: [group(7, [2, 3])] });

      expect(wrapper.get('[data-testid="card-matched-group-7"]').text()).not.toContain('(you)');
    });

    test('is read-only: the creator cannot remove a matched group', () => {
      const wrapper = mountLinked({ groups: [group(7, [2])] });

      const card = wrapper.get('[data-testid="card-matched-group-7"]');
      expect(card.find('button').exists()).toBe(false);
    });

    test('falls back to the user id when a contact is unknown', () => {
      const wrapper = mountLinked({ groups: [group(7, [99])] });

      expect(wrapper.get('[data-testid="card-matched-group-7"]').text()).toContain('User: 99');
    });
  });

  describe('empty and status states', () => {
    test('says no reviewers are required when nothing matches and nothing was added', () => {
      const wrapper = mountLinked();

      expect(wrapper.find('[data-testid="text-no-reviewers"]').exists()).toBe(true);
    });

    test('does not claim "no reviewers" while the answer is still loading', () => {
      const wrapper = mountLinked({ pending: true });

      expect(wrapper.find('[data-testid="text-no-reviewers"]').exists()).toBe(false);
    });

    test('does not claim "no reviewers" when the preview failed (we do not know)', () => {
      const wrapper = mountLinked({ failed: true });

      expect(wrapper.find('[data-testid="text-no-reviewers"]').exists()).toBe(false);
      expect(wrapper.get('[data-testid="text-reviewers-failed"]').text()).toContain('still create');
    });

    test('does not claim "no reviewers" when ad-hoc reviewers were added', () => {
      const wrapper = mountLinked({ adHocMembers: [member(2)] });

      expect(wrapper.find('[data-testid="text-no-reviewers"]').exists()).toBe(false);
    });
  });

  describe('ad-hoc reviewers', () => {
    test('opens the picker, and hides people who are already added from it', async () => {
      const wrapper = mountLinked({ adHocMembers: [member(2)] });

      await wrapper.get('[data-testid="button-add-reviewer"]').trigger('click');

      const picker = wrapper.getComponent({ name: 'SelectGroupMembersModal' });
      expect(picker.props('show')).toBe(true);
      expect(picker.props('alreadyAdded')).toEqual([2]);
    });

    test('closes the picker when it asks to close', async () => {
      const wrapper = mountLinked();
      await wrapper.get('[data-testid="button-add-reviewer"]').trigger('click');
      const picker = wrapper.getComponent({ name: 'SelectGroupMembersModal' });
      expect(picker.props('show')).toBe(true);

      picker.vm.$emit('update:show', false);
      await wrapper.vm.$nextTick();

      expect(picker.props('show')).toBe(false);
    });

    test('adds the chosen contacts with the key chosen for each', async () => {
      const wrapper = mountLinked();

      wrapper
        .getComponent({ name: 'SelectGroupMembersModal' })
        .vm.$emit('confirm', [member(2), member(3)]);
      await wrapper.vm.$nextTick();

      expect(wrapper.emitted('update:adHocMembers')?.at(-1)).toEqual([[member(2), member(3)]]);
    });

    test('never adds the same person twice', async () => {
      const wrapper = mountLinked({ adHocMembers: [member(2)] });

      wrapper
        .getComponent({ name: 'SelectGroupMembersModal' })
        .vm.$emit('confirm', [member(2), member(3)]);
      await wrapper.vm.$nextTick();

      expect(wrapper.emitted('update:adHocMembers')?.at(-1)).toEqual([[member(2), member(3)]]);
    });

    test('lists them and lets the creator remove one', async () => {
      const wrapper = mountLinked({ adHocMembers: [member(2), member(3)] });
      expect(wrapper.get('[data-testid="li-adhoc-reviewer-2"]').text()).toContain('ann@org.test');

      await wrapper.get('[data-testid="button-remove-adhoc-reviewer-2"]').trigger('click');

      expect(wrapper.emitted('update:adHocMembers')?.at(-1)).toEqual([[member(3)]]);
    });

    test('defaults the threshold to everyone and follows the member count', async () => {
      const wrapper = mountLinked({ adHocMembers: [member(2), member(3)], adHocThreshold: null });

      expect(wrapper.get('[data-testid="select-adhoc-threshold"]').text()).toBe('2');

      await wrapper.setProps({ adHocMembers: [member(2), member(3), member(4)] });
      expect(wrapper.get('[data-testid="select-adhoc-threshold"]').text()).toBe('3');
    });

    test('keeps an explicit threshold the creator chose', async () => {
      const wrapper = mountLinked({
        adHocMembers: [member(2), member(3), member(4)],
        adHocThreshold: 2,
      });

      expect(wrapper.get('[data-testid="select-adhoc-threshold"]').text()).toBe('2');
    });

    test('offers a threshold from 1 up to the member count', () => {
      const wrapper = mountLinked({ adHocMembers: [member(2), member(3)] });

      const items = wrapper.getComponent({ name: 'AppSelect' }).props('items') as { value: number }[];
      expect(items.map(i => i.value)).toEqual([1, 2]);
    });

    test('records the threshold the creator picks', async () => {
      const wrapper = mountLinked({ adHocMembers: [member(2), member(3)] });

      wrapper.getComponent({ name: 'AppSelect' }).vm.$emit('update:value', 1);
      await wrapper.vm.$nextTick();

      expect(wrapper.emitted('update:adHocThreshold')?.at(-1)).toEqual([1]);
    });

    test('clamps an explicit threshold that no longer fits after removing someone', async () => {
      const wrapper = mountLinked({
        adHocMembers: [member(2), member(3)],
        adHocThreshold: 2,
      });

      await wrapper.get('[data-testid="button-remove-adhoc-reviewer-2"]').trigger('click');

      expect(wrapper.emitted('update:adHocThreshold')?.at(-1)).toEqual([1]);
    });

    test('goes back to "everyone" when the last explicit-threshold member is removed', async () => {
      const wrapper = mountLinked({ adHocMembers: [member(2)], adHocThreshold: 1 });

      await wrapper.get('[data-testid="button-remove-adhoc-reviewer-2"]').trigger('click');

      expect(wrapper.emitted('update:adHocMembers')?.at(-1)).toEqual([[]]);
      expect(wrapper.emitted('update:adHocThreshold')?.at(-1)).toEqual([null]);
    });

    test('leaves a threshold that still fits alone when removing someone', async () => {
      const wrapper = mountLinked({
        adHocMembers: [member(2), member(3), member(4)],
        adHocThreshold: 1,
      });

      await wrapper.get('[data-testid="button-remove-adhoc-reviewer-2"]').trigger('click');

      expect(wrapper.emitted('update:adHocThreshold')).toBeUndefined();
    });

    test('shows no threshold control until there is someone to require', () => {
      const wrapper = mountLinked({ adHocMembers: [] });

      expect(wrapper.find('[data-testid="select-adhoc-threshold"]').exists()).toBe(false);
    });
  });
});
