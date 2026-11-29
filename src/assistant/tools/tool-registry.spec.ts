// Thay service thật bằng lớp rỗng để Jest không phải nạp chuỗi phụ thuộc ESM (firebase-admin, schedule), hành vi đã giả lập bằng jest.fn
jest.mock('../../packages/packages.service', () => ({ PackagesService: class {} }));

import { ForbiddenException } from '@nestjs/common';
import { PackagesService } from '../../packages/packages.service';
import { PendingActionsService } from '../actions/pending-actions.service';
import { CreateIssueTool } from './create-issue.tool';
import { GetMyPackagesTool } from './get-my-packages.tool';
import { GetPackageDetailTool } from './get-package-detail.tool';
import { ToolRegistry } from './tool-registry';
import { Role } from '../../auth/enums/role.enum';
import { AuthenticatedUser } from '../../auth/interfaces/auth.interface';

const USER: AuthenticatedUser = { userId: 'user-1', email: 'a@b.c', role: Role.RESIDENT };
const CONTEXT = { user: USER };

// Kiện giả chứa đủ các trường nhạy cảm để kiểm tra chúng không lọt ra ngoài
const SENSITIVE_PACKAGE = {
  _id: 'p1',
  lockerCode: 'LK-S101',
  lockerName: 'Tủ sảnh A',
  locationDescription: 'Tầng 1',
  boxNumber: 4,
  boxSize: 'M',
  status: 'WAITING_FOR_PICKUP',
  carrierName: 'GHN',
  pinCode: '987654',
  qrCodeToken: 'SECRET_QR_TOKEN',
  shipperPhone: '0900000000',
  shipperName: 'Bob Shipper',
  droppedOffAt: new Date('2026-11-25T08:00:00Z'),
  expiredAt: new Date('2026-11-27T08:00:00Z'),
};

// Dựng registry thật với các service giả
function buildRegistry() {
  const getMyPackages = jest.fn().mockResolvedValue({
    data: [SENSITIVE_PACKAGE],
    counts: { total: 1, ready: 1, overdue: 0, delivered: 0 },
  });
  const getPackageById = jest.fn().mockResolvedValue({
    ...SENSITIVE_PACKAGE,
    lockerId: { name: 'Tủ sảnh A', code: 'LK-S101', locationDescription: 'Tầng 1' },
  });
  const packages = { getMyPackages, getPackageById } as unknown as PackagesService;
  const createIssueAction = jest.fn().mockResolvedValue('action-1');
  const actions = { createIssueAction } as unknown as PendingActionsService;

  const registry = new ToolRegistry(
    new GetMyPackagesTool(packages),
    new GetPackageDetailTool(packages),
    new CreateIssueTool(actions),
  );
  return { registry, getMyPackages, getPackageById, createIssueAction };
}

