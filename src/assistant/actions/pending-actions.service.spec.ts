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

describe('PendingActionsService.createIssueAction', () => {
  const payload = { title: 't', description: 'd', category: 'LOCKER' } as never;

  // Dựng service với model giả có đếm, xóa và tạo để kiểm tra việc giới hạn số hành động chờ
  function build(pendingCount: number) {
    const countDocuments = jest.fn().mockResolvedValue(pendingCount);
    const findOneAndDelete = jest.fn().mockResolvedValue(null);
    const create = jest.fn().mockResolvedValue({ _id: new Types.ObjectId() });
    const model = { countDocuments, findOneAndDelete, create } as unknown as Model<PendingAction>;
    return { service: new PendingActionsService(model), findOneAndDelete, create };
  }

  // Còn chỗ thì không xóa hành động nào
  it('không xóa hành động cũ khi chưa đạt trần', async () => {
    const { service, findOneAndDelete, create } = build(2);

    await service.createIssueAction(USER_ID, payload);

    expect(findOneAndDelete).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
  });

  // Đủ trần thì bỏ hành động cũ nhất của chính user rồi mới tạo hành động mới
  it('xóa hành động cũ nhất của user khi đã đạt trần', async () => {
    const { service, findOneAndDelete, create } = build(3);

    await service.createIssueAction(USER_ID, payload);

    const [filter, options] = findOneAndDelete.mock.calls[0] as [
      Record<string, unknown>,
      { sort: { createdAt: number } },
    ];
    expect(String(filter.userId)).toBe(USER_ID);
    expect(filter.status).toBe('PENDING');
    expect(options.sort.createdAt).toBe(1);
    expect(create).toHaveBeenCalledTimes(1);
  });
});
