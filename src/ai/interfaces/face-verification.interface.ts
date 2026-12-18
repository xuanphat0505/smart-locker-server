import type { HydratedDocument, Types } from 'mongoose';
import type { Locker } from '../../lockers/schemas/locker.schema';
import type { Package } from '../../packages/schemas/package.schema';

// Kết quả nhận diện cư dân trước camera trạm tủ kèm các kiện của cư dân đó đang chờ nhận tại trạm, kiện gửi sớm đứng trước
export interface FaceIdentificationResult {
  locker: HydratedDocument<Locker>;
  residentId: Types.ObjectId;
  residentName: string;
  packages: HydratedDocument<Package>[];
  matchScore: number;
  livenessScore: number;
}

// Định nghĩa kết quả trả về khi cư dân đăng ký Face ID thành công
export interface EnrollFaceResult {
  success: boolean;
  livenessScore: number;
  enrolledAt: Date;
  enrolledPosesCount?: number;
}

// Định nghĩa kết quả tiền xử lý ảnh và trích xuất vector khi đăng ký tài khoản
export interface ProcessEnrollmentResult {
  embedding: number[];
  livenessScore: number;
  enrolledPosesCount: number;
}

// Định nghĩa điểm tọa độ mốc đặc trưng trên khuôn mặt
export interface LandmarkPoint {
  x: number;
  y: number;
}

// Định nghĩa 5 điểm mốc chuẩn của khuôn mặt do YuNet phát hiện
export interface FacialLandmarks {
  rightEye: LandmarkPoint;
  leftEye: LandmarkPoint;
  noseTip: LandmarkPoint;
  rightMouth: LandmarkPoint;
  leftMouth: LandmarkPoint;
}

// Định nghĩa dữ liệu vị trí khuôn mặt do YuNet phát hiện
export interface FaceDetectionMetadata {
  detected: boolean;
  confidence?: number;
  box?: {
    x1: number;
    y1: number;
    x2: number;
    y2: number;
  };
  landmarks?: FacialLandmarks;
  cropApplied: boolean;
}

// Định nghĩa kết quả kiểm tra so khớp khuôn mặt độc lập không có tác dụng phụ mở tủ
export interface CheckFaceMatchResult {
  isMatch: boolean;
  isReal: boolean;
  livenessScore: number;
  matchScore: number;
  // Độ tương đồng cao nhất giữa ảnh camera và các cư dân ứng viên, kể cả khi chưa đạt ngưỡng, dùng để gỡ lỗi
  bestScore?: number;
  threshold: number;
  faceDetection?: FaceDetectionMetadata;
  croppedFaceBase64?: string;
  matchedResident?: {
    userId: string;
    name: string;
    phone: string;
    apartment?: string;
  };
  matchedPackage?: {
    packageId: string;
    trackingNumber: string;
    boxNumber: number;
    status: string;
  };
  candidateCount: number;
  message?: string;
  inferenceTimeMs: number;
  dryRun: boolean;
}
