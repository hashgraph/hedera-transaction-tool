import { describe, test, expect, vi, beforeEach } from 'vitest';

import { VerifiedContractByReferenceCache } from '@renderer/caches/mirrorNode/VerifiedContractByReferenceCache.ts';

const getContractInfoMock = vi.fn();
vi.mock('@renderer/services/mirrorNodeDataService.ts', () => ({
  getContractInfo: (...args: unknown[]) => getContractInfoMock(...args),
}));

const getVerifiedContractMock = vi.fn();
vi.mock('@renderer/services/sourcifyService.ts', () => ({
  getVerifiedContract: (...args: unknown[]) => getVerifiedContractMock(...args),
  isSourcifySupported: (network: string) => network !== 'local-node',
}));

const MIRROR = 'https://mirror.example';
const EVM = '0x' + '12'.repeat(20);
const VERIFIED = { name: 'Token', match: 'exact_match', abi: [], sources: [], isProxy: false };

describe('VerifiedContractByReferenceCache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('resolves the contract via the mirror node, then looks it up on Sourcify without sources', async () => {
    getContractInfoMock.mockResolvedValue({ contract_id: '0.0.1001', evm_address: EVM });
    getVerifiedContractMock.mockResolvedValue(VERIFIED);

    const result = await new VerifiedContractByReferenceCache().lookup('testnet|0.0.1001', MIRROR);

    expect(getContractInfoMock).toHaveBeenCalledWith('0.0.1001', MIRROR);
    expect(getVerifiedContractMock).toHaveBeenCalledWith('testnet', EVM, undefined, false);
    expect(result).toEqual({ contractId: '0.0.1001', evmAddress: EVM, verified: VERIFIED });
  });

  test('keeps the ids when the contract is not verified', async () => {
    getContractInfoMock.mockResolvedValue({ contract_id: '0.0.1001', evm_address: EVM });
    getVerifiedContractMock.mockResolvedValue(null);

    const result = await new VerifiedContractByReferenceCache().lookup('testnet|0.0.1001', MIRROR);

    expect(result).toEqual({ contractId: '0.0.1001', evmAddress: EVM, verified: null });
  });

  test('resolves null without any request for a network Sourcify does not support', async () => {
    const result = await new VerifiedContractByReferenceCache().lookup('local-node|0.0.1', MIRROR);

    expect(result).toBeNull();
    expect(getContractInfoMock).not.toHaveBeenCalled();
    expect(getVerifiedContractMock).not.toHaveBeenCalled();
  });

  test('resolves null when the mirror node does not know the contract', async () => {
    getContractInfoMock.mockResolvedValue(null);

    const result = await new VerifiedContractByReferenceCache().lookup('testnet|0.0.1001', MIRROR);

    expect(result).toBeNull();
    expect(getVerifiedContractMock).not.toHaveBeenCalled();
  });

  test('keeps the rest of the key intact when the reference itself contains a pipe', async () => {
    getContractInfoMock.mockResolvedValue(null);

    await new VerifiedContractByReferenceCache().lookup('testnet|0x|odd', MIRROR);

    expect(getContractInfoMock).toHaveBeenCalledWith('0x|odd', MIRROR);
  });

  test('caches a result per key', async () => {
    getContractInfoMock.mockResolvedValue({ contract_id: '0.0.1001', evm_address: EVM });
    getVerifiedContractMock.mockResolvedValue(VERIFIED);
    const cache = new VerifiedContractByReferenceCache();

    await cache.lookup('testnet|0.0.1001', MIRROR);
    await cache.lookup('testnet|0.0.1001', MIRROR);

    expect(getContractInfoMock).toHaveBeenCalledTimes(1);
  });
});
