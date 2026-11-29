// Thay service thật bằng lớp rỗng để Jest không nạp chuỗi phụ thuộc ESM, hành vi đã giả lập bằng jest.fn
jest.mock('../packages/packages.service', () => ({ PackagesService: class {} }));
jest.mock('../issues/issues.service', () => ({ IssuesService: class {} }));

import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  INestApplication,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AssistantController } from './assistant.controller';
import { AssistantService } from './assistant.service';
import { AssistantThrottlerGuard } from './guards/assistant-throttler.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';

// Guard giả: không có header x-role thì coi như chưa đăng nhập, ngược lại gắn user với vai trò đó
@Injectable()
class FakeJwtGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{
      headers: Record<string, string>;
      user?: unknown;
    }>();
    const role = req.headers['x-role'];
    if (!role) throw new UnauthorizedException();
    req.user = { userId: req.headers['x-user'] ?? 'user-1', email: 'a@b.c', role };
    return true;
  }
}

// Dựng app Nest thật với controller và guard thật, chỉ thay JWT và service
async function buildApp(startTurn: jest.Mock): Promise<INestApplication<App>> {
  const moduleRef = await Test.createTestingModule({
    imports: [ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 60 }])],
    controllers: [AssistantController],
    providers: [
      RolesGuard,
      AssistantThrottlerGuard,
      {
        provide: AssistantService,
        useValue: { startTurn, streamReply: jest.fn().mockResolvedValue(undefined) },
      },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useClass(FakeJwtGuard)
    .compile();

  const app = moduleRef.createNestApplication<INestApplication<App>>();
  await app.init();
  return app;
}

describe('POST /assistant/chat', () => {
  let app: INestApplication<App>;
  let startTurn: jest.Mock;

  beforeEach(async () => {
    startTurn = jest.fn().mockResolvedValue({ user: {}, conversationId: 'c', history: [] });
    app = await buildApp(startTurn);
  });

  afterEach(async () => {
    await app.close();
  });

  // Không có token thì bị chặn trước khi chạm vào service
  it('trả 401 khi chưa đăng nhập', async () => {
    await request(app.getHttpServer()).post('/assistant/chat').send({ message: 'hi' }).expect(401);
    expect(startTurn).not.toHaveBeenCalled();
  });

  // Chỉ cư dân được dùng trợ lý
  it('trả 403 khi sai vai trò', async () => {
    await request(app.getHttpServer())
      .post('/assistant/chat')
      .set('x-role', 'SHIPPER')
      .send({ message: 'hi' })
      .expect(403);
    expect(startTurn).not.toHaveBeenCalled();
  });

  // Hết hạn mức ngày: lỗi ném từ service trước khi mở luồng nên mã HTTP vẫn là 429
  it('trả 429 khi hết hạn mức ngày', async () => {
    startTurn.mockRejectedValue(new HttpException('hết lượt', HttpStatus.TOO_MANY_REQUESTS));

    await request(app.getHttpServer())
      .post('/assistant/chat')
      .set('x-role', 'RESIDENT')
      .send({ message: 'hi' })
      .expect(429);
  });

  // Gửi dồn dập vượt 10 lượt mỗi phút thì lượt thứ 11 bị Throttler chặn, và đếm riêng từng tài khoản
  it('trả 429 từ lượt thứ 11 trong một phút và đếm riêng từng user', async () => {
    const post = (user: string) =>
      request(app.getHttpServer())
        .post('/assistant/chat')
        .set('x-role', 'RESIDENT')
        .set('x-user', user)
        .send({ message: 'hi' });

    for (let i = 0; i < 10; i += 1) await post('user-a').expect(200);
    await post('user-a').expect(429);
    await post('user-b').expect(200);
  });
});
