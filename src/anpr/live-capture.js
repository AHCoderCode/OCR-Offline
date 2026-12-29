export const LIVE_CAMERA_DETECTION_THRESHOLD = 0.25;
export const LIVE_CAMERA_STRONG_DETECTION_THRESHOLD = 0.62;
export const LIVE_CAMERA_MIN_STABLE_FRAMES = 3;
export const LIVE_CAMERA_STRONG_MIN_STABLE_FRAMES = 2;
export const LIVE_CAMERA_RECOVERY_INTERVAL = 3;

export function shouldCaptureLivePlate(score, consecutiveDetections) {
  const confidence = Number(score);
  const streak = Number(consecutiveDetections);

  if (!Number.isFinite(confidence) || !Number.isFinite(streak) || streak < 1) return false;
  if (confidence >= LIVE_CAMERA_STRONG_DETECTION_THRESHOLD) {
    return streak >= LIVE_CAMERA_STRONG_MIN_STABLE_FRAMES;
  }
  return confidence >= LIVE_CAMERA_DETECTION_THRESHOLD &&
    streak >= LIVE_CAMERA_MIN_STABLE_FRAMES;
}

export function shouldRunLiveRecovery(frameNumber) {
  const frame = Number(frameNumber);
  return Number.isInteger(frame) &&
    frame > 0 &&
    (frame === 1 || frame % LIVE_CAMERA_RECOVERY_INTERVAL === 0);
}

export function getLiveDetectionRegion(width, height, regionIndex = 0) {
  const frameWidth = Math.floor(Number(width));
  const frameHeight = Math.floor(Number(height));
  const index = Math.floor(Number(regionIndex));

  if (
    !Number.isFinite(frameWidth) ||
    !Number.isFinite(frameHeight) ||
    !Number.isFinite(index) ||
    frameWidth < 1 ||
    frameHeight < 1
  ) return null;

  const tileWidth = Math.min(frameWidth, Math.max(64, Math.ceil(frameWidth * 0.72)));
  const tileHeight = Math.min(frameHeight, Math.max(32, Math.ceil(frameHeight * 0.72)));
  const right = Math.max(0, frameWidth - tileWidth);
  const bottom = Math.max(0, frameHeight - tileHeight);
  const regions = [
    { x1: 0, y1: 0 },
    { x1: right, y1: 0 },
    { x1: 0, y1: bottom },
    { x1: right, y1: bottom }
  ];
  const selected = regions[((index % regions.length) + regions.length) % regions.length];

  return {
    x1: selected.x1,
    y1: selected.y1,
    x2: selected.x1 + tileWidth,
    y2: selected.y1 + tileHeight
  };
}

export function mapLiveDetectionToFrame(candidate, region) {
  const box = candidate?.box;
  if (!box || !region) return null;

  const coordinates = [box.x1, box.y1, box.x2, box.y2, region.x1, region.y1].map(Number);
  if (!coordinates.every(Number.isFinite)) return null;

  return {
    ...candidate,
    box: {
      x1: coordinates[0] + coordinates[4],
      y1: coordinates[1] + coordinates[5],
      x2: coordinates[2] + coordinates[4],
      y2: coordinates[3] + coordinates[5]
    },
    candidate_source: 'live-recovery-tile'
  };
}
