// @vitest-environment happy-dom
import { describe, expect, test, vi } from 'vitest';
import { mount } from '@vue/test-utils';

import type { IReviewerPreviewGroup } from '@shared/interfaces';

import ReviewersChangedModal from '@renderer/components/Transaction/Create/BaseTransaction/ReviewersChangedModal.vue';

vi.mock('@renderer/stores/storeContacts', () => ({
  default: () => ({
    getContact: (userId: number) =>
      userId === 2 ? { user: { email: 'ann@org.test' } } : undefined,
  }),
}));
// Render the slot inline so the content is queryable without a teleport.
vi.mock('@renderer/components/ui/AppModal.vue', () => ({
  default: {
    name: 'AppModal',
    props: ['show'],
    emits: ['update:show'],
    template: '<div v-if="show"><slot /></div>',
  },
}));

const group = (id: number, userIds: number[]): IReviewerPreviewGroup => ({
  id,
  name: `Group ${id}`,
  description: null,
  threshold: 1,
  members: userIds.map(userId => ({ userId, userKeyId: userId * 10 })),
});

const mountModal = (groups: IReviewerPreviewGroup[], show = true) =>
  mount(ReviewersChangedModal, { props: { show, groups } });

describe('ReviewersChangedModal.vue', () => {
  test('tells the creator nothing was submitted and shows the current reviewers', () => {
    const wrapper = mountModal([group(7, [2, 99])]);

    expect(wrapper.text()).toContain('Nothing was');
    const list = wrapper.get('[data-testid="list-changed-groups"]');
    expect(list.text()).toContain('Group 7');
    expect(list.text()).toContain('1 of 2 must accept');
    expect(list.text()).toContain('ann@org.test');
    expect(list.text()).toContain('User: 99');
  });

  test('says so when no group applies any more', () => {
    const wrapper = mountModal([]);

    expect(wrapper.get('[data-testid="list-changed-groups"]').text()).toContain(
      'No reviewer groups apply any more',
    );
  });

  test('confirming asks to create with the new reviewers', async () => {
    const wrapper = mountModal([group(7, [2])]);

    await wrapper.get('form').trigger('submit');

    expect(wrapper.emitted('confirm')).toHaveLength(1);
    expect(wrapper.emitted('cancel')).toBeUndefined();
  });

  test('cancelling does not confirm', async () => {
    const wrapper = mountModal([group(7, [2])]);

    await wrapper.get('[data-testid="button-reviewers-changed-cancel"]').trigger('click');

    expect(wrapper.emitted('cancel')).toHaveLength(1);
    expect(wrapper.emitted('confirm')).toBeUndefined();
  });

  test('reports when the modal asks to close itself', async () => {
    const wrapper = mountModal([group(7, [2])]);

    wrapper.getComponent({ name: 'AppModal' }).vm.$emit('update:show', false);
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted('update:show')).toEqual([[false]]);
  });

  test('renders nothing while hidden', () => {
    const wrapper = mountModal([group(7, [2])], false);

    expect(wrapper.find('[data-testid="modal-reviewers-changed"]').exists()).toBe(false);
  });
});
