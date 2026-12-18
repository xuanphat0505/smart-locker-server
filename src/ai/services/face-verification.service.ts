import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
  Logger,
} from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Package } from '../../packages/schemas/package.schema';
import { Locker } from '../../lockers/schemas/locker.schema';
import { User } from '../../users/schemas/user.schema';
import { PICKUPABLE_STATUSES } from '../../packages/utils/package-status.util';
import { AntiSpoofingService } from './anti-spoofing.service';
import { FaceRecognitionService } from './face-recognition.service';
import { FaceDetectorService } from './face-detector.service';
import {
  FaceIdentificationResult,
  EnrollFaceResult,
  ProcessEnrollmentResult,
  CheckFaceMatchResult,
  FaceDetectionMetadata,
} from '../interfaces/face-verification.interface';
import { normalizeCode } from '../../common/utils/text.util';

// Ngưỡng độ tương đồng Cosine Similarity chấp nhận trùng khớp cho vector 512 chiều ArcFace sau khi crop khuôn mặt
const FACE_MATCH_THRESHOLD = 0.48;

@Injectable()
export class FaceVerificationService {
  private readonly logger = new Logger(FaceVerificationService.name);

  constructor(
    @InjectModel(Package.name)
    private readonly packageModel: Model<Package>,
    @InjectModel(Locker.name)
    private readonly lockerModel: Model<Locker>,
    @InjectModel(User.name)
    private readonly userModel: Model<User>,
    private readonly antiSpoofingService: AntiSpoofingService,
    private readonly faceRecognitionService: FaceRecognitionService,
    private readonly faceDetectorService: FaceDetectorService,
  ) {}

  // Tính toán vector trung bình và chuẩn hóa chuẩn L2 từ danh sách các vector đặc trưng khuôn mặt đa góc
  private calculateMeanNormalizedEmbedding(embeddings: number[][]): number[] {
    if (embeddings.length === 0) {
      return [];
    }
    if (embeddings.length === 1) {
      return embeddings[0];
    }

    const dimension = embeddings[0].length;
    const meanEmbedding = new Array(dimension).fill(0);

    for (const vec of embeddings) {
      for (let i = 0; i < dimension; i++) {
        meanEmbedding[i] += vec[i];
      }
    }

    let norm = 0;
    for (let i = 0; i < dimension; i++) {
      meanEmbedding[i] /= embeddings.length;
      norm += meanEmbedding[i] * meanEmbedding[i];
    }

    norm = Math.sqrt(norm) || 1;
    return meanEmbedding.map((val) => val / norm);
  }

  // Kiểm tra độ chân thực chống giả mạo và trích xuất vector đặc trưng từ ảnh chụp khuôn mặt khi đăng ký
  async processEnrollmentBuffers(
    imageBuffers: Buffer[],
    identifier?: string,
  ): Promise<ProcessEnrollmentResult> {
    if (!imageBuffers || imageBuffers.length === 0) {
      throw new BadRequestException('Vui lòng cung cấp ít nhất một ảnh chụp khuôn mặt hợp lệ');
    }

    const primaryBuffer = imageBuffers[0];
    const detectedFace = await this.faceDetectorService.detectFace(primaryBuffer);
    if (!detectedFace) {
      throw new BadRequestException(
        'Không tìm thấy khuôn mặt rõ nét trong ảnh. Vui lòng chụp lại ảnh khuôn mặt chính diện',
      );
    }

    const livenessResult = await this.antiSpoofingService.checkLiveness(primaryBuffer, {
      faceBox: detectedFace,
    });
    if (!livenessResult.isReal) {
      throw new BadRequestException(
        `Ảnh khuôn mặt không đạt chuẩn chân thực (Điểm thật: ${(livenessResult.livenessScore * 100).toFixed(1)}%). Vui lòng chụp lại ảnh người thật rõ nét`,
      );
    }

    const finalEmbedding = await this.faceRecognitionService.extractEmbedding(primaryBuffer);

    return {
      embedding: finalEmbedding,
      livenessScore: Math.round(livenessResult.livenessScore * 10000) / 10000,
      enrolledPosesCount: 1,
    };
  }

  // Đăng ký hoặc cập nhật dữ liệu sinh trắc học khuôn mặt chính diện cho cư dân
  async enrollFace(userId: string, imageBuffers: Buffer | Buffer[]): Promise<EnrollFaceResult> {
    const user = await this.userModel.findById(userId);
    if (!user) {
      throw new NotFoundException('Không tìm thấy thông tin người dùng');
    }

    const buffers = Array.isArray(imageBuffers) ? imageBuffers : [imageBuffers];
    const processed = await this.processEnrollmentBuffers(buffers, userId);

    const enrolledAt = new Date();
    user.faceAuth = {
      enabled: true,
      embedding: processed.embedding,
      enrolledAt,
    };

    await user.save();
    this.logger.log(`Cư dân ${user.name} (${user.phone}) đã đăng ký Face ID thành công`);

    return {
      success: true,
      livenessScore: processed.livenessScore,
      enrolledAt,
      enrolledPosesCount: 1,
    };
  }

