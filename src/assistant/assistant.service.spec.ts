// Thay service thật bằng lớp rỗng để Jest không phải nạp chuỗi phụ thuộc ESM (firebase-admin, schedule), hành vi đã giả lập bằng jest.fn
jest.mock('../packages/packages.service', () => ({ PackagesService: class {} }));
jest.mock('../issues/issues.service', () => ({ IssuesService: class {} }));

import { ConfigService } from '@nestjs/config';
import { AssistantService, ChatTurn } from './assistant.service';
import { AgentLimitError, AgentLoop, AgentRunParams, AgentState } from './agent/agent-loop';
import { PendingActionsService } from './actions/pending-actions.service';
import { ConversationsService } from './conversations/conversations.service';
import { ConversationMessage } from './conversations/schemas/conversation.schema';
import { LlmUnavailableError } from './llm/llm-provider.interface';
import { ChatEvent } from './types/chat-event';
import { UsageService } from './usage/usage.service';
import { IssuesService } from '../issues/issues.service';
import { Role } from '../auth/enums/role.enum';
import { AuthenticatedUser } from '../auth/interfaces/auth.interface';

const USER: AuthenticatedUser = { userId: 'user-1', email: 'a@b.c', role: Role.RESIDENT };
const TURN: ChatTurn = {
  user: USER,
  conversationId: 'conv-1',
  history: [{ role: 'user', content: 'Xin chào' }],
};

// Dựng service với các phụ thuộc giả, agent chạy theo kịch bản của từng test
function buildService(agentRun: (params: AgentRunParams, state: AgentState) => Promise<void>) {
  const realConversations = new ConversationsService(null as never);
  const appendMessage = jest.fn().mockResolvedValue(undefined);
  const findOwned = jest.fn();
  const conversations = {
    appendMessage,
    findOwned,
    create: jest.fn(),
    buildContext: (messages: ConversationMessage[]) => realConversations.buildContext(messages),
  } as unknown as ConversationsService;
  const agent = { run: jest.fn(agentRun) } as unknown as AgentLoop;
  const claim = jest.fn();
  const release = jest.fn().mockResolvedValue(undefined);
  const actions = { claim, release } as unknown as PendingActionsService;
  const create = jest.fn();
  const issues = { create } as unknown as IssuesService;
  const config = { get: jest.fn() } as unknown as ConfigService;

  const consume = jest.fn().mockResolvedValue(undefined);
  const usage = { consume } as unknown as UsageService;

  const service = new AssistantService(conversations, agent, actions, issues, config, usage);
  return { service, appendMessage, findOwned, claim, release, create, consume };
}

// Gom các sự kiện service gửi xuống client để so sánh
function collectEvents() {
  const events: ChatEvent[] = [];
  return { events, sink: { send: (event: ChatEvent) => events.push(event) } };
}

describe('AssistantService.streamReply', () => {
  // Luồng thành công gửi meta rồi done và lưu câu trả lời đầy đủ kèm token
  it('gửi meta và done, lưu câu trả lời kèm token', async () => {
    const { service, appendMessage } = buildService((params, state) => {
      state.reply = 'Chào bạn';
      state.usage = { inputTokens: 10, outputTokens: 4 };
      params.sink.send({ type: 'delta', text: 'Chào bạn' });
      return Promise.resolve();
    });
    const { events, sink } = collectEvents();

    await service.streamReply(TURN, sink, new AbortController().signal);

    expect(events.map((event) => event.type)).toEqual(['meta', 'delta', 'done']);
    expect(appendMessage).toHaveBeenCalledWith('conv-1', 'user-1', 'assistant', 'Chào bạn', {
      inputTokens: 10,
      outputTokens: 4,
    });
  });

  // Agent nhận user lấy từ JWT trong context để tool dùng
  it('truyền user từ JWT vào context của agent', async () => {
    let received: AgentRunParams | undefined;
    const { service } = buildService((params) => {
      received = params;
      return Promise.resolve();
    });

    await service.streamReply(TURN, collectEvents().sink, new AbortController().signal);

    expect(received?.context.user).toEqual(USER);
  });

  // Lỗi nhà cung cấp và vượt trần vòng đều trả sự kiện error có mã riêng, không lộ chi tiết nội bộ
  it('gửi error đúng mã khi LLM lỗi hoặc vượt trần vòng', async () => {
    const llmFailure = buildService(() => Promise.reject(new LlmUnavailableError()));
    const limitFailure = buildService(() => Promise.reject(new AgentLimitError()));
    const first = collectEvents();
    const second = collectEvents();

    await llmFailure.service.streamReply(TURN, first.sink, new AbortController().signal);
    await limitFailure.service.streamReply(TURN, second.sink, new AbortController().signal);

    expect(first.events[1]).toMatchObject({ type: 'error', code: 'LLM_UNAVAILABLE' });
    expect(second.events[1]).toMatchObject({ type: 'error', code: 'AGENT_LIMIT' });
    expect(llmFailure.appendMessage).not.toHaveBeenCalled();
  });

  // Người dùng dừng giữa chừng thì không báo lỗi nhưng vẫn lưu phần chữ đã sinh
  it('lưu phần đã sinh và không báo lỗi khi bị hủy', async () => {
    const controller = new AbortController();
    const { service, appendMessage } = buildService((_params, state) => {
      state.reply = 'Phần đầu';
      controller.abort();
      return Promise.reject(new Error('aborted'));
    });
    const { events, sink } = collectEvents();

    await service.streamReply(TURN, sink, controller.signal);

    expect(events.map((event) => event.type)).toEqual(['meta']);
    expect(appendMessage).toHaveBeenCalledWith('conv-1', 'user-1', 'assistant', 'Phần đầu', {
      inputTokens: 0,
      outputTokens: 0,
    });
  });
});