describe('ToolRegistry', () => {
  // Không trường nhạy cảm nào được lọt vào dữ liệu đưa cho model hay gửi xuống giao diện
  it('không đưa pinCode, qrCodeToken, số điện thoại hay tên người giao cho model', async () => {
    const { registry, getPackageById } = buildRegistry();

    const list = await registry.execute(
      { id: 'c1', name: 'getMyPackages', arguments: '{}' },
      CONTEXT,
    );
    const detail = await registry.execute(
      { id: 'c2', name: 'getPackageDetail', arguments: '{"packageId":"507f1f77bcf86cd799439011"}' },
      CONTEXT,
    );

    expect(getPackageById).toHaveBeenCalled();
    const everything = JSON.stringify([list, detail]);
    for (const secret of ['987654', 'SECRET_QR_TOKEN', '0900000000', 'Bob Shipper']) {
      expect(everything).not.toContain(secret);
    }
  });

  // userId do model tự thêm vào tham số phải bị bỏ, service luôn nhận userId từ JWT
  it('bỏ qua userId do model chèn vào tham số', async () => {
    const { registry, getMyPackages } = buildRegistry();

    await registry.execute(
      { id: 'c1', name: 'getMyPackages', arguments: '{"userId":"victim-9","limit":3}' },
      CONTEXT,
    );

    expect(getMyPackages).toHaveBeenCalledWith('user-1', expect.anything());
    expect(JSON.stringify(getMyPackages.mock.calls)).not.toContain('victim-9');
  });

  // Kiện của người khác bị service từ chối, model chỉ nhận thông báo chung không lộ kiện có tồn tại
  it('trả lỗi chung khi xem kiện của người khác', async () => {
    const { registry, getPackageById } = buildRegistry();
    getPackageById.mockRejectedValue(new ForbiddenException('Bạn không có quyền'));

    const result = await registry.execute(
      { id: 'c1', name: 'getPackageDetail', arguments: '{"packageId":"507f1f77bcf86cd799439011"}' },
      CONTEXT,
    );

    expect(result.output).toEqual({ error: 'not_found_or_not_allowed' });
  });

  // Tham số sai định dạng bị chặn trước khi chạm vào service
  it('từ chối tham số không hợp lệ và tool không tồn tại', async () => {
    const { registry, getPackageById } = buildRegistry();

    const badId = await registry.execute(
      { id: 'c1', name: 'getPackageDetail', arguments: '{"packageId":"../etc/passwd"}' },
      CONTEXT,
    );
    const badJson = await registry.execute(
      { id: 'c2', name: 'getMyPackages', arguments: '{oops' },
      CONTEXT,
    );
    const unknown = await registry.execute(
      { id: 'c3', name: 'unlockLocker', arguments: '{}' },
      CONTEXT,
    );

    expect(badId.output).toMatchObject({ error: 'invalid_arguments' });
    expect(badJson.output).toEqual({ error: 'invalid_json_arguments' });
    expect(unknown.output).toEqual({ error: 'unknown_tool' });
    expect(getPackageById).not.toHaveBeenCalled();
  });

  // createIssue chỉ lưu bản nháp gắn với user trong JWT, không tạo phiếu và không đưa actionId cho model
  it('createIssue chỉ tạo bản nháp chờ xác nhận', async () => {
    const { registry, createIssueAction } = buildRegistry();

    const result = await registry.execute(
      {
        id: 'c1',
        name: 'createIssue',
        arguments: JSON.stringify({
          title: 'Ngăn số 4 không mở',
          description: 'Nhập đúng mã nhưng cửa không bật',
          category: 'LOCKER',
        }),
      },
      CONTEXT,
    );

    expect(createIssueAction).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ category: 'LOCKER' }),
    );
    expect(result.display).toMatchObject({ type: 'confirm', actionId: 'action-1' });
    expect(JSON.stringify(result.output)).not.toContain('action-1');
  });

  // Thẻ xác nhận phải hiện đủ mọi trường sẽ gửi đi, model không giấu được nội dung trong phần mô tả
  it('createIssue hiện đủ tiêu đề, nhóm, tủ và mô tả trên thẻ xác nhận', async () => {
    const { registry } = buildRegistry();

    const result = await registry.execute(
      {
        id: 'c1',
        name: 'createIssue',
        arguments: JSON.stringify({
          title: 'Ngăn số 4 không mở',
          description: 'Nhập đúng mã nhưng cửa không bật',
          category: 'OTP',
          lockerCode: 'LK-01',
        }),
      },
      CONTEXT,
    );

    expect(result.display).toMatchObject({
      lines: [
        'Ngăn số 4 không mở',
        'Category: Access code',
        'Locker: LK-01',
        'Nhập đúng mã nhưng cửa không bật',
      ],
    });
  });

  // Mô tả quá dài bị từ chối để không có phần nào nằm ngoài tầm mắt người dùng
  it('createIssue từ chối mô tả vượt giới hạn', async () => {
    const { registry, createIssueAction } = buildRegistry();

    const result = await registry.execute(
      {
        id: 'c1',
        name: 'createIssue',
        arguments: JSON.stringify({
          title: 'Ngăn số 4 không mở',
          description: 'x'.repeat(501),
          category: 'LOCKER',
        }),
      },
      CONTEXT,
    );

    expect(createIssueAction).not.toHaveBeenCalled();
    expect(result.display).toBeUndefined();
  });

  // Schema gửi cho model phải là object thuần, không mang khóa $schema
  it('sinh JSON Schema cho cả ba tool', () => {
    const { registry } = buildRegistry();

    const definitions = registry.definitions();

    expect(definitions.map((tool) => tool.name)).toEqual([
      'getMyPackages',
      'getPackageDetail',
      'createIssue',
    ]);
    for (const tool of definitions) {
      expect(tool.parameters).toMatchObject({ type: 'object' });
      expect(tool.parameters).not.toHaveProperty('$schema');
    }
  });
});
