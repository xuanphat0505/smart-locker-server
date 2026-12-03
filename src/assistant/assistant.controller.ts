import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Request,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { AssistantService } from './assistant.service';
import { ConversationsService } from './conversations/conversations.service';
import { PaginationQueryDto } from '../common/dto/pagination.dto';
import { ChatDto } from './dto/chat.dto';
import { SseWriter } from './sse/sse-writer';
import { AssistantThrottlerGuard } from './guards/assistant-throttler.guard';
import { ASSISTANT_CHAT_THROTTLE, ASSISTANT_CONFIRM_THROTTLE } from './assistant.constants';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../auth/enums/role.enum';
import { AuthenticatedUser } from '../auth/interfaces/auth.interface';

@ApiTags('Assistant')
@ApiBearerAuth('JWT-auth')
@Controller('assistant')
// Throttler đứng cuối để req.user đã có khi đếm theo tài khoản
@UseGuards(JwtAuthGuard, RolesGuard, AssistantThrottlerGuard)
export class AssistantController {
  constructor(
    private readonly assistantService: AssistantService,
    private readonly conversations: ConversationsService,
  ) {}

  // Cư dân chat với trợ lý, câu trả lời được đẩy xuống dần qua SSE
  @Post('chat')
  @Roles(Role.RESIDENT)
  @Throttle(ASSISTANT_CHAT_THROTTLE)
  @ApiOperation({ summary: 'Chat với trợ lý, phản hồi dạng text/event-stream' })
  async chat(
    @Body() dto: ChatDto,
    @Request() req: { user: AuthenticatedUser },
    @Res() res: Response,
  ): Promise<void> {
    // Lỗi nghiệp vụ như hội thoại không tồn tại phải ném ra trước khi mở luồng để trả mã HTTP đúng
    const turn = await this.assistantService.startTurn(req.user, dto);

    // Client ngắt kết nối khi response chưa kết thúc thì hủy lời gọi LLM để không tốn token
    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abortController.abort();
    });

    const writer = new SseWriter(res);
    writer.open();
    await this.assistantService.streamReply(turn, writer, abortController.signal);
    writer.end();
  }

  // Danh sách hội thoại cũ của chính cư dân, phân trang, mới cập nhật nhất lên đầu
  @Get('conversations')
  @Roles(Role.RESIDENT)
  @ApiOperation({ summary: 'Danh sách hội thoại với trợ lý của tôi' })
  listConversations(
    @Query() query: PaginationQueryDto,
    @Request() req: { user: AuthenticatedUser },
  ) {
    return this.conversations.listOwned(req.user.userId, query);
  }

  // Nội dung đầy đủ một hội thoại để mở lại, chỉ chủ sở hữu mới đọc được
  @Get('conversations/:id')
  @Roles(Role.RESIDENT)
  @ApiOperation({ summary: 'Chi tiết một hội thoại với trợ lý' })
  getConversation(@Param('id') id: string, @Request() req: { user: AuthenticatedUser }) {
    return this.conversations.getOwnedDetail(id, req.user.userId);
  }

  // Xóa một hội thoại của chính cư dân
  @Delete('conversations/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Roles(Role.RESIDENT)
  @ApiOperation({ summary: 'Xóa một hội thoại với trợ lý' })
  async deleteConversation(
    @Param('id') id: string,
    @Request() req: { user: AuthenticatedUser },
  ): Promise<void> {
    await this.conversations.removeOwned(id, req.user.userId);
  }

  // Người dùng bấm xác nhận thẻ hành động, lúc này phiếu mới thực sự được tạo
  @Post('actions/:actionId/confirm')
  @Roles(Role.RESIDENT)
  @Throttle(ASSISTANT_CONFIRM_THROTTLE)
  @ApiOperation({ summary: 'Xác nhận hành động do trợ lý đề xuất' })
  async confirmAction(
    @Param('actionId') actionId: string,
    @Request() req: { user: AuthenticatedUser },
  ) {
    return this.assistantService.confirmAction(req.user, actionId);
  }
}