describe('AssistantService.startTurn', () => {
  // Hội thoại có sẵn phải được tìm theo userId từ JWT, và ngữ cảnh kết thúc bằng tin mới của user
  it('tìm hội thoại theo userId và dựng ngữ cảnh kết thúc bằng tin mới', async () => {
    const { service, findOwned, appendMessage } = buildService(() => Promise.resolve());
    findOwned.mockResolvedValue({
      _id: 'conv-1',
      messages: [
        { role: 'user', content: 'Câu 1', createdAt: new Date() },
        { role: 'assistant', content: 'Trả lời 1', createdAt: new Date() },
      ],
    });

    const turn = await service.startTurn(USER, { conversationId: 'conv-1', message: 'Câu 2' });

    expect(findOwned).toHaveBeenCalledWith('conv-1', 'user-1');
    expect(appendMessage).toHaveBeenCalledWith('conv-1', 'user-1', 'user', 'Câu 2');
    expect(turn.history).toEqual([
      { role: 'user', content: 'Câu 1' },
      { role: 'assistant', content: 'Trả lời 1' },
      { role: 'user', content: 'Câu 2' },
    ]);
  });

  // Hết hạn mức ngày thì dừng ngay, chưa đụng tới hội thoại nên không tốn DB hay token
  it('ném lỗi hạn mức trước khi đọc hay ghi hội thoại', async () => {
    const { service, consume, findOwned, appendMessage } = buildService(() => Promise.resolve());
    consume.mockRejectedValue(new Error('quota'));

    await expect(service.startTurn(USER, { message: 'Xin chào' })).rejects.toThrow('quota');
    expect(consume).toHaveBeenCalledWith('user-1');
    expect(findOwned).not.toHaveBeenCalled();
    expect(appendMessage).not.toHaveBeenCalled();
  });
});

describe('AssistantService.startTurn redaction', () => {
  // Mã mở tủ và số điện thoại trong câu hỏi bị che trước khi lưu và trước khi vào ngữ cảnh gửi LLM
  it('che dữ liệu nhạy cảm trong tin nhắn trước khi lưu và gửi model', async () => {
    const { service, findOwned, appendMessage } = buildService(() => Promise.resolve());
    findOwned.mockResolvedValue({ _id: 'conv-1', messages: [] });

    const turn = await service.startTurn(USER, {
      conversationId: 'conv-1',
      message: 'Mã 482913 không mở được, gọi tôi 0987654321',
    });

    const safe = 'Mã [otp] không mở được, gọi tôi [phone]';
    expect(appendMessage).toHaveBeenCalledWith('conv-1', 'user-1', 'user', safe);
    expect(turn.history).toEqual([{ role: 'user', content: safe }]);
  });
});

describe('AssistantService.confirmAction', () => {
  // Xác nhận thành công giành hành động bằng userId rồi mới tạo phiếu dưới danh nghĩa chính user đó
  it('tạo phiếu bằng user từ JWT sau khi giành được hành động', async () => {
    const { service, claim, create } = buildService(() => Promise.resolve());
    const payload = { title: 'Ngăn 4 hỏng', description: 'Cửa không mở được', category: 'LOCKER' };
    claim.mockResolvedValue(payload);
    create.mockResolvedValue({ ticketCode: 'TK-0007', title: 'Ngăn 4 hỏng' });

    const result = await service.confirmAction(USER, 'action-1');

    expect(claim).toHaveBeenCalledWith('action-1', 'user-1');
    expect(create).toHaveBeenCalledWith(USER, payload, []);
    expect(result).toEqual({ ticketCode: 'TK-0007', title: 'Ngăn 4 hỏng' });
  });

  // Tạo phiếu lỗi thì trả hành động về trạng thái chờ để bấm lại được
  it('trả hành động về trạng thái chờ khi tạo phiếu lỗi', async () => {
    const { service, claim, create, release } = buildService(() => Promise.resolve());
    claim.mockResolvedValue({ title: 'x' });
    create.mockRejectedValue(new Error('db down'));

    await expect(service.confirmAction(USER, 'action-1')).rejects.toThrow('db down');
    expect(release).toHaveBeenCalledWith('action-1');
  });
});
