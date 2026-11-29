import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

// Phần request mà guard cần đọc: user do JwtAuthGuard gắn vào và IP dự phòng
interface TrackedRequest {
  user?: { userId?: string };
  ip?: string;
}

// Giới hạn tần suất theo tài khoản thay vì theo IP để nhiều cư dân dùng chung mạng của tòa nhà không chặn lẫn nhau
@Injectable()
export class AssistantThrottlerGuard extends ThrottlerGuard {
  // Guard này chạy sau JwtAuthGuard nên req.user đã có, thiếu thì rơi về IP
  protected getTracker(req: TrackedRequest): Promise<string> {
    const userId = req.user?.userId;
    return Promise.resolve(userId ? `assistant-${userId}` : (req.ip ?? 'unknown'));
  }
}