  // Lưu ảnh nhận được từ camera trạm tủ phục vụ gỡ lỗi, mã trạm được làm sạch trước khi đưa vào tên file
  private saveDebugCapture(lockerCode: string, imageBuffer: Buffer): void {
    try {
      const safeLockerCode = lockerCode.replace(/[^A-Za-z0-9_-]/g, '_');
      const debugDir = path.join(process.cwd(), 'uploads/debug');
      const historyDir = path.join(debugDir, 'captures');
      fs.mkdirSync(historyDir, { recursive: true });

      const latestCapturePath = path.join(debugDir, 'latest_cam_capture.jpg');
      fs.writeFileSync(latestCapturePath, imageBuffer);

      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.writeFileSync(
        path.join(historyDir, `capture_${safeLockerCode}_${timestamp}.jpg`),
        imageBuffer,
      );

      this.logger.log(
        `[CAMERA_IN] Đã nhận ảnh từ trạm ${safeLockerCode} (${imageBuffer.length} bytes) -> Đã lưu tại: ${latestCapturePath}`,
      );
    } catch (saveErr) {
      this.logger.warn(`Không thể lưu ảnh debug camera: ${saveErr}`);
    }
  }

  // Nhận diện cư dân trước camera trạm tủ rồi trả về mọi kiện của cư dân đó đang chờ nhận tại trạm, không mở tủ
  async identifyResidentAtLocker(
    lockerCode: string,
    imageBuffer: Buffer,
  ): Promise<FaceIdentificationResult> {
    const startTime = Date.now();

    // Chỉ lưu ảnh camera để gỡ lỗi khi bật SAVE_FACE_DEBUG_IMAGES, vì đây là dữ liệu sinh trắc học của cả người ngoài
    if (process.env.SAVE_FACE_DEBUG_IMAGES === 'true') {
      this.saveDebugCapture(lockerCode, imageBuffer);
    }

    // Buoc 1: Phat hien khuon mat bang YuNet va kiem tra chong gia mao MiniFASNet
    const detectedFace = await this.faceDetectorService.detectFace(imageBuffer);
    if (!detectedFace) {
      this.logger.warn(
        `Tu choi xac thuc tai tram ${lockerCode}: Khong tim thay khuon mat trong anh camera`,
      );
      throw new BadRequestException(
        'Khong phat hien khuon mat trong anh chup. Vui long dung truoc camera',
      );
    }

    const livenessResult = await this.antiSpoofingService.checkLiveness(imageBuffer, {
      faceBox: detectedFace,
    });

    this.logger.log(
      `[ANTI_SPOOFING] Trạm ${lockerCode} -> Điểm Liveness: ${(livenessResult.livenessScore * 100).toFixed(1)}% | Spoof: ${(livenessResult.spoofScore * 100).toFixed(1)}% | Kết luận: ${livenessResult.verdict} (Inference: ${livenessResult.inferenceTimeMs}ms)`,
    );

    if (!livenessResult.isReal) {
      this.logger.warn(
        `Tu choi xac thuc tai tram ${lockerCode}: Phat hien mat gia hoac khong ro net (Liveness: ${(livenessResult.livenessScore * 100).toFixed(1)}%)`,
      );
      throw new ForbiddenException('Phat hien khuon mat khong hop le hoac gia mao man hinh/anh in');
    }

    // Trich xuat vector dac trung khuon mat tu anh camera
    const inputEmbedding = await this.faceRecognitionService.extractEmbedding(imageBuffer);

    // Tim kiem tram tu theo ma code
    const locker = await this.lockerModel.findOne({
      code: normalizeCode(lockerCode),
    });
    if (!locker) {
      throw new NotFoundException(`Tram tu voi ma ${lockerCode} khong ton tai trong he thong`);
    }

    // Buoc 4: Lay danh sach cac buu kien dang cho cu dan den lay tai tram tu nay (bao gom ca buu kien qua han)
    const activePackages = await this.packageModel
      .find({
        lockerId: locker._id,
        status: { $in: PICKUPABLE_STATUSES },
      })
      .populate({
        path: 'residentId',
        select: '+faceAuth.embedding faceAuth.enabled name phone apartment avatar',
      });

    if (activePackages.length === 0) {
      throw new NotFoundException('Hien khong co buu kien nao dang cho nhan tai tram tu nay');
    }

    // Buoc 5: Thuat toan so khop pham vi cuc bo 1:N giua anh camera va cu dan co don hang
    let bestMatch: {
      resident: User & { _id: Types.ObjectId };
      score: number;
    } | null = null;

    for (const pkg of activePackages) {
      const resident = pkg.residentId as unknown as User & { _id: Types.ObjectId };
      if (
        !resident ||
        !resident.faceAuth?.enabled ||
        !resident.faceAuth?.embedding ||
        resident.faceAuth.embedding.length === 0
      ) {
        continue;
      }

      const similarity = this.faceRecognitionService.calculateCosineSimilarity(
        inputEmbedding,
        resident.faceAuth.embedding,
      );

      if (similarity >= FACE_MATCH_THRESHOLD) {
        if (!bestMatch || similarity > bestMatch.score) {
          bestMatch = { resident, score: similarity };
        }
      }
    }

    if (!bestMatch) {
      this.logger.warn(
        `Khong tim thay cu dan phu hop tai tram ${lockerCode} (Tong so don cho: ${activePackages.length})`,
      );
      throw new UnauthorizedException(
        'Khuon mat khong trung khop voi bat ky cu dan nao co don hang cho tai tu',
      );
    }

    // Lấy lại các kiện của cư dân đã khớp theo thứ tự gửi vào tủ, kiện gửi sớm đứng trước
    const packages = await this.packageModel
      .find({
        lockerId: locker._id,
        residentId: bestMatch.resident._id,
        status: { $in: PICKUPABLE_STATUSES },
      })
      .sort({ droppedOffAt: 1, _id: 1 });

    if (packages.length === 0) {
      throw new NotFoundException('Buu kien cua cu dan da duoc nhan truoc do');
    }

    this.logger.log(
      `Nhan dien Face ID thanh cong: Cu dan ${bestMatch.resident.name} - ${packages.length} buu kien cho nhan - Do tuong dong: ${(bestMatch.score * 100).toFixed(1)}% - Tong thoi gian: ${Date.now() - startTime}ms`,
    );

    return {
      locker,
      residentId: bestMatch.resident._id,
      residentName: bestMatch.resident.name,
      packages,
      matchScore: bestMatch.score,
      livenessScore: livenessResult.livenessScore,
    };
  }

