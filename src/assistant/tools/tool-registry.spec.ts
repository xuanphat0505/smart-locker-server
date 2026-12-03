// Thay service thật bằng lớp rỗng để Jest không phải nạp chuỗi phụ thuộc ESM (firebase-admin, schedule), hành vi đã giả lập bằng jest.fn
jest.mock('../../packages/packages.service', () => ({ PackagesService: class {} }));
jest.mock('../../issues/issues.service', () => ({ IssuesService: class {} }));
jest.mock('../../payments/payments.service', () => ({ PaymentsService: class {} }));
jest.mock('../../users/users.service', () => ({ UsersService: class {} }));

import { ForbiddenException } from '@nestjs/common';
import { PackagesService } from '../../packages/packages.service';
import { PendingActionsService } from '../actions/pending-actions.service';
import { CreateIssueTool } from './create-issue.tool';
import { GetMyPackagesTool } from './get-my-packages.tool';
import { GetPackageDetailTool } from './get-package-detail.tool';
import { GetMyIssuesTool } from './get-my-issues.tool';
import { GetIssueDetailTool } from './get-issue-detail.tool';
import { GetStoragePricingTool } from './get-storage-pricing.tool';
import { GetPackageFeeTool } from './get-package-fee.tool';
import { GetMyAccountTool } from './get-my-account.tool';
import { IssuesService } from '../../issues/issues.service';
import { PaymentsService } from '../../payments/payments.service';
import { UsersService } from '../../users/users.service';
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

