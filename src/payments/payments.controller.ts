import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Headers,
  UseGuards,
  Request,
  ParseIntPipe,
  Query,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { PaymentsService } from './payments.service';
import { PaymentFeeService } from './services/payment-fee.service';
import { PaymentIntentService } from './services/payment-intent.service';
import { PaymentSettlementService } from './services/payment-settlement.service';
import { SepayWebhookService } from './services/sepay-webhook.service';
import {
  CreatePaymentIntentDto,
  CreateSubscriptionIntentDto,
  SandboxConfirmPaymentDto,
  SepayWebhookDto,
} from './dto';
import { PaginationQueryDto } from '../common/dto/pagination.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../auth/enums/role.enum';
import { AuthenticatedUser } from '../auth/interfaces/auth.interface';
import {
  ApiCheckFeeDoc,
  ApiCreatePaymentIntentDoc,
  ApiCreateSubscriptionIntentDoc,
  ApiSepayWebhookDoc,
  ApiGetPaymentStatusDoc,
  ApiGetMyPaymentsDoc,
  ApiGetMyInvoicesDoc,
  ApiGetPaymentByOrderCodeDoc,
  ApiKioskPickupDoc,
  ApiGetResidentPricingDoc,
} from './swagger';

@ApiTags('Payments')
@Controller('payments')
export class PaymentsController {
  // Khởi tạo PaymentsController với các dịch vụ tra cứu, tính phí, tạo phiên, chốt đơn và webhook thanh toán
  constructor(
    private readonly paymentsService: PaymentsService,
    private readonly paymentFeeService: PaymentFeeService,
    private readonly paymentIntentService: PaymentIntentService,
    private readonly paymentSettlementService: PaymentSettlementService,
    private readonly sepayWebhookService: SepayWebhookService,
  ) {}

  // Cư dân xem biểu phí lưu kho (mốc T1/T2/T3 và mức phí từng chặng) của tòa nhà mình
  @Get('pricing-policy')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.RESIDENT)
  @ApiBearerAuth('JWT-auth')
  @ApiGetResidentPricingDoc()
  async getPricingPolicy(@Request() req: { user: AuthenticatedUser }) {
    return this.paymentFeeService.getResidentPricing(req.user.buildingId);
  }

  // Kiểm tra phí quá hạn và các mốc thời gian gia hạn của bưu kiện
  @Get('package/:packageId/fee')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiCheckFeeDoc()
  async checkFee(
    @Param('packageId') packageId: string,
    @Request() req: { user: AuthenticatedUser },
  ) {
    return this.paymentFeeService.checkFeeForUser(packageId, req.user);
  }

  // Khởi tạo phiên giao dịch thanh toán SePay nộp phí quá hạn hoặc gia hạn lưu kho
  @Post('create-intent')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiCreatePaymentIntentDoc()
  async createPaymentIntent(
    @Body() dto: CreatePaymentIntentDto,
    @Request() req: { user: AuthenticatedUser },
  ) {
    return this.paymentIntentService.createPaymentIntent(dto, req.user.userId);
  }

  // Khởi tạo phiên giao dịch thanh toán SePay đăng ký hoặc gia hạn gói tháng VIP 30k
  @Post('subscription/create-intent')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiCreateSubscriptionIntentDoc()
  async createSubscriptionIntent(
    @Body() dto: CreateSubscriptionIntentDto,
    @Request() req: { user: AuthenticatedUser },
  ) {
    return this.paymentIntentService.createSubscriptionIntent(dto, req.user.userId);
  }

  // Tiếp nhận thông báo webhook từ cổng thanh toán SePay để tự động gạch nợ và xử lý
  @Post('webhook/sepay')
  @ApiSepayWebhookDoc()
  async handleSepayWebhook(
    @Body() dto: SepayWebhookDto,
    @Headers('authorization') authHeader?: string,
    @Headers('x-secret-key') xSecretKey?: string,
  ) {
    return this.sepayWebhookService.handleSepayWebhook(dto, authHeader, xSecretKey);
  }

  // Tra cứu nhanh trạng thái giao dịch thanh toán phục vụ Client Auto-Polling
  @Get('status/:orderCode')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiGetPaymentStatusDoc()
  async getPaymentStatus(
    @Param('orderCode', ParseIntPipe) orderCode: number,
    @Request() req: { user: AuthenticatedUser },
  ) {
    return this.paymentsService.getPaymentStatus(orderCode, req.user);
  }

  // ESP32 gọi sau khi polling xác nhận thanh toán thành công - kích hoạt mở chốt điện và hoàn tất nhận hàng
  @Post('kiosk-pickup')
  @ApiKioskPickupDoc()
  async kioskPickup(
    @Body() dto: SandboxConfirmPaymentDto,
    @Headers('x-api-key') apiKey?: string,
    @Headers('x-locker-code') lockerCode?: string,
  ) {
    return this.paymentSettlementService.completeKioskPickupForDevice(
      dto.orderCode,
      apiKey,
      lockerCode,
    );
  }

  // Lấy danh sách lịch sử các giao dịch thanh toán của cư dân đang đăng nhập
  @Get('my-payments')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.RESIDENT)
  @ApiBearerAuth('JWT-auth')
  @ApiGetMyPaymentsDoc()
  async getMyPayments(@Request() req: { user: AuthenticatedUser }) {
    return this.paymentsService.getMyPayments(req.user.userId);
  }

  // Lấy hóa đơn theo kiện hàng của cư dân đang đăng nhập (phí đang nợ, đã trả, đã nhận chờ đủ)
  @Get('my-invoices')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.RESIDENT)
  @ApiBearerAuth('JWT-auth')
  @ApiGetMyInvoicesDoc()
  async getMyInvoices(
    @Request() req: { user: AuthenticatedUser },
    @Query() query: PaginationQueryDto,
  ) {
    return this.paymentsService.getMyInvoices(req.user.userId, query);
  }

  // Tra cứu chi tiết trạng thái giao dịch thanh toán theo mã orderCode duy nhất
  @Get('order/:orderCode')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiGetPaymentByOrderCodeDoc()
  async getPaymentByOrderCode(
    @Param('orderCode', ParseIntPipe) orderCode: number,
    @Request() req: { user: AuthenticatedUser },
  ) {
    return this.paymentsService.getPaymentByOrderCode(orderCode, req.user);
  }
}
