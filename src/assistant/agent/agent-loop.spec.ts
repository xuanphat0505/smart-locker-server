// Thay service thật bằng lớp rỗng để Jest không phải nạp chuỗi phụ thuộc ESM (firebase-admin, schedule), hành vi đã giả lập bằng jest.fn
jest.mock('../../packages/packages.service', () => ({ PackagesService: class {} }));

import { AgentLimitError, AgentLoop, AgentState } from './agent-loop';
import type {
  LlmMessage,
  LlmProvider,
  LlmStreamEvent,
  LlmStreamParams,
} from '../llm/llm-provider.interface';
import { ToolRegistry } from '../tools/tool-registry';
import { ChatEvent } from '../types/chat-event';
import { ASSISTANT_MAX_AGENT_STEPS } from '../assistant.constants';
import { Role } from '../../auth/enums/role.enum';
import { AuthenticatedUser } from '../../auth/interfaces/auth.interface';

const USER: AuthenticatedUser = { userId: 'user-1', email: 'a@b.c', role: Role.RESIDENT };

// LLM giả phát lần lượt từng kịch bản theo số vòng, ghi lại tin nhắn đã nhận ở mỗi vòng
class ScriptedLlm implements LlmProvider {
  readonly receivedMessages: LlmMessage[][] = [];
  private callCount = 0;

  constructor(private readonly script: (callIndex: number) => LlmStreamEvent[]) {}

  // Ghi lại ảnh chụp danh sách tin nhắn rồi phát sự kiện của vòng hiện tại
  async *stream(params: LlmStreamParams): AsyncIterable<LlmStreamEvent> {
    this.receivedMessages.push([...params.messages]);
    const events = this.script(this.callCount);
    this.callCount += 1;
    for (const event of events) {
      await Promise.resolve();
      yield event;
    }
  }
}

// Dựng vòng lặp với registry giả để chỉ kiểm tra logic điều phối
function buildLoop(llm: LlmProvider, execute: jest.Mock) {
  const registry = { definitions: () => [], execute } as unknown as ToolRegistry;
  return new AgentLoop(llm, registry);
}

// Chạy vòng lặp và gom sự kiện gửi xuống client
async function runLoop(loop: AgentLoop) {
  const events: ChatEvent[] = [];
  const state: AgentState = { reply: '', usage: { inputTokens: 0, outputTokens: 0 }, tools: [] };
  await loop.run(
    {
      system: 'sys',
      history: [{ role: 'user', content: 'Tôi có kiện nào không?' }],
      maxTokens: 100,
      context: { user: USER },
      sink: { send: (event) => events.push(event) },
      signal: new AbortController().signal,
    },
    state,
  );
  return { events, state };
}

const TOOL_CALL = { id: 'call-1', name: 'getMyPackages', arguments: '{}' };

describe('AgentLoop', () => {
  // Model gọi tool ở vòng 1, nhận kết quả rồi trả lời ở vòng 2
  it('chạy tool rồi đưa kết quả lại cho model để trả lời', async () => {
    const llm = new ScriptedLlm((index) =>
      index === 0
        ? [{ type: 'tool_call', call: TOOL_CALL }]
        : [
            { type: 'text', text: 'Bạn có 1 kiện.' },
            { type: 'usage', usage: { inputTokens: 5, outputTokens: 3 } },
          ],
    );
    const execute = jest.fn().mockResolvedValue({
      output: { parcels: [1] },
      display: { type: 'confirm', actionId: 'action-1', title: 'Xác nhận', lines: [] },
    });

    const { events, state } = await runLoop(buildLoop(llm, execute));

    expect(events.map((event) => event.type)).toEqual(['tool', 'confirm', 'tool', 'delta']);
    expect(state.reply).toBe('Bạn có 1 kiện.');
    expect(state.usage).toEqual({ inputTokens: 5, outputTokens: 3 });

    // Vòng 2 phải nhìn thấy lời gọi tool và kết quả gắn đúng id
    const secondRound = llm.receivedMessages[1];
    expect(secondRound[1]).toMatchObject({ role: 'assistant', toolCalls: [TOOL_CALL] });
    expect(secondRound[2]).toEqual({
      role: 'tool',
      toolCallId: 'call-1',
      content: JSON.stringify({ untrusted_data: { parcels: [1] } }),
    });
  });

  // Model cứ gọi tool mãi thì phải dừng đúng ở trần số vòng
  it('ném AgentLimitError khi vượt trần số vòng', async () => {
    const llm = new ScriptedLlm(() => [{ type: 'tool_call', call: TOOL_CALL }]);
    const execute = jest.fn().mockResolvedValue({ output: {} });

    await expect(runLoop(buildLoop(llm, execute))).rejects.toBeInstanceOf(AgentLimitError);
    expect(llm.receivedMessages).toHaveLength(ASSISTANT_MAX_AGENT_STEPS);
  });

  // Không có yêu cầu tool nào thì kết thúc ngay sau một vòng
  it('dừng ngay khi model trả lời mà không gọi tool', async () => {
    const llm = new ScriptedLlm(() => [{ type: 'text', text: 'Xin chào' }]);
    const execute = jest.fn();

    const { state } = await runLoop(buildLoop(llm, execute));

    expect(state.reply).toBe('Xin chào');
    expect(execute).not.toHaveBeenCalled();
    expect(llm.receivedMessages).toHaveLength(1);
  });
});
