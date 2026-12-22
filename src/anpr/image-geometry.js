export function estimateTextSkewDegrees(rgba, width, height) {
  if (!rgba || !Number.isFinite(width) || !Number.isFinite(height) || width < 32 || height < 20) {
    return 0;
  }

  const xStart = Math.floor(width * 0.08);
  const xEnd = Math.ceil(width * 0.92);
  const yStart = Math.floor(height * 0.16);
  const yEnd = Math.ceil(height * 0.84);
  const area = Math.max(1, (xEnd - xStart) * (yEnd - yStart));
  const stride = Math.max(1, Math.floor(Math.sqrt(area / 18000)));
  const histogram = new Uint32Array(256);
  let sampleCount = 0;

  for (let y = yStart; y < yEnd; y += stride) {
    for (let x = xStart; x < xEnd; x += stride) {
      const offset = (y * width + x) * 4;
      const gray = Math.max(0, Math.min(255, Math.round(
        rgba[offset] * 0.299 +
        rgba[offset + 1] * 0.587 +
        rgba[offset + 2] * 0.114
      )));
      histogram[gray] += 1;
      sampleCount += 1;
    }
  }

  if (sampleCount < 30) return 0;

  const midpoint = Math.ceil(sampleCount / 2);
  let cumulative = 0;
  let median = 255;
  for (let value = 0; value < histogram.length; value += 1) {
    cumulative += histogram[value];
    if (cumulative >= midpoint) {
      median = value;
      break;
    }
  }

  const threshold = Math.max(90, Math.min(180, median - 32));
  let count = 0;
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumYY = 0;
  let sumXY = 0;

  for (let y = yStart; y < yEnd; y += stride) {
    for (let x = xStart; x < xEnd; x += stride) {
      const offset = (y * width + x) * 4;
      const gray = rgba[offset] * 0.299 +
        rgba[offset + 1] * 0.587 +
        rgba[offset + 2] * 0.114;
      if (gray >= threshold) continue;

      count += 1;
      sumX += x;
      sumY += y;
      sumXX += x * x;
      sumYY += y * y;
      sumXY += x * y;
    }
  }

  if (count < 24) return 0;

  const meanX = sumX / count;
  const meanY = sumY / count;
  const covarianceXX = sumXX / count - meanX * meanX;
  const covarianceYY = sumYY / count - meanY * meanY;
  const covarianceXY = sumXY / count - meanX * meanY;

  if (covarianceXX < covarianceYY * 1.15) return 0;

  const radians = 0.5 * Math.atan2(
    2 * covarianceXY,
    covarianceXX - covarianceYY
  );
  const degrees = radians * 180 / Math.PI;

  if (!Number.isFinite(degrees) || Math.abs(degrees) < 3.5 || Math.abs(degrees) > 28) {
    return 0;
  }

  return degrees;
}
