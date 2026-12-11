import type { KeyPair, Mnemonic, Organization, PublicKeyMapping } from '@prisma/client';

import type {
  PersonalUser,
  PublicKeyAccounts,
  RecoveryPhrase,
  ConnectedOrganization,
  OrganizationTokens,
} from '@renderer/types';

import { computed, ref, watch, nextTick, watchEffect, type Ref } from 'vue';
import { defineStore } from 'pinia';

import { Prisma } from '@prisma/client';

import { ACCOUNT_SETUP_STARTED, SELECTED_NETWORK } from '@shared/constants';

import { add, getStoredClaim, remove } from '@renderer/services/claimService';

import useAfterOrganizationSelection from '@renderer/composables/user/useAfterOrganizationSelection';
import useVersionCheck from '@renderer/composables/useVersionCheck';

import { safeAwait } from '@renderer/utils';
import * as pks from '@renderer/services/publicKeyMappingService';
import * as ush from '@renderer/utils/userStoreHelpers';
import { getVersionStatusForOrg, resetVersionStatusForOrg } from './versionState';

import useNetworkStore from './storeNetwork';
import useOrganizationConnection from './storeOrganizationConnection';
import { AppCache } from '@renderer/caches/AppCache';
import { reconnectOrganization } from '@renderer/services/organization';
import { createLogger } from '@renderer/utils/logger';

const logger = createLogger('renderer.store.user');

