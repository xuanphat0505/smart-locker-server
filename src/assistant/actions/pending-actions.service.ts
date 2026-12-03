import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { CreateIssueActionPayload, PendingAction } from './schemas/pending-action.schema';
import { ASSISTANT_ACTION_TTL_MS, ASSISTANT_MAX_PENDING_ACTIONS } from '../assistant.constants';

@Injectable()
export class PendingActionsService {
  constructor(
    @InjectModel(PendingAction.name)
    private readonly actionModel: Model<PendingAction>,
  ) {}

  // Lưu một hành động tạo phiếu đang chờ người dùng xác nhận và trả về mã để app gửi lại khi bấm xác nhận
  async createIssueAction(userId: string, payload: CreateIssueActionPayload): Promise<string> {
    const owner = new Types.ObjectId(userId);
    await this.trimPendingActions(owner);

    const action = await this.actionModel.create({
      userId: owner,
      type: 'CREATE_ISSUE',
      payload,
      status: 'PENDING',
      expireAt: new Date(Date.now() + ASSISTANT_ACTION_TTL_MS),
    });
    return String(action._id);
  }

  // Giữ số hành động chờ còn hạn của một người dùng dưới trần, đầy thì bỏ hành động cũ nhất để chừa chỗ cho hành động mới
  private async trimPendingActions(owner: Types.ObjectId): Promise<void> {
    const filter = { userId: owner, status: 'PENDING', expireAt: { $gt: new Date() } };
    const pending = await this.actionModel.countDocuments(filter);
    if (pending >= ASSISTANT_MAX_PENDING_ACTIONS) {
      await this.actionModel.findOneAndDelete(filter, { sort: { createdAt: 1 } });
    }
  }

  // Giành quyền thực hiện hành động bằng một phép cập nhật nguyên tử, chỉ đúng chủ, còn hạn và chưa dùng mới thắng
  async claim(actionId: string, userId: string): Promise<CreateIssueActionPayload> {
    if (!Types.ObjectId.isValid(actionId)) {
      throw new NotFoundException('Hành động không tồn tại hoặc đã hết hạn');
    }

    const action = await this.actionModel.findOneAndUpdate(
      {
        _id: new Types.ObjectId(actionId),
        userId: new Types.ObjectId(userId),
        status: 'PENDING',
        expireAt: { $gt: new Date() },
      },
      { $set: { status: 'CONFIRMED' } },
      { new: true },
    );
    if (!action) {
      throw new NotFoundException('Hành động không tồn tại hoặc đã hết hạn');
    }
    return action.payload;
  }

  // Trả hành động về trạng thái chờ khi thực hiện thất bại để người dùng có thể bấm xác nhận lại
  async release(actionId: string): Promise<void> {
    await this.actionModel.updateOne(
      { _id: new Types.ObjectId(actionId) },
      { $set: { status: 'PENDING' } },
    );
  }
}
