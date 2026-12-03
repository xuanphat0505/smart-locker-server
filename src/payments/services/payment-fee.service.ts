import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Package } from '../../packages/schemas/package.schema';
import { Building } from '../../buildings/schemas/building.schema';
import { User } from '../../users/schemas/user.schema';
import { AuthenticatedUser } from '../../auth/interfaces/auth.interface';
import {
  buildPricingTiers,
  calculateStorageFee,
  mergePricingPolicy,
} from '../utils/storage-pricing.util';
import { isSubscriptionActive } from '../utils/subscription.util';
import { assertPaymentAccess } from '../utils/payment-access.util';

// Dịch vụ tính phí lưu kho của bưu kiện và tra cứu biểu phí của tòa nhà
@Injectable()
export class PaymentFeeService {
  constructor(
    @InjectModel(Package.name)
    private readonly packageModel: Model<Package>,
    @InjectModel(Building.name)
    private readonly buildingModel: Model<Building>,
  ) {}

  // Tính phí lưu kho theo biểu phí của tòa nhà, người có gói tháng được miễn phí lâu hơn và phụ thu nhẹ hơn
  calculateFee(pkg: Package, building: Building, hasActiveSubscription: boolean) {
    const policy = mergePricingPolicy(building?.pricingPolicy);

    const result = calculateStorageFee({
      droppedOffAt: pkg.droppedOffAt,
      paidUntil: pkg.paidUntil,
      totalFeePaid: pkg.totalFeePaid,
      now: Date.now(),
      policy,
      hasActiveSubscription,
    });

    return { ...result, buildingName: building?.name, policy };
  }

  // Lấy biểu phí lưu kho của tòa nhà để cư dân xem, không kèm thông tin tài khoản ngân hàng
  async getResidentPricing(buildingId?: string) {
    if (!buildingId || !Types.ObjectId.isValid(buildingId)) {
      throw new BadRequestException('Tài khoản chưa được liên kết với Tòa nhà nào');
    }

    const building = await this.buildingModel
      .findById(buildingId)
      .select('name pricingPolicy')
      .lean()
      .exec();

    if (!building) {
      throw new NotFoundException('Không tìm thấy thông tin tòa nhà');
    }

    const policy = mergePricingPolicy(building.pricingPolicy);

    return {
      buildingId: String(building._id),
      buildingName: building.name,
      policy,
      tiers: buildPricingTiers(policy),
    };
  }

  // Kiểm tra phí của bưu kiện sau khi xác nhận người gọi là chủ đơn, Ban Quản Lý tòa nhà hoặc System Admin
  async checkFeeForUser(packageId: string, user: AuthenticatedUser) {
    if (!Types.ObjectId.isValid(packageId)) {
      throw new BadRequestException('Mã bưu kiện không hợp lệ');
    }

    const pkg = await this.packageModel.findById(packageId).select('residentId buildingId').lean();

    if (!pkg) {
      throw new NotFoundException('Không tìm thấy bưu kiện');
    }

    assertPaymentAccess(user, pkg.residentId, pkg.buildingId);
    return this.checkFee(packageId);
  }

  // Kiểm tra phí dịch vụ và hạn nhận hàng của bưu kiện theo biểu phí 4 chặng
  async checkFee(packageId: string) {
    if (!Types.ObjectId.isValid(packageId)) {
      throw new BadRequestException('Mã bưu kiện không hợp lệ');
    }

    const pkg = await this.packageModel
      .findById(packageId)
      .populate('buildingId', 'name code bankAccount pricingPolicy')
      .populate('residentId', 'subscriptionStatus subscriptionExpiresAt');

    if (!pkg) {
      throw new NotFoundException('Không tìm thấy bưu kiện');
    }

    const building = pkg.buildingId as unknown as Building;
    const resident = pkg.residentId as unknown as User;

    return this.calculateFee(pkg, building, isSubscriptionActive(resident));
  }
}
