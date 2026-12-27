export function normalizePlateReading(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function needsPlateRecovery(reading, minimumScore = 0.72) {
  const text = normalizePlateReading(reading?.text);
  const score = Number(reading?.character_score);
  return text.length < 6 || !Number.isFinite(score) || score < minimumScore;
}

function completenessFactor(key) {
  if (/^[A-Z][0-9]{2}[A-Z]{3}$/.test(key)) return 1.16;
  if (/^[A-Z][0-9]{2}[A-Z]{2}$/.test(key)) return 0.72;
  if (key.length <= 3) return 0.58;
  if (key.length === 4) return 0.78;
  if (key.length === 5) return 0.90;
  if (key.length <= 7) return 1;
  if (key.length === 8) return 0.94;
  return 0.82;
}

export function aggregatePlateReadings(readings) {
  const groups = new Map();
  const attempts = Array.isArray(readings) ? readings : [];

  for (const reading of attempts) {
    const text = String(reading?.text || '').trim();
    const key = normalizePlateReading(text);
    if (!key) continue;

    if (!groups.has(key)) {
      groups.set(key, { text, key, count: 0, scoreTotal: 0, scoreCount: 0 });
    }

    const group = groups.get(key);
    group.count += 1;
    const score = Number(reading?.character_score);
    if (Number.isFinite(score)) {
      group.scoreTotal += Math.max(0, Math.min(1, score));
      group.scoreCount += 1;
    }
  }

  const ranked = [...groups.values()].map((group) => {
    const averageScore = group.scoreCount ? group.scoreTotal / group.scoreCount : 0;
    const completeness = completenessFactor(group.key);
    return {
      ...group,
      averageScore,
      completeness,
      rankingScore: averageScore * completeness
    };
  }).sort((a, b) =>
    b.rankingScore - a.rankingScore ||
    b.count - a.count ||
    b.key.length - a.key.length
  );

  if (!ranked.length) {
    return {
      text: '',
      character_score: null,
      raw_character_score: null,
      recognition_consensus: 0,
      candidate_count: attempts.length,
      alternative_texts: []
    };
  }

  const winner = ranked[0];
  const consensus = attempts.length ? winner.count / attempts.length : 0;
  const rawScore = winner.averageScore;
  const modelCharacterScore = Math.max(0, Math.min(1, rawScore));

  return {
    text: winner.text,
    character_score: modelCharacterScore,
    raw_character_score: modelCharacterScore,
    recognition_consensus: consensus,
    candidate_count: attempts.length,
    alternative_texts: ranked.slice(1, 5).map((item) => item.text)
  };
}


export function calibrateLiveReadingConsensus(readings, aggregate) {
  const attempts = Array.isArray(readings) ? readings : [];
  const selected = normalizePlateReading(aggregate?.text);
  if (!selected || attempts.length === 0) {
    const rawScore = Number(aggregate?.character_score);
    return {
      ...aggregate,
      character_score: null,
      raw_character_score: Number.isFinite(rawScore) ? rawScore : null,
      live_read_consensus: 0
    };
  }

  const matches = attempts.filter((reading) => {
    const views = Array.isArray(reading?.candidate_texts)
      ? reading.candidate_texts.slice(0, 5)
      : [reading];
    return views.some((view) => normalizePlateReading(view?.text) === selected);
  }).length;
  const consensus = matches / attempts.length;
  const rawScore = Number(aggregate?.character_score);
  const safeScore = Number.isFinite(rawScore)
    ? Math.max(0, Math.min(1, rawScore))
    : null;

  let maximumScore = 0.42;
  if (matches >= 2 && consensus >= 0.99) {
    maximumScore = 1;
  } else if (matches >= 2 && consensus >= 0.66) {
    maximumScore = 0.72;
  } else if (matches >= 2 && consensus >= 0.5) {
    maximumScore = 0.62;
  } else if (matches === 1 && attempts.length <= 2) {
    maximumScore = 0.52;
  }

  return {
    ...aggregate,
    raw_character_score: safeScore,
    character_score: safeScore === null ? null : Math.min(safeScore, maximumScore),
    live_read_consensus: consensus
  };
}
