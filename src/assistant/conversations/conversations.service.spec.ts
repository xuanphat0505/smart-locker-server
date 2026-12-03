import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Model } from 'mongoose';
import { ConversationsService } from './conversations.service';
import { AssistantConversation } from './schemas/conversation.schema';

const CONV_ID = '64b7f0c2a1b2c3d4e5f60718';
const USER_ID = '64b7f0c2a1b2c3d4e5f60719';

// Dựng service với model giả để kiểm tra đúng câu lệnh gửi xuống MongoDB
function buildService() {
  const updateOne = jest.fn().mockResolvedValue({});
  const findOne = jest.fn().mockResolvedValue({ _id: CONV_ID, messages: [] });
  const deleteOne = jest.fn().mockResolvedValue({ deletedCount: 1 });
  const countDocuments = jest.fn().mockResolvedValue(3);
  const aggregate = jest.fn().mockResolvedValue([]);
  const model = {
    updateOne,
    findOne,
    deleteOne,
    countDocuments,
    aggregate,
  } as unknown as Model<AssistantConversation>;
  return {
    service: new ConversationsService(model),
    updateOne,
    findOne,
    deleteOne,
    countDocuments,
    aggregate,
  };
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

  // Danh sách chỉ lọc theo chủ sở hữu, sắp theo thời gian cập nhật và bỏ qua đúng số bản ghi của các trang trước
  it('listOwned lọc theo userId, sắp xếp mới nhất và phân trang', async () => {
    const { service, aggregate } = buildService();
    aggregate.mockResolvedValue([
      { _id: CONV_ID, title: 'Kiện của tôi', updatedAt: new Date(), messageCount: 4 },
    ]);

    const result = await service.listOwned(USER_ID, { page: 3, limit: 10 });

    const [pipeline] = aggregate.mock.calls[0] as [Record<string, unknown>[]];
    expect(Object.keys(pipeline[0].$match as object)).toEqual(['userId']);
    expect(pipeline[1]).toEqual({ $sort: { updatedAt: -1 } });
    expect(pipeline[2]).toEqual({ $skip: 20 });
    expect(pipeline[3]).toEqual({ $limit: 10 });
    expect(result).toMatchObject({ total: 3, page: 3, limit: 10 });
    expect(result.data[0]).toMatchObject({ id: CONV_ID, messageCount: 4 });
  });

  // Chi tiết người khác hoặc không tồn tại đều báo 404, id sai định dạng báo 400
  it('getOwnedDetail báo 404 khi không thuộc về user và 400 khi id sai', async () => {
    const { service, findOne } = buildService();
    findOne.mockResolvedValue(null);

    await expect(service.getOwnedDetail(CONV_ID, USER_ID)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(service.getOwnedDetail('abc', USER_ID)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  // Xóa luôn kèm userId trong điều kiện, không xóa được bản ghi của người khác
  it('removeOwned xóa theo cả _id và userId, báo 404 khi không xóa được', async () => {
    const { service, deleteOne } = buildService();

    await service.removeOwned(CONV_ID, USER_ID);
    expect(Object.keys((deleteOne.mock.calls[0] as [object])[0])).toEqual(['_id', 'userId']);

    deleteOne.mockResolvedValue({ deletedCount: 0 });
    await expect(service.removeOwned(CONV_ID, USER_ID)).rejects.toBeInstanceOf(NotFoundException);
  });
});
