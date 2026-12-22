function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}

export function getGuideCropBounds(videoWidth, videoHeight, guide) {
  if (!Number.isFinite(videoWidth) || !Number.isFinite(videoHeight) ||
      videoWidth < 1 || videoHeight < 1 || !guide) return null;

  const values = [guide.left, guide.top, guide.right, guide.bottom].map(Number);
  if (!values.every(Number.isFinite)) return null;

  const left = clamp(values[0], 0, 1);
  const top = clamp(values[1], 0, 1);
  const right = clamp(values[2], 0, 1);
  const bottom = clamp(values[3], 0, 1);
  const x = Math.floor(left * videoWidth);
  const y = Math.floor(top * videoHeight);
  const edgeRight = Math.ceil(right * videoWidth);
  const edgeBottom = Math.ceil(bottom * videoHeight);
  const width = edgeRight - x;
  const height = edgeBottom - y;

  if (width < 1 || height < 1) return null;
  return { x, y, width, height };
}

export function getDetectionCropBounds(videoWidth, videoHeight, box, frameWidth, frameHeight) {
  if (!Number.isFinite(videoWidth) || !Number.isFinite(videoHeight) ||
      !Number.isFinite(frameWidth) || !Number.isFinite(frameHeight) ||
      videoWidth < 1 || videoHeight < 1 || frameWidth < 1 || frameHeight < 1 || !box) {
    return null;
  }

  const coordinates = [box.x1, box.y1, box.x2, box.y2].map(Number);
  if (!coordinates.every(Number.isFinite)) return null;

  const scaleX = videoWidth / frameWidth;
  const scaleY = videoHeight / frameHeight;
  const left = clamp(Math.min(coordinates[0], coordinates[2]) * scaleX, 0, videoWidth);
  const top = clamp(Math.min(coordinates[1], coordinates[3]) * scaleY, 0, videoHeight);
  const right = clamp(Math.max(coordinates[0], coordinates[2]) * scaleX, 0, videoWidth);
  const bottom = clamp(Math.max(coordinates[1], coordinates[3]) * scaleY, 0, videoHeight);
  const plateWidth = right - left;
  const plateHeight = bottom - top;
  if (plateWidth < 1 || plateHeight < 1) return null;

  const cropWidth = Math.min(videoWidth, Math.max(96, Math.ceil(plateWidth * 1.36)));
  const cropHeight = Math.min(videoHeight, Math.max(32, Math.ceil(plateHeight * 1.60)));
  const centerX = (left + right) / 2;
  const centerY = (top + bottom) / 2;
  const x = clamp(Math.floor(centerX - cropWidth / 2), 0, videoWidth - cropWidth);
  const y = clamp(Math.floor(centerY - cropHeight / 2), 0, videoHeight - cropHeight);

  return { x, y, width: cropWidth, height: cropHeight };
}

export function canReadDirectPlateCrop(image) {
  return Boolean(
    image &&
    Number.isFinite(image.width) &&
    Number.isFinite(image.height) &&
    image.width >= 96 &&
    image.height >= 32
  );
}