// Phiếu giả có cả thông tin người báo và tên nhân viên xử lý để kiểm tra chúng không lọt ra ngoài
const ISSUE = {
  _id: 'i1',
  ticketCode: 'TK-0001',
  title: 'Ngăn 4 không mở',
  description: 'Nhập đúng mã nhưng cửa không bật',
  category: 'LOCKER',
  status: 'IN_PROGRESS',
  lockerId: { code: 'LK-S101', name: 'Tủ sảnh' },
  reporter: { name: 'Nguyễn Văn A', phone: '0922222222' },
  assignee: { name: 'Staff Hidden' },
  createdAt: new Date('2026-11-25T08:00:00Z'),
  timeline: [
    {
      at: new Date('2026-11-25T09:00:00Z'),
      actorName: 'Staff Hidden',
      note: 'Đã tiếp nhận',
      toStatus: 'IN_PROGRESS',
    },
  ],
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

  const findMine = jest.fn().mockResolvedValue({
    total: 1,
    data: [ISSUE],
  });
  const findMineOne = jest.fn().mockResolvedValue(ISSUE);
  const issues = { findMine, findMineOne } as unknown as IssuesService;

  const getResidentPricing = jest.fn().mockResolvedValue({
    buildingName: 'Tòa A',
    policy: { monthlySubscriptionFee: 30000, maxOverdueFeeCap: 25000, perUseFee: 0 },
    tiers: [{ tier: 'FREE', fromHours: 0, toHours: 12, subscriberFee: 0, retailFee: 0 }],
  });
  const checkFeeForUser = jest.fn().mockResolvedValue({
    isOverdue: true,
    feeDue: 10000,
    baseFee: 0,
    overdueFee: 10000,
    totalFeePaid: 0,
    hoursElapsed: 14,
    freeUntilHours: 12,
    currentTier: 'TIER_1',
    isPendingRetrieval: false,
    canExtend: true,
    buildingName: 'Tòa A',
    policy: { monthlySubscriptionFee: 30000 },
  });
  const payments = { getResidentPricing, checkFeeForUser } as unknown as PaymentsService;

  const getProfile = jest.fn().mockResolvedValue({
    name: 'Nguyễn Văn A',
    phone: '0911111111',
    email: 'secret@mail.com',
    buildingName: 'Tòa A',
    apartment: 'A-1203',
    assignedLocker: {
      id: 'l1',
      name: 'Tủ sảnh',
      code: 'LK-S101',
      status: 'ACTIVE',
      locationDescription: 'Tầng 1',
    },
    subscriptionStatus: 'ACTIVE',
    subscriptionExpiresAt: new Date(Date.now() + 86_400_000),
    buildingHotline: '1900',
    buildingEmail: 'bql@a.vn',
  });
  const users = { getProfile } as unknown as UsersService;

  const registry = new ToolRegistry(
    new GetMyPackagesTool(packages),
    new GetPackageDetailTool(packages),
    new CreateIssueTool(actions),
    new GetMyIssuesTool(issues),
    new GetIssueDetailTool(issues),
    new GetStoragePricingTool(payments),
    new GetPackageFeeTool(payments),
    new GetMyAccountTool(users),
  );
  return {
    registry,
    getMyPackages,
    getPackageById,
    createIssueAction,
    findMine,
    findMineOne,
    getResidentPricing,
    checkFeeForUser,
    getProfile,
  };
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
  it('sinh JSON Schema cho mọi tool', () => {
    const { registry } = buildRegistry();

    const definitions = registry.definitions();

    expect(definitions.map((tool) => tool.name)).toEqual([
      'getMyPackages',
      'getPackageDetail',
      'createIssue',
      'getMyIssues',
      'getIssueDetail',
      'getStoragePricing',
      'getPackageFee',
      'getMyAccount',
    ]);
    for (const tool of definitions) {
      expect(tool.parameters).toMatchObject({ type: 'object' });
      expect(tool.parameters).not.toHaveProperty('$schema');
    }
  });

  // Tool phiếu sự cố luôn lấy người dùng từ JWT và không để lộ người báo hay tên nhân viên xử lý
  it('tool phiếu sự cố không lộ thông tin người báo và nhân viên', async () => {
    const { registry, findMine, findMineOne } = buildRegistry();

    const list = await registry.execute(
      { id: 'c1', name: 'getMyIssues', arguments: '{"userId":"victim-9","limit":3}' },
      CONTEXT,
    );
    const detail = await registry.execute(
      { id: 'c2', name: 'getIssueDetail', arguments: '{"issueId":"507f1f77bcf86cd799439011"}' },
      CONTEXT,
    );

    expect(findMine).toHaveBeenCalledWith(USER, expect.objectContaining({ limit: 3 }));
    expect(findMineOne).toHaveBeenCalledWith('507f1f77bcf86cd799439011', USER);
    const everything = JSON.stringify([list, detail]);
    expect(everything).toContain('TK-0001');
    expect(everything).toContain('Đã tiếp nhận');
    for (const secret of ['victim-9', '0922222222', 'Staff Hidden']) {
      expect(everything).not.toContain(secret);
    }
  });

  // Tool phí chỉ trả các con số cần thiết và truyền đúng user từ JWT cho service kiểm tra chủ kiện
  it('tool phí trả số liệu rút gọn theo user trong JWT', async () => {
    const { registry, getResidentPricing, checkFeeForUser } = buildRegistry();

    const pricing = await registry.execute(
      { id: 'c1', name: 'getStoragePricing', arguments: '{}' },
      { user: { ...USER, buildingId: 'b1' } },
    );
    const fee = await registry.execute(
      { id: 'c2', name: 'getPackageFee', arguments: '{"packageId":"507f1f77bcf86cd799439011"}' },
      CONTEXT,
    );

    expect(getResidentPricing).toHaveBeenCalledWith('b1');
    expect(checkFeeForUser).toHaveBeenCalledWith('507f1f77bcf86cd799439011', USER);
    expect(pricing.output).toMatchObject({ buildingName: 'Tòa A', monthlySubscriptionFee: 30000 });
    expect(fee.output).toMatchObject({ feeDue: 10000, currentTier: 'TIER_1' });
    expect(JSON.stringify(fee.output)).not.toContain('policy');
  });

  // Tool tài khoản chỉ đưa thông tin tòa nhà, tủ, gói tháng và liên hệ, không đưa tên, số điện thoại hay email cá nhân
  it('tool tài khoản không lộ thông tin cá nhân', async () => {
    const { registry, getProfile } = buildRegistry();

    const result = await registry.execute(
      { id: 'c1', name: 'getMyAccount', arguments: '{}' },
      CONTEXT,
    );

    expect(getProfile).toHaveBeenCalledWith('user-1');
    expect(result.output).toMatchObject({
      apartment: 'A-1203',
      subscriptionActive: true,
      buildingHotline: '1900',
    });
    const text = JSON.stringify(result.output);
    for (const secret of ['Nguyễn Văn A', '0911111111', 'secret@mail.com']) {
      expect(text).not.toContain(secret);
    }
  });
});
