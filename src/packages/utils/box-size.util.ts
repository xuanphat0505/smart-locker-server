import { BOX_SIZE_RANK, BoxSize } from '../../lockers/enums';

// Tìm cỡ ngăn nhỏ nhất trong các ngăn còn dùng được mà vẫn chứa đủ kiện hàng; null khi không còn ngăn nào đủ lớn
export function findPreferredBoxSize(
  usableBoxes: { size: BoxSize }[],
  parcelSize: BoxSize,
): BoxSize | null {
  let preferred: BoxSize | null = null;
  for (const { size } of usableBoxes) {
    if (BOX_SIZE_RANK[size] < BOX_SIZE_RANK[parcelSize]) continue;
    if (!preferred || BOX_SIZE_RANK[size] < BOX_SIZE_RANK[preferred]) preferred = size;
  }
  return preferred;
}
