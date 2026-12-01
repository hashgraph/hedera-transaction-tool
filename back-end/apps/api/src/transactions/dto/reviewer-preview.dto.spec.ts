import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { ReviewerPreviewDto, ReviewerPreviewRequestDto } from './reviewer-preview.dto';

describe('ReviewerPreviewRequestDto', () => {
  const toDto = (plain: Record<string, unknown>) => plainToInstance(ReviewerPreviewRequestDto, plain);

  it('turns hex transaction bytes into a Buffer, like create does', () => {
    const dto = toDto({ transactionBytes: 'deadbeef', mirrorNetwork: 'testnet' });

    expect(dto.transactionBytes).toBeInstanceOf(Buffer);
    expect(dto.transactionBytes.toString('hex')).toBe('deadbeef');
    expect(validateSync(dto)).toHaveLength(0);
  });

  it('needs no signature or creator key (the preview happens before signing)', () => {
    expect(validateSync(toDto({ transactionBytes: 'deadbeef', mirrorNetwork: 'testnet' }))).toHaveLength(0);
  });

  it.each([
    ['missing bytes', { mirrorNetwork: 'testnet' }],
    ['missing network', { transactionBytes: 'deadbeef' }],
    ['empty network', { transactionBytes: 'deadbeef', mirrorNetwork: '' }],
  ])('rejects %s', (_label, plain) => {
    expect(validateSync(toDto(plain)).length).toBeGreaterThan(0);
  });
});

describe('ReviewerPreviewDto serialization', () => {
  // The controller serializes with excludeExtraneousValues: only what the client needs may
  // leave the server, never internal columns such as member row ids or timestamps.
  it('exposes only the documented group and member fields', () => {
    const internal = {
      digest: 'abc',
      groups: [
        {
          id: 1,
          name: 'Finance',
          description: null,
          threshold: 2,
          createdAt: new Date(),
          members: [{ id: 99, userId: 3, userKeyId: 7, groupId: 1, createdAt: new Date() }],
        },
      ],
    };

    const out = plainToInstance(ReviewerPreviewDto, internal, {
      excludeExtraneousValues: true,
      exposeUnsetFields: false,
    });

    expect(JSON.parse(JSON.stringify(out))).toEqual({
      digest: 'abc',
      groups: [
        {
          id: 1,
          name: 'Finance',
          description: null,
          threshold: 2,
          members: [{ userId: 3, userKeyId: 7 }],
        },
      ],
    });
  });
});
