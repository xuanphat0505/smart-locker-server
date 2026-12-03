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
import { ConversationsService } from './conversations/conversations.service';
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

// Service hội thoại giả dùng chung cho các test của route lịch sử
const conversationsMock = {
  listOwned: jest.fn(),
  getOwnedDetail: jest.fn(),
  removeOwned: jest.fn(),
};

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
      { provide: ConversationsService, useValue: conversationsMock },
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

describe('Lịch sử hội thoại /assistant/conversations', () => {
  let app: INestApplication<App>;

  beforeEach(async () => {
    Object.values(conversationsMock).forEach((fn) => fn.mockReset());
    app = await buildApp(jest.fn());
  });

  afterEach(async () => {
    await app.close();
  });

  // Chưa đăng nhập thì không đọc được danh sách
  it('GET danh sách trả 401 khi chưa đăng nhập', async () => {
    await request(app.getHttpServer()).get('/assistant/conversations').expect(401);
    expect(conversationsMock.listOwned).not.toHaveBeenCalled();
  });

  // Chỉ cư dân dùng trợ lý nên vai trò khác bị chặn
  it('GET danh sách trả 403 khi sai vai trò', async () => {
    await request(app.getHttpServer())
      .get('/assistant/conversations')
      .set('x-role', 'SHIPPER')
      .expect(403);
  });

  // userId phải lấy từ token, không phải từ query, và phân trang được truyền xuống service
  it('GET danh sách dùng userId từ token và truyền phân trang', async () => {
    conversationsMock.listOwned.mockResolvedValue({ data: [], total: 0, page: 2, limit: 5 });

    await request(app.getHttpServer())
      .get('/assistant/conversations?page=2&limit=5&userId=hacker')
      .set('x-role', 'RESIDENT')
      .set('x-user', 'user-a')
      .expect(200);

    const [userId, query] = conversationsMock.listOwned.mock.calls[0] as [
      string,
      { page: unknown; limit: unknown },
    ];
    expect(userId).toBe('user-a');
    // Chưa có ValidationPipe trong app test nên giá trị còn là chuỗi
    expect(Number(query.page)).toBe(2);
    expect(Number(query.limit)).toBe(5);
  });

  // Chi tiết và xóa luôn đi kèm userId của người gọi để service lọc theo chủ sở hữu
  it('GET chi tiết và DELETE truyền userId của người gọi', async () => {
    conversationsMock.getOwnedDetail.mockResolvedValue({ id: 'c1', messages: [] });
    conversationsMock.removeOwned.mockResolvedValue(undefined);

    await request(app.getHttpServer())
      .get('/assistant/conversations/c1')
      .set('x-role', 'RESIDENT')
      .set('x-user', 'user-a')
      .expect(200);
    await request(app.getHttpServer())
      .delete('/assistant/conversations/c1')
      .set('x-role', 'RESIDENT')
      .set('x-user', 'user-a')
      .expect(204);

    expect(conversationsMock.getOwnedDetail).toHaveBeenCalledWith('c1', 'user-a');
    expect(conversationsMock.removeOwned).toHaveBeenCalledWith('c1', 'user-a');
  });
});
