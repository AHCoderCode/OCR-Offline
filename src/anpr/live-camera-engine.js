import {
  detectBrowserPlateCandidates,
  detectLiveBrowserPlateCandidates,
  recognizeLivePlateCandidate
} from './browser-engine.js';
import {
  LIVE_CAMERA_DETECTION_THRESHOLD,
  isVerifiedLivePlateReading,
  shouldRunLiveRecovery
} from './live-capture.js';

export async function detectLiveCameraCandidates(
  image,
  frameNumber,
  onStatus = () => {},
  recoveryRegionOverride = null
) {
  if (!image || !Number.isFinite(image.width) || !Number.isFinite(image.height)) return [];

  const override = Number(recoveryRegionOverride);
  if (recoveryRegionOverride !== null && Number.isInteger(override) && override >= 0) {
    return detectLiveBrowserPlateCandidates(image, override % 4, onStatus, true);
  }

  if (shouldRunLiveRecovery(frameNumber)) {
    const recoveryIndex = Math.floor(Number(frameNumber) / 3) % 4;
    return detectLiveBrowserPlateCandidates(image, recoveryIndex, onStatus);
  }

  return detectBrowserPlateCandidates(
    image,
    onStatus,
    LIVE_CAMERA_DETECTION_THRESHOLD
  );
}

export async function verifyLiveCameraCandidate(image, candidate, onStatus = () => {}) {
  const reading = await recognizeLivePlateCandidate(image, candidate, onStatus);
  return {
    ...reading,
    verified: isVerifiedLivePlateReading(reading)
  };
}
