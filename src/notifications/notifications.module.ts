import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { MongooseModule } from '@nestjs/mongoose';
import { NotificationsGateway } from './notifications.gateway';
import { SocketAccessService } from './socket-access.service';
import { Locker, LockerSchema } from '../lockers/schemas/locker.schema';
import { Package, PackageSchema } from '../packages/schemas';
import { NotificationsService } from './notifications.service';
import { PushNotificationsService } from './push-notifications.service';
import { NotificationsController } from './notifications.controller';
import {
  Notification,
  NotificationSchema,
} from './schemas/notification.schema';
import { User, UserSchema } from '../users/schemas/user.schema';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Notification.name, schema: NotificationSchema },
      { name: User.name, schema: UserSchema },
      { name: Locker.name, schema: LockerSchema },
      { name: Package.name, schema: PackageSchema },
    ]),
    JwtModule.register({}),
  ],
  controllers: [NotificationsController],
  providers: [
    NotificationsGateway,
    SocketAccessService,
    NotificationsService,
    PushNotificationsService,
  ],
  exports: [
    NotificationsGateway,
    NotificationsService,
    PushNotificationsService,
  ],
})
export class NotificationsModule {}
