import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Payment, PaymentSchema } from './schemas/payment.schema';
import { Package, PackageSchema } from '../packages/schemas/package.schema';
import { Building, BuildingSchema } from '../buildings/schemas/building.schema';
import { Locker, LockerSchema } from '../lockers/schemas/locker.schema';
import { Box, BoxSchema } from '../lockers/schemas/box.schema';
import { User, UserSchema } from '../users/schemas/user.schema';
import { MqttModule } from '../mqtt/mqtt.module';
import { ActivityLogsModule } from '../activity-logs/activity-logs.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { EInvoiceModule } from '../einvoice/einvoice.module';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { PaymentFeeService } from './services/payment-fee.service';
import { PaymentIntentService } from './services/payment-intent.service';
import { PaymentSettlementService } from './services/payment-settlement.service';
import { SepayWebhookService } from './services/sepay-webhook.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Payment.name, schema: PaymentSchema },
      { name: Package.name, schema: PackageSchema },
      { name: Building.name, schema: BuildingSchema },
      { name: Locker.name, schema: LockerSchema },
      { name: Box.name, schema: BoxSchema },
      { name: User.name, schema: UserSchema },
    ]),
    MqttModule,
    ActivityLogsModule,
    NotificationsModule,
    EInvoiceModule,
  ],
  controllers: [PaymentsController],
  providers: [
    PaymentsService,
    PaymentFeeService,
    PaymentIntentService,
    PaymentSettlementService,
    SepayWebhookService,
  ],
  exports: [PaymentFeeService, PaymentIntentService, MongooseModule],
})
export class PaymentsModule {}
