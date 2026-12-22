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

  if (!Number.isFinite(degrees) || Math.abs(degrees) < 3.5 || Math.abs(degrees) > 42) {
    return 0;
  }

  return degrees;
}

function isWhitePlatePixel(red, green, blue) {
  const maximum = Math.max(red, green, blue);
  const minimum = Math.min(red, green, blue);
  return red > 205 && green > 200 && blue > 195 &&
    maximum > 218 && maximum - minimum < 76;
}
function isYellowPlatePixel(red, green, blue) {
  return red > 180 && green > 100 && green < 210 && blue < 105 &&
    red - green > 35 && green - blue > 50 && red - blue > 120;
}

function dilateBinaryMask(source, width, height, radius) {
  if (radius <= 0) return source;
  const horizontal = new Uint8Array(source.length);
  const output = new Uint8Array(source.length);

  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    let count = 0;
    for (let x = 0; x <= Math.min(width - 1, radius); x += 1) count += source[row + x];
    for (let x = 0; x < width; x += 1) {
      horizontal[row + x] = count > 0 ? 1 : 0;
      const leaving = x - radius;
      const entering = x + radius + 1;
      if (leaving >= 0) count -= source[row + leaving];
      if (entering < width) count += source[row + entering];
    }
  }

  for (let x = 0; x < width; x += 1) {
    let count = 0;
    for (let y = 0; y <= Math.min(height - 1, radius); y += 1) count += horizontal[y * width + x];
    for (let y = 0; y < height; y += 1) {
      output[y * width + x] = count > 0 ? 1 : 0;
      const leaving = y - radius;
      const entering = y + radius + 1;
      if (leaving >= 0) count -= horizontal[leaving * width + x];
      if (entering < height) count += horizontal[entering * width + x];
    }
  }

  return output;
}
function convexHull(points) {
  if (points.length <= 3) return points;
  points.sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [];
  for (const p of points) {
    while (lower.length >= 2 && cross(lower[lower.length-2], lower[lower.length-1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = points.length - 1; i >= 0; i -= 1) {
    const p = points[i];
    while (upper.length >= 2 && cross(upper[upper.length-2], upper[upper.length-1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}
function minimumAreaPlateRectangle(points) {
  if (points.length < 4) return null;
  const hull = convexHull(points);
  if (hull.length < 4) return null;
  let best = null;
  for (let i = 0; i < hull.length; i += 1) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    if (length < 1) continue;
    let ux = (b.x - a.x) / length;
    let uy = (b.y - a.y) / length;
    if (ux < 0) { ux = -ux; uy = -uy; }
    const angle = Math.atan2(uy, ux);
    if (Math.abs(angle) > 58 * Math.PI / 180) continue;
    const vx = -uy;
    const vy = ux;
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const p of hull) {
      const u = p.x * ux + p.y * uy;
      const v = p.x * vx + p.y * vy;
      minU = Math.min(minU, u); maxU = Math.max(maxU, u);
      minV = Math.min(minV, v); maxV = Math.max(maxV, v);
    }
    const rectWidth = maxU - minU;
    const rectHeight = maxV - minV;
    if (rectWidth < rectHeight * 1.55) continue;
    const area = rectWidth * rectHeight;
    if (!best || area < best.area) best = {
      ux, uy, vx, vy, minU, maxU, minV, maxV,
      width: rectWidth, height: rectHeight,
      angleDegrees: angle * 180 / Math.PI, area
    };
  }
  return best;
}
export function estimatePlateSurfaceGeometry(rgba, width, height, detectionBox) {
  if (!rgba || !Number.isFinite(width) || !Number.isFinite(height) ||
      width < 80 || height < 40 || rgba.length < width * height * 4 || !detectionBox) return null;
  const boxWidth = detectionBox.x2 - detectionBox.x1;
  const boxHeight = detectionBox.y2 - detectionBox.y1;
  if (boxWidth < 8 || boxHeight < 5) return null;

  const sampleStep = Math.max(1, Math.ceil(Math.sqrt((width * height) / 400000)));
  const gridWidth = Math.ceil(width / sampleStep);
  const gridHeight = Math.ceil(height / sampleStep);
  const gridSize = gridWidth * gridHeight;
  const searchPadX = Math.max(boxWidth * 2.4, boxHeight * 3.2);
  const searchPadY = Math.max(boxHeight * 1.4, boxWidth * 0.42);
  const search = {
    x1: Math.max(0, detectionBox.x1 - searchPadX),
    y1: Math.max(0, detectionBox.y1 - searchPadY),
    x2: Math.min(width, detectionBox.x2 + searchPadX),
    y2: Math.min(height, detectionBox.y2 + searchPadY)
  };

  const votePadX = boxWidth * 0.14;
  const votePadY = boxHeight * 0.14;
  const voteRegion = {
    x1: Math.max(0, detectionBox.x1 - votePadX),
    y1: Math.max(0, detectionBox.y1 - votePadY),
    x2: Math.min(width, detectionBox.x2 + votePadX),
    y2: Math.min(height, detectionBox.y2 + votePadY)
  };
  let whiteVotes = 0;
  let yellowVotes = 0;
  for (let gy = 0; gy < gridHeight; gy += 1) {
    const y = Math.min(height - 1, Math.floor((gy + 0.5) * sampleStep));
    if (y < voteRegion.y1 || y >= voteRegion.y2) continue;
    for (let gx = 0; gx < gridWidth; gx += 1) {
      const x = Math.min(width - 1, Math.floor((gx + 0.5) * sampleStep));
      if (x < voteRegion.x1 || x >= voteRegion.x2) continue;
      const o = (y * width + x) * 4;
      if (isWhitePlatePixel(rgba[o], rgba[o+1], rgba[o+2])) whiteVotes += 1;
      if (isYellowPlatePixel(rgba[o], rgba[o+1], rgba[o+2])) yellowVotes += 1;
    }
  }

  if (Math.max(whiteVotes, yellowVotes) < 12) {
    for (let gy = 0; gy < gridHeight; gy += 1) {
      const y = Math.min(height - 1, Math.floor((gy + 0.5) * sampleStep));
      if (y < search.y1 || y >= search.y2) continue;
      for (let gx = 0; gx < gridWidth; gx += 1) {
        const x = Math.min(width - 1, Math.floor((gx + 0.5) * sampleStep));
        if (x < search.x1 || x >= search.x2) continue;
        const o = (y * width + x) * 4;
        if (isWhitePlatePixel(rgba[o], rgba[o+1], rgba[o+2])) whiteVotes += 1;
        if (isYellowPlatePixel(rgba[o], rgba[o+1], rgba[o+2])) yellowVotes += 1;
      }
    }
  }

  const mode = whiteVotes >= yellowVotes ? 'white' : 'yellow';
  if (Math.max(whiteVotes, yellowVotes) < 12) return null;

  const mask = new Uint8Array(gridSize);
  for (let gy = 0; gy < gridHeight; gy += 1) {
    const y = Math.min(height - 1, Math.floor((gy + 0.5) * sampleStep));
    if (y < search.y1 || y >= search.y2) continue;
    for (let gx = 0; gx < gridWidth; gx += 1) {
      const x = Math.min(width - 1, Math.floor((gx + 0.5) * sampleStep));
      if (x < search.x1 || x >= search.x2) continue;
      const o = (y * width + x) * 4;
      const match = mode === 'white'
        ? isWhitePlatePixel(rgba[o], rgba[o+1], rgba[o+2])
        : isYellowPlatePixel(rgba[o], rgba[o+1], rgba[o+2]);
      if (match) mask[gy * gridWidth + gx] = 1;
    }
  }

  const closingRadius = Math.max(
    2,
    Math.min(22, Math.round(Math.min(boxWidth, boxHeight) * 0.12 / sampleStep))
  );
  const connectedMask = dilateBinaryMask(mask, gridWidth, gridHeight, closingRadius);
  const labels = new Uint32Array(gridSize);
  const queue = new Int32Array(gridSize);
  let nextLabel = 0, bestLabel = 0, bestOverlap = 0, bestArea = 0;
  for (let seed = 0; seed < gridSize; seed += 1) {
    if (!connectedMask[seed] || labels[seed]) continue;
    nextLabel += 1;
    let head = 0, tail = 0, overlap = 0;
    queue[tail++] = seed;
    labels[seed] = nextLabel;
    while (head < tail) {
      const current = queue[head++];
      const gx = current % gridWidth;
      const gy = Math.floor(current / gridWidth);
      const x = (gx + 0.5) * sampleStep;
      const y = (gy + 0.5) * sampleStep;
      if (x >= search.x1 && x < search.x2 && y >= search.y1 && y < search.y2) overlap += 1;
      for (let ny = Math.max(0, gy-1); ny <= Math.min(gridHeight-1, gy+1); ny += 1) {
        for (let nx = Math.max(0, gx-1); nx <= Math.min(gridWidth-1, gx+1); nx += 1) {
          const neighbor = ny * gridWidth + nx;
          if (connectedMask[neighbor] && !labels[neighbor]) {
            labels[neighbor] = nextLabel;
            queue[tail++] = neighbor;
          }
        }
      }
    }
    if (overlap > bestOverlap || (overlap === bestOverlap && tail > bestArea)) {
      bestOverlap = overlap; bestArea = tail; bestLabel = nextLabel;
    }
  }
  if (!bestLabel || bestOverlap < 12 || bestArea < 80 || bestArea > gridSize * 0.82) return null;

  const boundary = [];
  for (let i = 0; i < gridSize; i += 1) {
    if (labels[i] !== bestLabel) continue;
    const gx = i % gridWidth;
    const gy = Math.floor(i / gridWidth);
    if ((gx > 0 ? labels[i-1] : 0) !== bestLabel ||
        (gx+1 < gridWidth ? labels[i+1] : 0) !== bestLabel ||
        (gy > 0 ? labels[i-gridWidth] : 0) !== bestLabel ||
        (gy+1 < gridHeight ? labels[i+gridWidth] : 0) !== bestLabel) {
      boundary.push({
        x: Math.min(width, (gx + 0.5) * sampleStep),
        y: Math.min(height, (gy + 0.5) * sampleStep)
      });
    }
  }
  if (boundary.length > 12000) {
    const takeEvery = Math.ceil(boundary.length / 12000);
    for (let i = boundary.length - 1; i >= 0; i -= 1) {
      if (i % takeEvery !== 0) boundary.splice(i, 1);
    }
  }

  const rect = minimumAreaPlateRectangle(boundary);
  if (!rect || rect.width / rect.height < 1.7 || rect.width / rect.height > 9) return null;
  const centerX = (detectionBox.x1 + detectionBox.x2) / 2;
  const centerY = (detectionBox.y1 + detectionBox.y2) / 2;
  const centerU = centerX * rect.ux + centerY * rect.uy;
  const centerV = centerX * rect.vx + centerY * rect.vy;
  if (centerU < rect.minU - rect.width*0.62 || centerU > rect.maxU + rect.width*0.62 ||
      centerV < rect.minV - rect.height*1.15 || centerV > rect.maxV + rect.height*1.15) return null;

  const detCorners = [
    [detectionBox.x1,detectionBox.y1],[detectionBox.x2,detectionBox.y1],
    [detectionBox.x2,detectionBox.y2],[detectionBox.x1,detectionBox.y2]
  ];
  const us = detCorners.map(([x,y]) => x*rect.ux+y*rect.uy);
  const vs = detCorners.map(([x,y]) => x*rect.vx+y*rect.vy);
  const detWidth = Math.max(...us)-Math.min(...us);
  const detHeight = Math.max(...vs)-Math.min(...vs);
  if (rect.width < detWidth*0.35 || rect.height < detHeight*0.30 ||
      rect.width > detWidth*10 || rect.height > detHeight*9) return null;

  const padU = rect.width*0.025;
  const padV = rect.height*0.07;
  const point = (u,v) => ({
    x: u*rect.ux + v*rect.vx,
    y: u*rect.uy + v*rect.vy
  });
  const topLeft = point(rect.minU-padU, rect.minV-padV);
  const topRight = point(rect.maxU+padU, rect.minV-padV);
  const bottomLeft = point(rect.minU-padU, rect.maxV+padV);
  const corners = [
    topLeft, topRight,
    point(rect.maxU+padU, rect.maxV+padV),
    bottomLeft
  ];
  const xs = corners.map(p => p.x);
  const ys = corners.map(p => p.y);
  const box = {
    x1: Math.max(0, Math.floor(Math.min(...xs))),
    y1: Math.max(0, Math.floor(Math.min(...ys))),
    x2: Math.min(width, Math.ceil(Math.max(...xs))),
    y2: Math.min(height, Math.ceil(Math.max(...ys)))
  };
  if (box.x2-box.x1 < 40 || box.y2-box.y1 < 20) return null;
  return {
    mode, angleDegrees: rect.angleDegrees,
    width: Math.round(rect.width+padU*2),
    height: Math.round(rect.height+padV*2),
    aspectRatio: rect.width/rect.height,
    topLeft, topRight, bottomLeft, box
  };
}
