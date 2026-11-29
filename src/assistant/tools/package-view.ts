// Các trường kiện hàng được phép đưa cho model, không có pinCode, qrCodeToken, số điện thoại hay tên người giao
export interface PackageViewSource {
  id: string;
  lockerName?: string;
  lockerCode?: string;
  locationDescription?: string;
  boxNumber: number;
  boxSize?: string;
  status: string;
  carrierName?: string;
  droppedOffAt?: Date;
  expiredAt?: Date;
  pickedUpAt?: Date;
  returnedAt?: Date;
}

// Đổi ngày sang chuỗi ISO, giữ undefined khi không có để model không thấy trường rỗng
const toIso = (value?: Date): string | undefined =>
  value ? new Date(value).toISOString() : undefined;

// Dựng bản kiện hàng an toàn cho model bằng cách liệt kê rõ từng trường được phép, trường mới thêm vào Package mặc định bị chặn
export function toModelPackage(source: PackageViewSource) {
  return {
    id: source.id,
    status: source.status,
    lockerName: source.lockerName,
    lockerCode: source.lockerCode,
    locationDescription: source.locationDescription,
    boxNumber: source.boxNumber,
    boxSize: source.boxSize,
    carrierName: source.carrierName,
    droppedOffAt: toIso(source.droppedOffAt),
    expiredAt: toIso(source.expiredAt),
    pickedUpAt: toIso(source.pickedUpAt),
    returnedAt: toIso(source.returnedAt),
  };
}
