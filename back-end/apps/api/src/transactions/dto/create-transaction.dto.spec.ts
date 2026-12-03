import 'reflect-metadata'
import { plainToInstance } from 'class-transformer'
import { validateSync } from 'class-validator'

import { CreateTransactionDto } from './create-transaction.dto'
import { MAX_TRANSACTION_DESCRIPTION_LENGTH } from '@app/common/database/entities';

const toDto = (plain: Record<string, unknown>) =>
  plainToInstance(CreateTransactionDto, plain)

describe('CreateTransactionDto', () => {
  test('converts hex strings -> Buffer, dates -> Date, and implicit primitives', () => {
    const plain = {
      name: 'Send',
      description: 'Test payment',
      transactionBytes: 'deadbeef',
      signature: 'beef',
      creatorKeyId: 7,
      mirrorNetwork: 'testnet',
      cutoffAt: '2024-01-02T00:00:00.000Z',
      isManual: false,
      reminderMillisecondsBefore: 60000,
    }

    const dto = toDto(plain)

    expect(dto).toBeInstanceOf(CreateTransactionDto)
    // TransformBuffer should produce Buffers from hex strings
    expect((dto as any).transactionBytes).toBeInstanceOf(Buffer)
    expect(((dto as any).transactionBytes as Buffer).toString('hex')).toBe('deadbeef')
    expect((dto as any).signature).toBeInstanceOf(Buffer)
    expect(((dto as any).signature as Buffer).toString('hex')).toBe('beef')

    // Dates and implicit conversions
    expect((dto as any).cutoffAt).toBeInstanceOf(Date)
    expect((dto as any).creatorKeyId).toBe(7)
    expect((dto as any).isManual).toBe(false)
    expect((dto as any).reminderMillisecondsBefore).toBe(60000)

    const errors = validateSync(dto as any)
    expect(errors.length).toBe(0)
  })

  test('validation fails when required fields are missing', () => {
    const plain = {
      name: 'Missing fields',
      description: 'No buffers or mirrorNetwork',
    }

    const dto = toDto(plain)
    const errors = validateSync(dto as any)
    expect(errors.length).toBeGreaterThan(0)
  })

  test('validation fails when description is too long', () => {
    const plain = {
      name: 'Send',
      description: 'a'.repeat(MAX_TRANSACTION_DESCRIPTION_LENGTH + 1),
      transactionBytes: 'deadbeef',
      signature: 'beef',
      creatorKeyId: 7,
      mirrorNetwork: 'testnet',
      cutoffAt: '2024-01-02T00:00:00.000Z',
      isManual: false,
      reminderMillisecondsBefore: 60000,
    };

    const dto = toDto(plain);
    const errors = validateSync(dto as any);
    const descriptionError = errors.find(e => e.property === 'description');
    expect(descriptionError?.constraints).toHaveProperty('maxLength');
  });

  describe('reviewer digest, reviewers and observerUsers', () => {
    const base = {
      name: 'Send',
      description: 'Test payment',
      transactionBytes: 'deadbeef',
      signature: 'beef',
      creatorKeyId: 7,
      mirrorNetwork: 'testnet',
    }

    test('all three are optional', () => {
      expect(validateSync(toDto(base) as any)).toHaveLength(0)
    })

    test('accepts a digest, reviewers with threshold, and observer ids', () => {
      const dto = toDto({
        ...base,
        reviewerDigest: 'abc',
        reviewers: { members: [{ userId: 1, userKeyId: 2 }, { userId: 3, userKeyId: 4 }], threshold: 2 },
        observerUsers: [{ userId: 5 }, { userId: 6, role: 'STATUS' }],
      })

      expect(validateSync(dto as any)).toHaveLength(0)
      expect(dto.reviewers?.members).toHaveLength(2)
    })

    test.each([
      ['reviewers as an empty array', { reviewers: [] }],
      ['reviewers as a non-object', { reviewers: 'x' }],
      ['empty reviewer members', { reviewers: { members: [] } }],
      ['reviewer member missing userKeyId', { reviewers: { members: [{ userId: 1 }] } }],
      ['non-integer reviewer userId', { reviewers: { members: [{ userId: 'x', userKeyId: 1 }] } }],
      ['threshold below 1', { reviewers: { members: [{ userId: 1, userKeyId: 1 }], threshold: 0 } }],
      ['non-integer observer userId', { observerUsers: [{ userId: 'a' }] }],
      ['unknown observer role', { observerUsers: [{ userId: 1, role: 'ADMIN' }] }],
      ['non-array observers', { observerUsers: 5 }],
      ['non-string digest', { reviewerDigest: 5 }],
    ])('rejects %s', (_label, extra) => {
      expect(validateSync(toDto({ ...base, ...extra }) as any).length).toBeGreaterThan(0)
    })
  })
})
