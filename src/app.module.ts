import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';

//modules
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from './database/database.module';
import { UsersModule } from './users/users.module';
import { AuthModule } from './auth/auth.module';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { BuildingsModule } from './buildings/buildings.module';
import { LockersModule } from './lockers/lockers.module';
import { PackagesModule } from './packages/packages.module';

import { MailModule } from './mail/mail.module';
import { NotificationsModule } from './notifications/notifications.module';
import { UploadModule } from './upload/upload.module';
import { MqttModule } from './mqtt/mqtt.module';
import { AiModule } from './ai/ai.module';
import { PaymentsModule } from './payments/payments.module';
import { ActivityLogsModule } from './activity-logs/activity-logs.module';
import { IssuesModule } from './issues/issues.module';
import { AssistantModule } from './assistant/assistant.module';

@Module({
  imports: [
    // Load cấu hình từ file .env
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
    }),
    ScheduleModule.forRoot(),
    // Giới hạn mặc định 60 request mỗi phút và 1000 mỗi giờ cho mỗi IP, chỉ có hiệu lực ở controller gắn ThrottlerGuard
    ThrottlerModule.forRoot([
      { name: 'default', ttl: 60_000, limit: 60 },
      { name: 'hourly', ttl: 3_600_000, limit: 1000 },
    ]),
    DatabaseModule,
    UsersModule,
    AuthModule,
    BuildingsModule,
    LockersModule,
    PackagesModule,
    PaymentsModule,
    MailModule,
    NotificationsModule,
    UploadModule,
    MqttModule,
    AiModule,
    ActivityLogsModule,
    IssuesModule,
    AssistantModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
