function lengthPrior(length, text = "") {
  if (/^[A-Z][0-9]{2}[A-Z]{3}$/.test(text)) return 1.16;
  if (/^[A-Z][0-9]{2}[A-Z]{2}$/.test(text)) return 0.72;
  if (length <= 3) return 0.58;
  if (length === 4) return 0.78;
  if (length === 5) return 0.90;
  if (length === 6) return 1;
  if (length === 7) return 0.98;
  if (length === 8) return 0.94;
  return 0.82;
}

export function decodePlateCandidates(probabilityRows, alphabet, padChar = '', limit = 12) {
  if (!Array.isArray(probabilityRows) || !probabilityRows.length || !Array.isArray(alphabet) || !alphabet.length) {
    return [];
  }

  const pad = String(padChar || '');
  let beams = [{ text: '', logScore: 0, characterLogScore: 0, charCount: 0, ended: false }];

  for (const row of probabilityRows) {
    if (!row || row.length !== alphabet.length) return [];
    const choices = Array.from(row, (probability, index) => ({
      character: String(alphabet[index] ?? ''),
      probability: Math.max(1e-8, Math.min(1, Number(probability) || 0))
    })).sort((a, b) => b.probability - a.probability);

    const padChoice = pad ? choices.find((choice) => choice.character === pad) : null;
    const bestCharacter = choices.find((choice) => choice.character !== pad);
    const confidentEnd = Boolean(
      padChoice &&
      bestCharacter &&
      padChoice.probability >= 0.65 &&
      padChoice.probability >= bestCharacter.probability * 2.5
    );
    const selected = confidentEnd ? [padChoice] : choices.slice(0, 7);
    if (padChoice && !selected.some((choice) => choice.character === pad)) selected.push(padChoice);

    const expanded = [];
    for (const beam of beams) {
      if (beam.ended) {
        expanded.push(beam);
        continue;
      }

      for (const choice of selected) {
        if (choice.character === pad) {
          expanded.push({
            ...beam,
            logScore: beam.logScore + Math.log(choice.probability),
            ended: true
          });
        } else {
          expanded.push({
            text: beam.text + choice.character,
            logScore: beam.logScore + Math.log(choice.probability),
            characterLogScore: beam.characterLogScore + Math.log(choice.probability),
            charCount: beam.charCount + 1,
            ended: false
          });
        }
      }
    }

    const byLength = new Map();
    for (const candidate of expanded) {
      const length = candidate.text.length;
      const score = candidate.charCount
        ? Math.exp(candidate.logScore / (candidate.charCount + (candidate.ended ? 1 : 0)))
        : 0;
      const rank = score * lengthPrior(length, candidate.ended ? candidate.text : "");
      if (!byLength.has(length)) byLength.set(length, []);
      byLength.get(length).push({ candidate, rank });
    }

    beams = [];
    for (const group of byLength.values()) {
      group.sort((a, b) => b.rank - a.rank);
      beams.push(...group.slice(0, 12).map((item) => item.candidate));
    }
    if (beams.length > 144) {
      beams.sort((a, b) => {
        const scoreA = a.charCount ? Math.exp(a.logScore / (a.charCount + (a.ended ? 1 : 0))) * lengthPrior(a.text.length, a.ended ? a.text : "") : 0;
        const scoreB = b.charCount ? Math.exp(b.logScore / (b.charCount + (b.ended ? 1 : 0))) * lengthPrior(b.text.length, b.ended ? b.text : "") : 0;
        return scoreB - scoreA;
      });
      beams = beams.slice(0, 144);
    }
  }

  const unique = new Map();
  for (const beam of beams) {
    const text = beam.text.replace(pad, '').replace(/[^A-Z0-9]/g, '');
    if (!text) continue;
    const characterScore = beam.charCount
      ? Math.exp(beam.characterLogScore / beam.charCount)
      : 0;
    const sequenceScore = beam.charCount
      ? Math.exp(beam.logScore / (beam.charCount + (beam.ended ? 1 : 0)))
      : 0;
    const rank = sequenceScore * lengthPrior(text.length, text);
    const previous = unique.get(text);
    if (!previous || rank > previous.rank) {
      unique.set(text, { text, character_score: characterScore, ranking_score: rank });
    }
  }

  return [...unique.values()]
    .sort((a, b) => b.ranking_score - a.ranking_score || b.text.length - a.text.length)
    .slice(0, limit)
    .map(({ text, character_score }) => ({ text, character_score }));
}
