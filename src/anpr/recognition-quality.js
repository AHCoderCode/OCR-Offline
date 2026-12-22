export function normalizePlateReading(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function completenessFactor(key) {
  if (key.length <= 3) return 0.58;
  if (key.length === 4) return 0.78;
  if (key.length === 5) return 0.90;
  return 1;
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
    b.count - a.count ||
    b.rankingScore - a.rankingScore ||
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
  const reliability = rawScore * (0.35 + 0.65 * consensus) * winner.completeness;

  return {
    text: winner.text,
    character_score: Math.max(0, Math.min(1, reliability)),
    raw_character_score: Math.max(0, Math.min(1, rawScore)),
    recognition_consensus: consensus,
    candidate_count: attempts.length,
    alternative_texts: ranked.slice(1, 5).map((item) => item.text)
  };
}
