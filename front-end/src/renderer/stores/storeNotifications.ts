import type {
  INotificationReceiver,
  IUpdateNotificationPreferencesDto,
  IUpdateNotificationReceiver,
} from '@shared/interfaces';

import { computed, ref, watch } from 'vue';
import { defineStore } from 'pinia';

import { NotificationType } from '@shared/interfaces';
import { NOTIFICATIONS_INDICATORS_DELETE, NOTIFICATIONS_NEW } from '@shared/constants';

import {
  getUserNotificationPreferences,
  updateUserNotificationPreferences,
  getAllInAppNotifications,
  updateNotifications,
} from '@renderer/services/organization';

import { isLoggedInOrganization, isUserLoggedIn } from '@renderer/utils';

import useUserStore from './storeUser';
import useWebsocketConnection from './storeWebsocketConnection';
import useOrganizationConnection from './storeOrganizationConnection';
import useNetworkStore from './storeNetwork';
import type { ConnectedOrganization } from '@renderer/types';

const useNotificationsStore = defineStore('notifications', () => {
  /* Stores */
  const network = useNetworkStore();
  const user = useUserStore();
  const ws = useWebsocketConnection();
  const orgConnection = useOrganizationConnection();

  /* State */
  const notificationsPreferences = ref({
    [NotificationType.TRANSACTION_READY_FOR_EXECUTION]: true,
    [NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES]: true,
    [NotificationType.TRANSACTION_CANCELLED]: true,
    [NotificationType.TRANSACTION_EXPIRED]: true,
    [NotificationType.TRANSACTION_EXECUTED]: true,
    // Off by default, matching the back-end default for this type
    [NotificationType.TRANSACTION_REVIEWER_REJECTION]: false,
  });
  const notifications = ref<{ [serverUrl: string]: INotificationReceiver[] }>({});

  /* Computed */
  const networkNotifications = computed(() => {
    const counts = { mainnet: 0, testnet: 0, previewnet: 0, 'local-node': 0, custom: 0 };

    if (notifications.value) {
      const allNotifications = { ...notifications.value };
      for (const serverUrl of Object.keys(allNotifications)) {
        allNotifications[serverUrl] = allNotifications[serverUrl].filter(n =>
          n.notification.type.toLocaleLowerCase().includes('indicator'),
        );
      }
      for (const serverUrl of Object.keys(allNotifications)) {
        for (const n of allNotifications[serverUrl]) {
          const network = n.notification.additionalData?.network;

          if (!network) {
            continue;
          }

          if (network in counts) {
            counts[network as keyof typeof counts]++;
          } else {
            counts['custom']++;
          }
        }
      }
    }
    return counts;
  });

  const loggedInOrganization = computed((): ConnectedOrganization | null => {
    if (isUserLoggedIn(user.personal) && isLoggedInOrganization(user.selectedOrganization)) {
      return user.selectedOrganization;
    }
    return null;
  });

  const connectedOrganizations = computed(() => {
    if (!isUserLoggedIn(user.personal)) return [];
    return user.organizations.filter(
      org => orgConnection.getConnectionStatus(org.serverUrl) !== 'disconnected',
    );
  });

  const organizationServerUrls = computed(() => {
    return connectedOrganizations.value.map(o => o.serverUrl);
  });

  const currentNotificationsKey = computed(() => {
    if (!isLoggedInOrganization(user.selectedOrganization)) return '';
    return user.selectedOrganization.serverUrl;
  });

  const currentOrganizationNotifications = computed<INotificationReceiver[]>(() => {
    const key = currentNotificationsKey.value;
    if (!key) return [];

    const allForOrg = notifications.value[key] || [];

    // keep the same network filter behavior as in markAsRead
    return allForOrg.filter(n =>
      !n.notification.additionalData?.network ||
      n.notification.additionalData.network === network.network,
    );
  });

  let notificationsQueue = Promise.resolve();
  let notificationListenerDisposers: (() => void)[] = [];

  /** Preferences **/
  async function fetchPreferences() {
    if (loggedInOrganization.value !== null) {
      const userPreferences = await getUserNotificationPreferences(
        loggedInOrganization.value.serverUrl,
      );

      const newPreferences = { ...notificationsPreferences.value };

      for (const preference of userPreferences.filter(p => p.type in newPreferences)) {
        newPreferences[preference.type as keyof typeof newPreferences] = preference.email;
      }

      notificationsPreferences.value = newPreferences;
    }
  }

  async function updatePreferences(data: IUpdateNotificationPreferencesDto) {
    if (loggedInOrganization.value === null) {
      throw new Error('No organization selected');
    }

    const newPreferences = await updateUserNotificationPreferences(
      loggedInOrganization.value.serverUrl,
      data,
    );

    notificationsPreferences.value = {
      ...notificationsPreferences.value,
      [newPreferences.type]: newPreferences.email,
    };
  }

  /** Notifications **/
  async function fetchNotifications() {
    notificationsQueue = notificationsQueue.then(async () => {
      const severUrls = organizationServerUrls.value;
      const results = await Promise.allSettled(
        connectedOrganizations.value.map(o => getAllInAppNotifications(o.serverUrl, true)),
      );

      for (let i = 0; i < results.length; i++) {
        const result = results[i];
        result.status === 'fulfilled' && (notifications.value[severUrls[i]] = result.value);
      }
      notifications.value = { ...notifications.value };
    });

    await notificationsQueue;
  }

  function listenForUpdates() {
    notificationListenerDisposers.forEach(d => d());
    notificationListenerDisposers = [];

    const serverUrls = organizationServerUrls.value;
    for (const serverUrl of serverUrls) {
      notificationListenerDisposers.push(
        ws.on(serverUrl, NOTIFICATIONS_NEW, e => {
          const newNotifications: INotificationReceiver[] = e;

          notifications.value[serverUrl] = [...notifications.value[serverUrl], ...newNotifications];
          notifications.value = { ...notifications.value };
        }),
      );

      notificationListenerDisposers.push(
        ws.on(serverUrl, NOTIFICATIONS_INDICATORS_DELETE, e => {
          const deleteNotifications: {notificationReceiverIds: number}[] = e;
          const notificationReceiverIds = deleteNotifications.flatMap(item => item.notificationReceiverIds || []);

          dismissNotifications(serverUrl, notificationReceiverIds);
        }),
      );
    }
  }

  function dismissNotifications(serverUrl: string, notificationReceiverIds: number[]) {
    notifications.value[serverUrl] = notifications.value[serverUrl].filter(
      nr => !notificationReceiverIds.includes(nr.id),
    );
    notifications.value = { ...notifications.value };
  }

  async function markAsRead(type: NotificationType) {
    if (!isLoggedInOrganization(user.selectedOrganization)) {
      throw new Error('No organization selected');
    }

    const notificationsKey = currentNotificationsKey.value;
    if (!notificationsKey) return;

    const networkFilteredNotifications =
      notifications.value[notificationsKey].filter(
        n =>
          !n.notification.additionalData?.network ||
          n.notification.additionalData.network === network.network,
      ) || [];

    if (networkFilteredNotifications.length > 0) {
      const notificationIds = networkFilteredNotifications
        .filter(nr => nr.notification.type === type)
        .map(nr => nr.id);

      await _updateNotifications(notificationsKey, notificationIds);
    }
  }

  async function markAsReadIds(notificationIds: number[]) {
    if (!isLoggedInOrganization(user.selectedOrganization)) {
      throw new Error('No organization selected');
    }

    const notificationsKey = currentNotificationsKey.value;
    if (!notificationsKey) return;

    await _updateNotifications(notificationsKey, notificationIds);
  }

  async function _updateNotifications(notificationsKey: string, notificationIds: number[]) {
    // Add the update to the queue
    notificationsQueue = notificationsQueue.then(async () => {
      const notificationsForKey = notifications.value[notificationsKey] || [];
      const notificationsToUpdate: IUpdateNotificationReceiver[] = notificationIds
        .filter(id => notificationsForKey.some(nr => nr.id === id))
        .map(id => ({ id, isRead: true }));

      if (notificationsToUpdate.length === 0) return;

      await updateNotifications(notificationsKey, notificationsToUpdate);

      dismissNotifications(notificationsKey, notificationIds);
    });

    // Wait for the current update to complete
    await notificationsQueue;
  }

  ws.$onAction(ctx => {
    if (ctx.name === 'setup') {
      ctx.after(() => listenForUpdates());
    }
  });

  /* Watchers */
  watch(loggedInOrganization, async () => await fetchPreferences(), { immediate: true });
  watch(organizationServerUrls, async () => await fetchNotifications(), { immediate: true });
  // Refetch (and drop stale rows) whenever the active org user identity changes.
  // Without this, switching users inside a single org keeps the previous user's
  // notification_receiver IDs in the store; markAsRead then PATCHes those IDs
  // and the API rejects with 400/NNF (notification not found for current user).
  watch(
    () => {
      const org = loggedInOrganization.value;
      if (!org || !isLoggedInOrganization(org)) return null;
      return `${org.serverUrl}|${org.userId}`;
    },
    async (current, previous) => {
      if (current === previous) return;
      if (!current && previous) {
        const [previousServerUrl] = previous.split('|');
        notifications.value[previousServerUrl] = [];
        notifications.value = { ...notifications.value };
        return;
      }
      await fetchNotifications();
    },
  );

  return {
    notificationsPreferences,
    notifications,
    currentOrganizationNotifications,
    updatePreferences,
    dismissNotifications,
    markAsRead,
    markAsReadIds,
    networkNotifications,
  };
});

export default useNotificationsStore;
