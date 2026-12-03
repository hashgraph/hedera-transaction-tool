import { IsEnum, IsInt, IsOptional } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

import { Role } from '@entities';

export class CreateTransactionObserverDto {
  @IsInt()
  userId!: number;

  @ApiProperty({
    required: false,
    enum: Role,
    description: 'What the observer can see. Defaults to FULL.',
  })
  @IsOptional()
  @IsEnum(Role)
  role?: Role;
}
