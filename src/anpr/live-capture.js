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

export function scaleLiveDetectionToFrame(candidate, sourceWidth, sourceHeight, detectionWidth, detectionHeight) {
  const box = candidate?.box;
  const dimensions = [sourceWidth, sourceHeight, detectionWidth, detectionHeight].map(Number);
  const coordinates = box
    ? [box.x1, box.y1, box.x2, box.y2].map(Number)
    : [];

  if (
    dimensions.some((value) => !Number.isFinite(value) || value < 1) ||
    coordinates.length !== 4 ||
    coordinates.some((value) => !Number.isFinite(value))
  ) return null;

  const scaleX = dimensions[0] / dimensions[2];
  const scaleY = dimensions[1] / dimensions[3];
  return {
    ...candidate,
    box: {
      x1: Math.max(0, coordinates[0] * scaleX),
      y1: Math.max(0, coordinates[1] * scaleY),
      x2: Math.min(dimensions[0], coordinates[2] * scaleX),
      y2: Math.min(dimensions[1], coordinates[3] * scaleY)
    }
  };
}

export function isLiveDetectionInsideGuide(box, frameWidth, frameHeight, guide) {
  if (!box || !guide) return false;
  const values = [
    box.x1, box.y1, box.x2, box.y2,
    frameWidth, frameHeight,
    guide.left, guide.top, guide.right, guide.bottom
  ].map(Number);
  if (!values.every(Number.isFinite)) return false;

  const [x1, y1, x2, y2, width, height, left, top, right, bottom] = values;
  if (width < 1 || height < 1 || x2 <= x1 || y2 <= y1) return false;

  const guideLeft = Math.max(0, Math.min(1, left)) * width;
  const guideTop = Math.max(0, Math.min(1, top)) * height;
  const guideRight = Math.max(0, Math.min(1, right)) * width;
  const guideBottom = Math.max(0, Math.min(1, bottom)) * height;
  const tolerance = 2;

  return x1 >= guideLeft - tolerance &&
    y1 >= guideTop - tolerance &&
    x2 <= guideRight + tolerance &&
    y2 <= guideBottom + tolerance;
}

export function normalizeLivePlateText(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function isPlausibleLivePlateText(value) {
  const text = normalizeLivePlateText(value);
  if (text.length < 4 || text.length > 10 || !/[A-Z]/.test(text) || !/[0-9]/.test(text)) {
    return false;
  }

  return /^[A-Z]{1,6}[0-9]{2,5}[A-Z]{0,2}$/.test(text) ||
    /^[A-Z][0-9]{1,4}[A-Z]{1,4}$/.test(text) ||
    /^[A-Z]{1,3}[0-9]{1,4}[A-Z]{0,2}[0-9]{0,2}$/.test(text) ||
    /^[0-9]{1,4}[A-Z]{1,4}[0-9]{1,4}$/.test(text);
}

export function selectLivePlateReading(readings) {
  const attempts = Array.isArray(readings) ? readings : [];
  const groups = new Map();

  for (const attempt of attempts) {
    const choices = [
      attempt,
      ...(Array.isArray(attempt?.candidate_texts) ? attempt.candidate_texts : []),
      ...(Array.isArray(attempt?.alternative_texts) ? attempt.alternative_texts.map((text) => ({ text })) : [])
    ];
    const perAttempt = new Map();

    for (const choice of choices) {
      const text = normalizeLivePlateText(choice?.text);
      if (!isPlausibleLivePlateText(text)) continue;
      const score = Number(choice?.character_score);
      const safeScore = Number.isFinite(score) ? Math.max(0, Math.min(1, score)) : 0;
      const previous = perAttempt.get(text) || { text, score: 0, votes: 0 };
      previous.score = Math.max(previous.score, safeScore);
      previous.votes += 1;
      perAttempt.set(text, previous);
    }

    for (const [text, choice] of perAttempt) {
      const group = groups.get(text) || {
        text,
        attempts: 0,
        scoreTotal: 0,
        bestScore: 0,
        sourceConsensus: 0
      };
      group.attempts += 1;
      group.scoreTotal += choice.score;
      group.bestScore = Math.max(group.bestScore, choice.score);
      if (normalizeLivePlateText(attempt?.text) === text) {
        group.sourceConsensus = Math.max(
          group.sourceConsensus,
          Number(attempt?.live_read_consensus) || 0
        );
      } else if (choice.votes >= 2) {
        group.sourceConsensus = Math.max(group.sourceConsensus, 0.66);
      }
      groups.set(text, group);
    }
  }

  const ranked = [...groups.values()].sort((a, b) =>
    b.attempts - a.attempts ||
    (b.scoreTotal / Math.max(1, b.attempts)) - (a.scoreTotal / Math.max(1, a.attempts)) ||
    b.text.length - a.text.length
  );
  if (!ranked.length) {
    return {
      text: '',
      character_score: null,
      live_read_consensus: 0,
      verified: false
    };
  }

  const winner = ranked[0];
  const averageScore = winner.scoreTotal / Math.max(1, winner.attempts);
  const outerConsensus = attempts.length > 1 ? winner.attempts / attempts.length : 0;
  const consensus = Math.max(winner.sourceConsensus, outerConsensus);

  return {
    text: winner.text,
    character_score: averageScore,
    live_read_consensus: Math.min(1, consensus),
    verified: isPlausibleLivePlateText(winner.text) &&
      averageScore >= 0.10 &&
      consensus >= 0.66
  };
}

export function isVerifiedLivePlateReading(reading) {
  const score = Number(reading?.character_score);
  const consensus = Number(reading?.live_read_consensus);
  return isPlausibleLivePlateText(reading?.text) &&
    Number.isFinite(score) &&
    score >= 0.10 &&
    Number.isFinite(consensus) &&
    consensus >= 0.66;
}
