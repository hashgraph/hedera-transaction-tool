import { ArrayMinSize, IsArray, IsInt, IsOptional, Min, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';

export class CreateTransactionReviewerMemberDto {
  @IsInt()
  userId!: number;

  @ApiProperty({
    description: 'The key of this user that will be used to sign their review attestation.',
  })
  @IsInt()
  userKeyId!: number;
}

/**
 * Ad-hoc reviewers chosen by the creator on top of any auto-matched groups. Stored as one
 * extra reviewer list; it is independently required, so its threshold must be met in
 * addition to every auto-matched group's.
 */
export class CreateTransactionReviewersDto {
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CreateTransactionReviewerMemberDto)
  members!: CreateTransactionReviewerMemberDto[];

  @ApiProperty({
    required: false,
    description: 'How many members must accept. Defaults to all of them. Cannot exceed the member count.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  threshold?: number;
}
