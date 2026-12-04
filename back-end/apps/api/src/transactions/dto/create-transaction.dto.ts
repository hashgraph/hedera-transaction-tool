import {
  IsArray,
  IsBoolean,
  IsDate,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';

import { TransformBuffer } from '@app/common';
import { MAX_TRANSACTION_DESCRIPTION_LENGTH } from '@entities';

import { CreateTransactionObserverDto } from './create-transaction-observer.dto';
import { CreateTransactionReviewersDto } from './create-transaction-reviewers.dto';

export class CreateTransactionDto {
  @IsString()
  name!: string;

  @IsString()
  @MaxLength(MAX_TRANSACTION_DESCRIPTION_LENGTH)
  description!: string;

  @IsNotEmpty()
  @TransformBuffer()
  transactionBytes!: Buffer;

  @IsNumber()
  creatorKeyId!: number;

  @IsNotEmpty()
  @TransformBuffer()
  signature!: Buffer;

  @IsNotEmpty()
  @IsString()
  mirrorNetwork!: string;

  @Type(() => Date)
  @IsDate()
  @IsOptional()
  cutoffAt?: Date;

  @IsOptional()
  @IsBoolean()
  isManual?: boolean;

  @IsOptional()
  @IsNumber()
  reminderMillisecondsBefore?: number;

  @ApiProperty({
    required: false,
    description: 'Ad-hoc reviewers added on top of any auto-matched reviewer groups.',
  })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => CreateTransactionReviewersDto)
  reviewers?: CreateTransactionReviewersDto;

  @ApiProperty({
    required: false,
    type: [CreateTransactionObserverDto],
    description:
      'Observers to add, each with an optional role (default FULL). Replaces the separate ' +
      'POST /transactions/:id/observers call.',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateTransactionObserverDto)
  observerUsers?: CreateTransactionObserverDto[];
}