  // Kiểm tra so khớp khuôn mặt thử nghiệm với các đơn hàng tại trạm tủ mà không thực hiện mở tủ hay đổi dữ liệu
  async checkMatchOnly(
    lockerCode: string,
    imageBuffer: Buffer,
    options?: { includeCroppedFace?: boolean },
  ): Promise<CheckFaceMatchResult> {
    const startTime = Date.now();

    // Bước 1: Phát hiện vị trí và 5 điểm mốc khuôn mặt bằng mô hình YuNet
    const detectedFace = await this.faceDetectorService.detectFace(imageBuffer);
    const faceDetectionInfo: FaceDetectionMetadata = detectedFace
      ? {
          detected: true,
          confidence: Math.round(detectedFace.score * 1000) / 1000,
          box: {
            x1: Math.round(detectedFace.x1 * 1000) / 1000,
            y1: Math.round(detectedFace.y1 * 1000) / 1000,
            x2: Math.round(detectedFace.x2 * 1000) / 1000,
            y2: Math.round(detectedFace.y2 * 1000) / 1000,
          },
          landmarks: detectedFace.landmarks,
          cropApplied: true,
        }
      : {
          detected: false,
          cropApplied: false,
        };

    let croppedFaceBase64: string | undefined;
    if (options?.includeCroppedFace && detectedFace) {
      try {
        const croppedBuffer = await this.faceDetectorService.cropFace(imageBuffer);
        croppedFaceBase64 = `data:image/jpeg;base64,${croppedBuffer.toString('base64')}`;
      } catch (err: unknown) {
        this.logger.warn(`Không thể tạo chuỗi Base64 ảnh crop: ${String(err)}`);
      }
    }

    // Bước 2: Kiểm tra tính chân thực khuôn mặt bằng mô hình Anti-Spoofing
    const livenessResult = await this.antiSpoofingService.checkLiveness(imageBuffer, {
      faceBox: detectedFace,
    });

    if (!livenessResult.isReal) {
      return {
        isMatch: false,
        isReal: false,
        matchScore: 0,
        livenessScore: Math.round(livenessResult.livenessScore * 1000) / 1000,
        threshold: FACE_MATCH_THRESHOLD,
        candidateCount: 0,
        faceDetection: faceDetectionInfo,
        croppedFaceBase64,
        message: `Phát hiện ảnh giả mạo hoặc không đạt chuẩn (Điểm thật: ${(livenessResult.livenessScore * 100).toFixed(1)}%)`,
        inferenceTimeMs: Date.now() - startTime,
        dryRun: true,
      };
    }

    // Bước 3: Trích xuất vector đặc trưng 512 chiều từ ảnh khuôn mặt (đã tự động crop)
    const inputEmbedding = await this.faceRecognitionService.extractEmbedding(imageBuffer);

    // Bước 4: Tìm kiếm trạm tủ theo mã code
    const locker = await this.lockerModel.findOne({
      code: normalizeCode(lockerCode),
    });

    if (!locker) {
      throw new NotFoundException(`Trạm tủ với mã ${lockerCode} không tồn tại trong hệ thống`);
    }

    // Bước 5: Lấy danh sách các bưu kiện đang chờ nhận tại trạm tủ này (bao gồm cả bưu kiện quá hạn)
    const activePackages = await this.packageModel
      .find({
        lockerId: locker._id,
        status: { $in: PICKUPABLE_STATUSES },
      })
      .populate({
        path: 'residentId',
        select: '+faceAuth.embedding faceAuth.enabled name phone apartment avatar',
      });

    if (activePackages.length === 0) {
      return {
        isMatch: false,
        isReal: true,
        matchScore: 0,
        livenessScore: Math.round(livenessResult.livenessScore * 1000) / 1000,
        threshold: FACE_MATCH_THRESHOLD,
        candidateCount: 0,
        faceDetection: faceDetectionInfo,
        croppedFaceBase64,
        message: 'Hiện không có bưu kiện nào đang chờ nhận tại trạm tủ này',
        inferenceTimeMs: Date.now() - startTime,
        dryRun: true,
      };
    }

    // Bước 6: So khớp 1:N với các cư dân có Face ID
    let bestMatch: {
      package: Package;
      resident: User;
      score: number;
    } | null = null;
    let validCandidates = 0;
    let bestScore = 0;

    for (const pkg of activePackages) {
      const resident = pkg.residentId as unknown as User;
      if (
        !resident ||
        !resident.faceAuth?.enabled ||
        !resident.faceAuth?.embedding ||
        resident.faceAuth.embedding.length === 0
      ) {
        continue;
      }

      validCandidates++;
      const similarity = this.faceRecognitionService.calculateCosineSimilarity(
        inputEmbedding,
        resident.faceAuth.embedding,
      );
      bestScore = Math.max(bestScore, similarity);

      if (similarity >= FACE_MATCH_THRESHOLD) {
        if (!bestMatch || similarity > bestMatch.score) {
          bestMatch = {
            package: pkg,
            resident,
            score: similarity,
          };
        }
      }
    }

    const inferenceTimeMs = Date.now() - startTime;

    if (!bestMatch) {
      return {
        isMatch: false,
        isReal: true,
        matchScore: 0,
        bestScore: Math.round(bestScore * 1000) / 1000,
        livenessScore: Math.round(livenessResult.livenessScore * 1000) / 1000,
        threshold: FACE_MATCH_THRESHOLD,
        candidateCount: validCandidates,
        faceDetection: faceDetectionInfo,
        croppedFaceBase64,
        message: `Khuôn mặt không trùng khớp với bất kỳ cư dân nào có đơn chờ tại tủ (${validCandidates} cư dân có Face ID, độ tương đồng cao nhất ${(bestScore * 100).toFixed(1)}%)`,
        inferenceTimeMs,
        dryRun: true,
      };
    }

    const matchedPkg = bestMatch.package;
    const matchedResident = bestMatch.resident;

    return {
      isMatch: true,
      isReal: true,
      matchScore: Math.round(bestMatch.score * 1000) / 1000,
      livenessScore: Math.round(livenessResult.livenessScore * 1000) / 1000,
      threshold: FACE_MATCH_THRESHOLD,
      faceDetection: faceDetectionInfo,
      croppedFaceBase64,
      matchedResident: {
        userId: String(matchedResident._id),
        name: matchedResident.name,
        phone: matchedResident.phone,
        apartment: matchedResident.apartment,
      },
      matchedPackage: {
        packageId: String(matchedPkg._id),
        trackingNumber: matchedPkg.trackingNumber,
        boxNumber: matchedPkg.boxNumber,
        status: matchedPkg.status,
      },
      candidateCount: validCandidates,
      message: `Xác thực khớp với cư dân ${matchedResident.name} - Ô tủ số ${matchedPkg.boxNumber}`,
      inferenceTimeMs,
      dryRun: true,
    };
  }
}