const useUserStore = defineStore('user', () => {
  /* Stores */
  const network = useNetworkStore();
  const orgConnection = useOrganizationConnection();

  /* Composables */
  const afterOrganizationSelection = useAfterOrganizationSelection();
  const { reset: resetVersionCheck } = useVersionCheck();

  /* Injected */
  const accountByKeyCache = AppCache.inject().mirrorAccountByPublicKey;

  /* State */
  /** Keys */
  const publicKeyToAccounts = ref<PublicKeyAccounts[]>([]);
  const recoveryPhrase: Ref<RecoveryPhrase|null> = ref(null);
  const keyPairs = ref<KeyPair[]>([]);
  const mnemonics = ref<Mnemonic[]>([]);
  const publicKeyMappings = ref<PublicKeyMapping[]>([]);

  /** Personal */
  const personal = ref<PersonalUser | null>(null);
  const passwordStoreDuration = ref<number>(10 * 60 * 1_000);

  /** Organization */
  const selectedOrganization = ref<ConnectedOrganization | null>(null);
  const organizations = ref<ConnectedOrganization[]>([]);
  const organizationTokens = ref<OrganizationTokens>({});

  /** AccountSetup */
  const accountSetupStarted = ref<boolean | null>(null);

  /* Computed */
  /** Keys */
  const secretHashes = computed<string[]>(() => ush.getSecretHashesFromKeys(keyPairs.value));
  const publicKeys = computed(() => keyPairs.value.map(kp => kp.public_key));
  const publicKeysToAccountsFlattened = computed(() =>
    ush.flattenAccountIds(publicKeyToAccounts.value),
  );

  /* Actions */
  /** Personal */
  const login = async (id: string, email: string, useKeychain: boolean) => {
    personal.value = {
      isLoggedIn: true,
      id,
      email,
      password: null,
      useKeychain: useKeychain,
    };
    const { data } = await safeAwait(getStoredClaim(id, SELECTED_NETWORK));
    await safeAwait(network.setup(data));
    await selectOrganization(null);
  };

  const logout = () => {
    personal.value = {
      isLoggedIn: false,
    };
    selectedOrganization.value = null;
    organizations.value = [];
    publicKeyToAccounts.value = [];
    keyPairs.value = [];
    recoveryPhrase.value = null;
    resetVersionCheck();
  };

  const getPassword = () => {
    if (!ush.isUserLoggedIn(personal.value)) throw new Error('User is not logged in');
    if (!ush.isLoggedInWithValidPassword(personal.value)) {
      personal.value.password = null;
      return null;
    }

    personal.value.passwordExpiresAt = new Date(Date.now() + passwordStoreDuration.value);
    return personal.value.password;
  };

  const setPassword = (password: string) => {
    if (!ush.isUserLoggedIn(personal.value)) throw new Error('User is not logged in');

    personal.value.password = password;

    if (!ush.isLoggedInWithPassword(personal.value)) throw new Error('Failed to set user password');

    personal.value.passwordExpiresAt = new Date(Date.now() + passwordStoreDuration.value);
  };

  const setPasswordStoreDuration = (durationMs: number) => {
    if (!ush.isUserLoggedIn(personal.value)) throw new Error('User is not logged in');

    const oldDuration = passwordStoreDuration.value;
    passwordStoreDuration.value = durationMs;

    if (ush.isLoggedInWithPassword(personal.value)) {
      const prevSetAt = personal.value.passwordExpiresAt.getTime() - oldDuration;
      personal.value.passwordExpiresAt = new Date(prevSetAt + durationMs);
    }
  };

  /** Keys */
  const setRecoveryPhrase = async (words: string[] | null) => {
    if (words === null) {
      recoveryPhrase.value = null;
    } else {
      recoveryPhrase.value = await ush.createRecoveryPhrase(words);
    }
  };

  const refetchAccounts = async () => {
    publicKeyToAccounts.value = [];
    publicKeyToAccounts.value = await ush.getPublicKeyToAccounts(
      publicKeyToAccounts.value,
      keyPairs.value,
      network.mirrorNodeBaseURL,
      accountByKeyCache,
    );
  };

  const refetchKeys = async () => {
    keyPairs.value = await ush.getLocalKeyPairs(personal.value, selectedOrganization.value);
  };

  const refetchPublicKeys = async () => {
    publicKeyMappings.value = await ush.getAllPublicKeyMappings();
  };

  const refetchMnemonics = async () => {
    mnemonics.value = await ush.getMnemonics(personal.value);
  };

  const storeKey = async (
    keyPair: Prisma.KeyPairUncheckedCreateInput,
    mnemonic: string[] | string | null,
    password: string | null,
    encrypted: boolean,
  ) => {
    await ush.storeKeyPair(keyPair, mnemonic, password, encrypted);
    await refetchKeys();
    await refetchAccounts();
  };

  const storePublicKeyMapping = async (publicKey: string, nickname: string) => {
    await ush.addPublicKeyMapping(publicKey, nickname);
    await refetchPublicKeys();
  };

  const updatePublicKeyMappingNickname = async (
    id: string,
    publicKey: string,
    newNickname: string,
  ) => {
    await ush.updatePublicKeyNickname(id, publicKey, newNickname);
    await refetchPublicKeys();
  };

  const deletePublicKeyMapping = async (id: string) => {
    await pks.deletePublicKey(id);
    await refetchPublicKeys();
  };

  /* Organization */
  const selectOrganization = async (organization: Organization | null) => {
    await nextTick();

    if (organization) {
      const connectionStatus = orgConnection.getConnectionStatus(organization.serverUrl);
      const disconnectReason = orgConnection.getDisconnectReason(organization.serverUrl);
      logger.info('Selecting organization', {
        organizationId: organization.id,
        connectionStatus,
        disconnectReason,
      });

      // Prevent selecting organizations that are disconnected due to upgrade requirement
      if (connectionStatus === 'disconnected') {
        if (disconnectReason === 'upgradeRequired') {
          const versionStatus = getVersionStatusForOrg(organization.serverUrl);

          if (versionStatus === 'belowMinimum') {
            return;
          }
        }

        const result = await reconnectOrganization(organization.serverUrl);
        logger.info('Reconnect before selection finished', {
          organizationId: organization.id,
          result,
        });
      }
    } else {
      logger.info('Selecting personal mode (no organization)');
    }

    selectedOrganization.value = await ush.getConnectedOrganization(organization, personal.value);
    await afterOrganizationSelection();
  };

  const refetchUserState = async () =>
    (selectedOrganization.value = await ush.refetchUserState(selectedOrganization.value));

  const refetchOrganizationTokens = async () => {
    organizationTokens.value = await ush.getOrganizationJwtTokens(personal.value);
  };

  const refetchOrganizations = async () => {
    await ush.updateConnectedOrganizations(organizations, personal.value);
    await refetchOrganizationTokens();
  };

  const deleteOrganization = async (organizationId: string) => {
    const removed = organizations.value.find(org => org.id === organizationId);
    organizations.value = organizations.value.filter(org => org.id !== organizationId);
    if (removed) resetVersionStatusForOrg(removed.serverUrl);
    await ush.deleteOrganizationConnection(organizationId, personal.value);
  };


  const getJwtToken = (organizationId?: string): string | null => {
    return organizationTokens.value[organizationId || selectedOrganization.value?.id || ''] || null;
  };

  const clearJwtToken = (organizationId: string): void => {
    organizationTokens.value[organizationId] = null;
  };

  /* AccountSetup */
  const setAccountSetupStarted = (value: boolean) => {
    accountSetupStarted.value = value;
  };

  /* Watchers */
  watch(
    () => network.network,
    async () => {
      await refetchAccounts();
      await refetchPublicKeys();
    },
  );

  watchEffect(() => {
    const userId = personal.value && 'id' in personal.value ? personal.value.id : undefined;
    const setupStarted = accountSetupStarted.value;
    if (userId) {
      if (setupStarted) {
        void safeAwait(add(userId, ACCOUNT_SETUP_STARTED, 'true'));
      } else {
        void safeAwait(remove(userId, [ACCOUNT_SETUP_STARTED]));
      }
    }
  });

  /* Exports */
  const exports = {
    keyPairs,
    publicKeyToAccounts,
    publicKeysToAccountsFlattened,
    recoveryPhrase,
    personal,
    selectedOrganization,
    organizations,
    secretHashes,
    publicKeys,
    accountSetupStarted,
    mnemonics,
    deleteOrganization,
    getJwtToken,
    getPassword,
    clearJwtToken,
    login,
    logout,
    refetchAccounts,
    refetchKeys,
    refetchMnemonics,
    refetchOrganizations,
    refetchOrganizationTokens,
    refetchUserState,
    selectOrganization,
    setAccountSetupStarted,
    setPassword,
    setPasswordStoreDuration,
    setRecoveryPhrase,
    storeKey,
    storePublicKeyMapping,
    publicKeyMappings,
    refetchPublicKeys,
    updatePublicKeyMappingNickname,
    deletePublicKeyMapping,
  };

  return exports;
});

export default useUserStore;
