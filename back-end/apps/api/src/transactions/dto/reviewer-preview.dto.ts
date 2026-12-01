import { IsNotEmpty, IsString } from 'class-validator';
import { Expose, Type } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';

import { TransformBuffer } from '@app/common';

export class ReviewerPreviewRequestDto {
  @ApiProperty({
    description:
      'The transaction as it would be submitted to create. Does not need to be signed.',
  })
  @IsNotEmpty()
  @TransformBuffer()
  transactionBytes!: Buffer;

  @IsNotEmpty()
  @IsString()
  mirrorNetwork!: string;
}

export class ReviewerPreviewMemberDto {
  @Expose()
  userId!: number;

  @Expose()
  userKeyId!: number;
}

export class ReviewerPreviewGroupDto {
  @Expose()
  id!: number;

  @Expose()
  name!: string;

  @Expose()
  description!: string | null;

  @Expose()
  threshold!: number;

  @Expose()
  @Type(() => ReviewerPreviewMemberDto)
  members!: ReviewerPreviewMemberDto[];
}

export class ReviewerPreviewDto {
  @Expose()
  @Type(() => ReviewerPreviewGroupDto)
  groups!: ReviewerPreviewGroupDto[];

  @ApiProperty({
    description:
      'Opaque digest of the matched groups. Send it back as reviewerDigest when creating ' +
      'the transaction; create fails with 409 if the matched groups changed in the meantime.',
  })
  @Expose()
  digest!: string;
}
