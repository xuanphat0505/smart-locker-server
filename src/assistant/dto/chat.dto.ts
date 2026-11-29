import { ApiPropertyOptional, ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsMongoId, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { ASSISTANT_MESSAGE_MAX_LENGTH } from '../assistant.constants';

// Dữ liệu client gửi lên khi chat, không có userId vì danh tính chỉ lấy từ JWT
export class ChatDto {
  @ApiPropertyOptional({ description: 'Bỏ trống để tạo hội thoại mới' })
  @IsOptional()
  @IsMongoId()
  conversationId?: string;

  @ApiProperty({ minLength: 1, maxLength: ASSISTANT_MESSAGE_MAX_LENGTH })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(1)
  @MaxLength(ASSISTANT_MESSAGE_MAX_LENGTH)
  message: string;
}
