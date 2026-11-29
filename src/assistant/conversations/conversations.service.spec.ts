import { Model } from 'mongoose';
import { ConversationsService } from './conversations.service';
import { AssistantConversation } from './schemas/conversation.schema';

const CONV_ID = '64b7f0c2a1b2c3d4e5f60718';
const USER_ID = '64b7f0c2a1b2c3d4e5f60719';

// Dựng service với model giả để kiểm tra đúng câu lệnh gửi xuống MongoDB
function buildService() {
  const updateOne = jest.fn().mockResolvedValue({});
  const findOne = jest.fn().mockResolvedValue({ _id: CONV_ID, messages: [] });
  const model = { updateOne, findOne } as unknown as Model<AssistantConversation>;
  return { service: new ConversationsService(model), updateOne, findOne };
}

describe('ConversationsService', () => {
  // Ghi tin mới phải cắt bớt tin cũ và gia hạn thời gian lưu, để tài liệu không phình mãi
  it('appendMessage dùng $slice và gia hạn expireAt', async () => {
    const { service, updateOne } = buildService();

    await service.appendMessage(CONV_ID, USER_ID, 'user', 'Xin chào');

    const [filter, update] = updateOne.mock.calls[0] as [
      Record<string, unknown>,
      { $push: { messages: { $slice: number } }; $set: { expireAt: Date } },
    ];
    expect(Object.keys(filter)).toEqual(['_id', 'userId']);
    expect(update.$push.messages.$slice).toBe(-100);
    expect(update.$set.expireAt.getTime()).toBeGreaterThan(Date.now());
  });

  // Đọc hội thoại chỉ tải các tin cuối cần cho ngữ cảnh và luôn lọc theo chủ sở hữu
  it('findOwned lọc theo userId và chỉ lấy 20 tin cuối', async () => {
    const { service, findOne } = buildService();

    await service.findOwned(CONV_ID, USER_ID);

    const [filter, projection] = findOne.mock.calls[0] as [
      Record<string, unknown>,
      { messages: { $slice: number } },
    ];
    expect(Object.keys(filter)).toEqual(['_id', 'userId']);
    expect(projection.messages.$slice).toBe(-20);
  });
});
