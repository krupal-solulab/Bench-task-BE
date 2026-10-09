import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsISO8601,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { IsObjectId } from '../../../common/validators/is-object-id.validator';
import { BoardType } from '../../../common/enums/board-type.enum';

export class CreateProjectDto {
  @ApiProperty({ example: 'Website Redesign' })
  @IsString()
  @MinLength(3)
  @MaxLength(120)
  name!: string;

  @ApiPropertyOptional({ example: 'Revamp the marketing site.' })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @ApiPropertyOptional({ example: '2026-01-01', description: 'Defaults to today if omitted.' })
  @IsOptional()
  @IsISO8601()
  startDate?: string;

  @ApiPropertyOptional({ example: '2026-12-31' })
  @IsOptional()
  @IsISO8601()
  dueDate?: string;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsObjectId({ each: true })
  @Type(() => String)
  memberIds?: string[];

  @ApiPropertyOptional({ description: 'Admin only: assign a different Manager/Admin as owner' })
  @IsOptional()
  @IsObjectId()
  owner?: string;

  @ApiPropertyOptional({
    example: 'SUP',
    description:
      'Issue-key prefix (e.g. "SUP" for SUP-101). Auto-derived from the name on first use if omitted.',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Z][A-Z0-9]{1,9}$/, {
    message: 'key must be 2-10 uppercase letters/digits, starting with a letter',
  })
  key?: string;

  @ApiPropertyOptional({
    enum: BoardType,
    description:
      'Kanban hides the Backlog/Sprint-board/Calendar tabs client-side. Defaults to Scrum.',
  })
  @IsOptional()
  @IsEnum(BoardType)
  boardType?: BoardType;

  @ApiPropertyOptional({
    nullable: true,
    description: "Module 8: one of this org's project categories; null clears it on update",
  })
  @IsOptional()
  @IsObjectId()
  categoryId?: string | null;

  @ApiPropertyOptional({ description: 'Module 8: offer this project as a template for new ones' })
  @IsOptional()
  @IsBoolean()
  isTemplate?: boolean;

  @ApiPropertyOptional({
    description:
      "Module 8: copy this project's configuration (workflow, issue types, custom fields, " +
      'components, automations, notification/SLA rules, schemes) - never its tasks or members',
  })
  @IsOptional()
  @IsObjectId()
  templateProjectId?: string;
}
