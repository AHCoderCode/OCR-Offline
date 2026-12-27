export const LIVE_CAMERA_DETECTION_THRESHOLD = 0.32;
export const LIVE_CAMERA_MIN_STABLE_FRAMES = 2;

export function shouldCaptureLivePlate(score, consecutiveDetections) {
  const confidence = Number(score);
  const streak = Number(consecutiveDetections);

  if (!Number.isFinite(confidence) || !Number.isFinite(streak)) return false;
  return confidence >= LIVE_CAMERA_DETECTION_THRESHOLD &&
    streak >= LIVE_CAMERA_MIN_STABLE_FRAMES;
}
