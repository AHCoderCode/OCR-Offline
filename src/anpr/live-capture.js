export const LIVE_CAMERA_IMMEDIATE_CAPTURE_SCORE = 0.58;

export function shouldCaptureLivePlate(score, consecutiveDetections) {
  const confidence = Number(score);
  const streak = Number(consecutiveDetections);

  if (!Number.isFinite(confidence) || !Number.isFinite(streak)) return false;
  return confidence >= LIVE_CAMERA_IMMEDIATE_CAPTURE_SCORE || streak >= 2;
}
