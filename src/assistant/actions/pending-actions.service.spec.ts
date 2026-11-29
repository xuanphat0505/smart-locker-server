import { NotFoundException } from '@nestjs/common';
import { Model, Types } from 'mongoose';
import { PendingActionsService } from './pending-actions.service';
import { PendingAction } from './schemas/pending-action.schema';

const USER_ID = new Types.ObjectId().toHexString();
const ACTION_ID = new Types.ObjectId().toHexString();

// Dựng service với model giả để kiểm tra điều kiện của phép cập nhật nguyên tử
function buildService(findOneAndUpdate: jest.Mock) {
  const model = { findOneAndUpdate } as unknown as Model<PendingAction>;
  return new PendingActionsService(model);
}

describe('PendingActionsService.claim', () => {
  // Điều kiện lọc phải gồm đúng chủ, trạng thái chờ và còn hạn để chống dùng lại hoặc dùng chéo
  it('chỉ giành hành động đúng chủ, còn chờ và còn hạn', async () => {
    const findOneAndUpdate = jest.fn().mockResolvedValue({ payload: { title: 'Ngăn 4 hỏng' } });

    const payload = await buildService(findOneAndUpdate).claim(ACTION_ID, USER_ID);

    expect(payload).toEqual({ title: 'Ngăn 4 hỏng' });
    const [filter, update] = findOneAndUpdate.mock.calls[0] as [Record<string, unknown>, unknown];
    expect(String(filter.userId)).toBe(USER_ID);
    expect(filter.status).toBe('PENDING');
    expect(filter).toHaveProperty('expireAt.$gt');
    expect(update).toEqual({ $set: { status: 'CONFIRMED' } });
  });

  // Không khớp điều kiện nào (sai chủ, đã dùng, hết hạn) đều trả cùng một lỗi 404
  it('ném NotFound khi không giành được hành động', async () => {
    const service = buildService(jest.fn().mockResolvedValue(null));

    await expect(service.claim(ACTION_ID, USER_ID)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.claim('not-an-id', USER_ID)).rejects.toBeInstanceOf(NotFoundException);
  });
});
