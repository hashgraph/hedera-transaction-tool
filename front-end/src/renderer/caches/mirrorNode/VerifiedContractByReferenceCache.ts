import { EntityCache } from '@renderer/caches/base/EntityCache.ts';
import { getContractInfo } from '@renderer/services/mirrorNodeDataService.ts';
import {
  getVerifiedContract,
  isSourcifySupported,
  type VerifiedContract,
} from '@renderer/services/sourcifyService.ts';

export interface ResolvedContract {
  contractId: string;
  evmAddress: string;
  verified: VerifiedContract | null;
}

/*
 * Key is `${network}|${contractIdOrEvmAddress}`: the network name picks the Sourcify chain, while
 * the mirror node URL (part of EntityCache's record key) picks where the id is resolved.
 * Resolves to `null` when the network has no Sourcify support or the mirror node doesn't know the
 * contract. A mirror node failure throws (and is not cached); a Sourcify failure yields
 * `verified: null`, which expires with the normal TTL so an outage doesn't stick.
 */
export class VerifiedContractByReferenceCache extends EntityCache<string, ResolvedContract | null> {
  protected override async load(
    key: string,
    mirrorNodeLink: string,
  ): Promise<ResolvedContract | null> {
    const separator = key.indexOf('|');
    const network = key.slice(0, separator);
    const reference = key.slice(separator + 1);

    if (!isSourcifySupported(network)) {
      return null;
    }

    const info = await getContractInfo(reference, mirrorNodeLink);
    if (!info) {
      return null;
    }

    return {
      contractId: info.contract_id,
      evmAddress: info.evm_address,
      verified: await getVerifiedContract(network, info.evm_address, undefined, false),
    };
  }
}
