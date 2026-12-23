function intersectionOverUnion(a, b) {
  const left = Math.max(a.x1, b.x1);
  const top = Math.max(a.y1, b.y1);
  const right = Math.min(a.x2, b.x2);
  const bottom = Math.min(a.y2, b.y2);
  const intersection = Math.max(0, right - left) * Math.max(0, bottom - top);
  const areaA = Math.max(0, a.x2 - a.x1) * Math.max(0, a.y2 - a.y1);
  const areaB = Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1);
  const union = areaA + areaB - intersection;
  return union > 0 ? intersection / union : 0;
}

function intersectionOverSmallerArea(a, b) {
  const left = Math.max(a.x1, b.x1);
  const top = Math.max(a.y1, b.y1);
  const right = Math.min(a.x2, b.x2);
  const bottom = Math.min(a.y2, b.y2);
  const intersection = Math.max(0, right - left) * Math.max(0, bottom - top);
  const areaA = Math.max(0, a.x2 - a.x1) * Math.max(0, a.y2 - a.y1);
  const areaB = Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1);
  const smallerArea = Math.min(areaA, areaB);
  return smallerArea > 0 ? intersection / smallerArea : 0;
}

export function overlapsSamePlateRegion(a, b) {
  if (!a || !b) return false;
  return intersectionOverUnion(a, b) >= 0.50 ||
    intersectionOverSmallerArea(a, b) >= 0.86;
}

export function isAlignedPanelDetection(detection) {
  return String(detection?.candidate_source || '').startsWith('aligned-panel');
}

export function shouldScanRegionalRecovery(detectionCount, imageWidth, imageHeight) {
  const needsRecovery = detectionCount === 0 || (detectionCount >= 2 && detectionCount < 6);
  return needsRecovery &&
    imageWidth * imageHeight >= 850_000 &&
    imageWidth >= 640 &&
    imageHeight >= 420;
}
