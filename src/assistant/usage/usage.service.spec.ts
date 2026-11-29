import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Model } from 'mongoose';
import { AssistantUsage } from './schemas/assistant-usage.schema';
import { UsageService } from './usage.service';

const USER_ID = '64b7f0c2a1b2c3d4e5f60718';
const DUPLICATE_KEY = Object.assign(new Error('E11000'), { code: 11000 });

// Dựng service với model giả, findOneAndUpdate chạy theo kịch bản của từng test
function buildService(limit?: string) {
  const findOneAndUpdate = jest.fn();
  const model = { findOneAndUpdate } as unknown as Model<AssistantUsage>;
  const config = { get: jest.fn().mockReturnValue(limit) } as unknown as ConfigService;
  return { service: new UsageService(model, config), findOneAndUpdate };
}

describe('UsageService.consume', () => {
  // Còn lượt thì phép cập nhật thành công và cho đi tiếp
  it('cho qua khi còn hạn mức và gửi điều kiện count < limit', async () => {
    const { service, findOneAndUpdate } = buildService('5');
    findOneAndUpdate.mockResolvedValue({});

    await expect(service.consume(USER_ID)).resolves.toBeUndefined();

    const [filter, update, options] = findOneAndUpdate.mock.calls[0] as [
      { count: { $lt: number } },
      { $inc: { count: number } },
      { upsert: boolean },
    ];
    expect(filter.count).toEqual({ $lt: 5 });
    expect(update.$inc).toEqual({ count: 1 });
    expect(options.upsert).toBe(true);
  });

  // Hết lượt: upsert đụng unique index hai lần liên tiếp thì trả 429
  it('ném 429 khi đã chạm hạn mức', async () => {
    const { service, findOneAndUpdate } = buildService('5');
    findOneAndUpdate.mockRejectedValue(DUPLICATE_KEY);

    const error: unknown = await service.consume(USER_ID).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(429);
  });

  // Hai yêu cầu cùng tạo bộ đếm đầu ngày, bên thua thử lại và vẫn được tính một lượt
  it('thử lại một lần khi thua cuộc đua tạo bộ đếm đầu ngày', async () => {
    const { service, findOneAndUpdate } = buildService('5');
    findOneAndUpdate.mockRejectedValueOnce(DUPLICATE_KEY).mockResolvedValueOnce({});

    await expect(service.consume(USER_ID)).resolves.toBeUndefined();
    expect(findOneAndUpdate).toHaveBeenCalledTimes(2);
  });

  // Lỗi không phải trùng khóa (DB hỏng) không được nuốt thành 429
  it('ném lại lỗi lạ thay vì báo hết lượt', async () => {
    const { service, findOneAndUpdate } = buildService('5');
    findOneAndUpdate.mockRejectedValue(new Error('db down'));

    await expect(service.consume(USER_ID)).rejects.toThrow('db down');
  });

  // Thiếu hoặc sai cấu hình thì dùng hạn mức mặc định
  it('dùng hạn mức mặc định khi cấu hình không hợp lệ', async () => {
    const { service, findOneAndUpdate } = buildService('abc');
    findOneAndUpdate.mockResolvedValue({});

    await service.consume(USER_ID);

    const [filter] = findOneAndUpdate.mock.calls[0] as [{ count: { $lt: number } }];
    expect(filter.count.$lt).toBe(30);
  });
});
