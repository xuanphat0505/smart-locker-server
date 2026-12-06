import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AntiSpoofingService } from './services/anti-spoofing.service';
import { FaceRecognitionService } from './services/face-recognition.service';
import { FaceVerificationService } from './services/face-verification.service';
import { FaceDetectorService } from './services/face-detector.service';
import { AiController } from './ai.controller';
import { Package, PackageSchema } from '../packages/schemas/package.schema';
import { Locker, LockerSchema } from '../lockers/schemas/locker.schema';
import { User, UserSchema } from '../users/schemas/user.schema';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Package.name, schema: PackageSchema },
      { name: Locker.name, schema: LockerSchema },
      { name: User.name, schema: UserSchema },
    ]),
  ],
  controllers: [AiController],
  providers: [
    AntiSpoofingService,
    FaceRecognitionService,
    FaceVerificationService,
    FaceDetectorService,
  ],
  exports: [
    AntiSpoofingService,
    FaceRecognitionService,
    FaceVerificationService,
    FaceDetectorService,
  ],
})
export class AiModule {}
