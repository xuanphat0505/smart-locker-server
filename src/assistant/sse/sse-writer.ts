import { Response } from 'express';
import { ChatEvent, ChatEventSink } from '../types/chat-event';

// Ghi các sự kiện ChatEvent xuống phản hồi HTTP theo định dạng Server-Sent Events
export class SseWriter implements ChatEventSink {
  constructor(private readonly res: Response) {}

  // Gửi header của luồng SSE và đẩy xuống client ngay, tắt đệm của proxy để chữ chạy dần
  open(): void {
    this.res.status(200);
    this.res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    this.res.setHeader('Cache-Control', 'no-cache, no-transform');
    this.res.setHeader('Connection', 'keep-alive');
    this.res.setHeader('X-Accel-Buffering', 'no');
    this.res.flushHeaders();
  }

  // Ghi một sự kiện dạng "data: {json}" kết thúc bằng dòng trống, bỏ qua nếu kết nối đã đóng
  send(event: ChatEvent): void {
    if (this.res.writableEnded || this.res.destroyed) return;
    this.res.write(`data: ${JSON.stringify(event)}\n\n`);
  }

  // Đóng luồng sau khi đã gửi sự kiện cuối
  end(): void {
    if (!this.res.writableEnded) this.res.end();
  }
}
