import {
  IsString,
  IsNotEmpty,
  IsNumber,
  Min,
  IsOptional,
  IsEnum,
  IsMongoId,
  Length,
  Matches,
  MaxLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { BoxSize } from '../../lockers/enums/locker.enums';
import { VN_PHONE_REGEX } from '../../common/utils/text.util';
import { PACKAGE_NOTE_MAX_LENGTH } from '../schemas/package.schema';

// DTO tài xế gửi kiện hàng vào ngăn tủ không cần tài khoản (Guest Shipper)
export class DropOffPackageDto {
  @ApiProperty({
    example: 'LK-S101-01',
    description: 'Mã trạm tủ tài xế đang thao tác gửi hàng',
  })
  @IsString()
  @IsNotEmpty()
  lockerCode: string;

  @ApiProperty({
    example: '0912345678',
    description: 'Số điện thoại của cư dân nhận hàng',
  })
  @IsString()
  @IsNotEmpty()
  @Matches(VN_PHONE_REGEX, {
    message: 'Số điện thoại người nhận không đúng định dạng số điện thoại Việt Nam',
  })
  receiverPhone: string;

  @ApiProperty({
    example: '0987654321',
    description: 'Số điện thoại của tài xế giao hàng',
  })
  @IsString()
  @IsNotEmpty()
  @Matches(VN_PHONE_REGEX, {
    message: 'Số điện thoại tài xế không đúng định dạng số điện thoại Việt Nam',
  })
  shipperPhone: string;

  @ApiPropertyOptional({
    example: 'Trần Giao Hàng',
    description: 'Tên tài xế giao hàng',
  })
  @IsString()
  @IsOptional()
  shipperName?: string;

  @ApiProperty({
    example: 'Shopee Xpress',
    description: 'Tên hãng giao vận vận chuyển bưu phẩm',
  })
  @IsString()
  @IsNotEmpty()
  carrierName: string;

  @ApiProperty({
    example: 4,
    description: 'Số thứ tự ngăn tủ tài xế đã chọn',
  })
  @IsNumber()
  @Min(1)
  boxNumber: number;

  @ApiProperty({
    enum: BoxSize,
    example: BoxSize.MEDIUM,
    description: 'Kích cỡ ngăn tủ đã chọn',
  })
  @IsEnum(BoxSize)
  boxSize: BoxSize;

  @ApiProperty({
    example: 'SPX839201948',
    description: 'Mã vận đơn của đơn vị vận chuyển',
  })
  @IsString()
  @IsNotEmpty()
  trackingNumber: string;

  @ApiPropertyOptional({
    example: 'Hàng dễ vỡ đóng hộp',
    description: 'Ghi chú thêm về kiện hàng',
  })
  @IsString()
  @IsOptional()
  @MaxLength(PACKAGE_NOTE_MAX_LENGTH, {
    message: `Ghi chú tối đa ${PACKAGE_NOTE_MAX_LENGTH} ký tự`,
  })
  note?: string;

  @ApiProperty({
    example: 'shp_sess_3f8a920bc129487e',
    description: 'Token phiên giao hàng tin cậy sau khi tài xế đã xác thực OTP',
  })
  @IsString()
  @IsNotEmpty()
  sessionToken: string;
}

// DTO nhận bưu kiện bằng mã OTP 6 số tại màn hình Kiosk trạm tủ hoặc ứng dụng di động
export class PickupOtpDto {
  @ApiProperty({
    example: 'LK-S101-01',
    description: 'Mã trạm tủ cư dân đang đứng lấy hàng',
  })
  @IsString()
  @IsNotEmpty()
  lockerCode: string;

  @ApiProperty({
    example: '384920',
    description: 'Mã OTP 6 chữ số nhận được trong thông báo',
  })
  @IsString()
  @Length(6, 6, { message: 'Mã OTP phải bao gồm đúng 6 chữ số' })
  @IsNotEmpty()
  pinCode: string;

  @ApiPropertyOptional({
    example: 'A8F3B9',
    description:
      'Mã token xác thực cự ly gần quét từ mã QR động trên màn hình LCD của trạm tủ',
  })
  @IsString()
  @IsOptional()
  @Length(6, 6, { message: 'Mã QR Token phải bao gồm đúng 6 ký tự' })
  qrProofToken?: string;
}

// DTO nhận bưu kiện bằng quét mã QR Token trước camera trạm tủ
export class PickupQrDto {
  @ApiProperty({
    example: 'LK-S101-01',
    description: 'Mã trạm tủ cư dân đang quét mã QR',
  })
  @IsString()
  @IsNotEmpty()
  lockerCode: string;

  @ApiProperty({
    example: 'f8a7b9c0d1e2f3a4b5c6d7e8',
    description: 'Mã token bí mật từ mã QR trên ứng dụng cư dân',
  })
  @IsString()
  @IsNotEmpty()
  qrCodeToken: string;
}

// DTO yêu cầu gửi mã OTP xác thực số điện thoại của tài xế
export class SendShipperOtpDto {
  @ApiProperty({
    example: '0987654321',
    description:
      'Số điện thoại của tài xế cần xác thực (10 chữ số chuẩn Việt Nam)',
  })
  @IsString()
  @IsNotEmpty()
  @Matches(VN_PHONE_REGEX, {
    message: 'Số điện thoại tài xế không đúng định dạng số điện thoại Việt Nam',
  })
  phone: string;
}

// DTO xác minh mã OTP để kích hoạt phiên giao hàng tin cậy của tài xế
export class VerifyShipperOtpDto {
  @ApiProperty({
    example: '0987654321',
    description: 'Số điện thoại của tài xế',
  })
  @IsString()
  @IsNotEmpty()
  @Matches(VN_PHONE_REGEX, {
    message: 'Số điện thoại tài xế không đúng định dạng số điện thoại Việt Nam',
  })
  phone: string;

  @ApiProperty({
    example: '849201',
    description: 'Mã OTP 6 chữ số nhận được qua SMS hoặc Zalo',
  })
  @IsString()
  @Length(6, 6, { message: 'Mã OTP xác thực phải gồm đúng 6 chữ số' })
  @IsNotEmpty()
  otp: string;

  @ApiProperty({
    example: 'Trần Văn B',
    description: 'Họ tên tài xế, được gắn với số điện thoại đã xác thực',
  })
  @IsString()
  @IsNotEmpty({ message: 'Họ tên tài xế không được để trống' })
  @Length(2, 60, { message: 'Họ tên tài xế phải từ 2 đến 60 ký tự' })
  name: string;
}

// DTO xác minh token trả về từ Google Firebase sau khi tài xế xác thực OTP thành công
export class VerifyFirebaseTokenDto {
  @ApiProperty({
    example: 'eyJhbGciOiJSUzI1NiIsImtpZCI6Ij...',
    description:
      'Mã ID Token do Firebase cấp sau khi tài xế nhập mã OTP qua SMS thành công',
  })
  @IsString()
  @IsNotEmpty({ message: 'Firebase idToken không được để trống' })
  idToken: string;

  @ApiProperty({
    example: 'Trần Văn B',
    description: 'Họ tên tài xế, được gắn với số điện thoại đã xác thực',
  })
  @IsString()
  @IsNotEmpty({ message: 'Họ tên tài xế không được để trống' })
  @Length(2, 60, { message: 'Họ tên tài xế phải từ 2 đến 60 ký tự' })
  name: string;
}

// DTO nhận diện khuôn mặt tại trạm tủ để mở khóa lấy bưu kiện
export class PickupFaceDto {
  @ApiProperty({
    example: 'LK-S101-01',
    description: 'Mã trạm tủ cư dân đang đứng quét khuôn mặt',
  })
  @IsString({ message: 'Mã trạm tủ phải là chuỗi ký tự' })
  @IsNotEmpty({ message: 'Mã trạm tủ không được để trống' })
  lockerCode: string;

  @ApiPropertyOptional({
    description:
      'Chuỗi Base64 của ảnh chụp từ camera (tùy chọn nếu gửi qua multipart file)',
    example: 'data:image/jpeg;base64,/9j/4AAQSkZJRg...',
  })
  @IsOptional()
  @IsString({ message: 'Chuỗi Base64 phải là chuỗi hợp lệ' })
  imageBase64?: string;
}

// DTO màn hình trạm tủ gửi ngăn cư dân đã chọn sau khi nhận diện khuôn mặt khớp với nhiều kiện
export class ConfirmFacePickupDto {
  @ApiProperty({
    example: 'LK-S101-01',
    description: 'Mã trạm tủ đang hiển thị danh sách chọn ngăn',
  })
  @IsString({ message: 'Mã trạm tủ phải là chuỗi ký tự' })
  @IsNotEmpty({ message: 'Mã trạm tủ không được để trống' })
  lockerCode: string;

  @ApiProperty({
    example: '665f1c2b9a1e4b0012345678',
    description: 'Mã bưu kiện cư dân chọn trong danh sách đã gửi xuống trạm tủ',
  })
  @IsMongoId({ message: 'Mã bưu kiện không hợp lệ' })
  packageId: string;
}
