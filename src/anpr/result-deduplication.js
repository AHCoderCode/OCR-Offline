import { overlapsSamePlateRegion } from './detection-geometry.js';

function normalize(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function recognitionRank(plate) {
  const text = normalize(plate?.text);
  const score = Math.max(0, Math.min(1, Number(plate?.character_score) || 0));
  const detection = Math.max(0, Math.min(1, Number(plate?.detection_score) || 0));
  let formatFactor = 1;
  if (/^[A-Z][0-9]{2}[A-Z]{3}$/.test(text)) formatFactor = 1.16;
  else if (/^[A-Z][0-9]{2}[A-Z]{2}$/.test(text)) formatFactor = 0.72;
  else if (text.length > 8) formatFactor = 0.82;
  return score * formatFactor + detection * 0.001;
}

function isNearbySameText(a, b) {
  const textA = normalize(a?.text);
  if (!textA || textA !== normalize(b?.text)) return false;
  const boxA = a?.box;
  const boxB = b?.box;
  if (!boxA || !boxB) return false;
  const centerAX = (boxA.x1 + boxA.x2) / 2;
  const centerAY = (boxA.y1 + boxA.y2) / 2;
  const centerBX = (boxB.x1 + boxB.x2) / 2;
  const centerBY = (boxB.y1 + boxB.y2) / 2;
  const widthA = Math.max(1, boxA.x2 - boxA.x1);
  const widthB = Math.max(1, boxB.x2 - boxB.x1);
  const heightA = Math.max(1, boxA.y2 - boxA.y1);
  const heightB = Math.max(1, boxB.y2 - boxB.y1);
  const width = Math.max(widthA, widthB);
  const height = Math.max(heightA, heightB);
  if (Math.min(widthA, widthB) / width < 0.45) return false;
  if (Math.min(heightA, heightB) / height < 0.45) return false;
  return Math.abs(centerAX - centerBX) <= width * 0.75 &&
    Math.abs(centerAY - centerBY) <= height * 1.0;
}

function mergeDuplicate(previous, next) {
  const winner = recognitionRank(next) > recognitionRank(previous) ? next : previous;
  const winnerText = normalize(winner.text);
  const alternatives = [...new Set([
    ...(previous.alternative_texts || []),
    ...(next.alternative_texts || []),
    previous.text,
    next.text
  ].map(normalize).filter((text) => text && text !== winnerText))].slice(0, 5);
  return {
    ...winner,
    alternative_texts: alternatives,
    detection_score: Math.max(
      Number(previous.detection_score) || 0,
      Number(next.detection_score) || 0
    )
  };
}

export function deduplicatePlateResults(plates) {
  const accepted = [];
  const ordered = [...(Array.isArray(plates) ? plates : [])].sort((a, b) =>
    (Number(b.detection_score) || 0) - (Number(a.detection_score) || 0)
  );

  for (const plate of ordered) {
    const text = normalize(plate?.text);
    const duplicateIndex = accepted.findIndex((other) => {
      if (!plate?.box || !other?.box) return false;
      const sameRegion = overlapsSamePlateRegion(plate.box, other.box);
      return sameRegion || (text && text === normalize(other.text) && isNearbySameText(plate, other));
    });

    if (duplicateIndex < 0) {
      accepted.push(plate);
    } else {
      const previous = accepted[duplicateIndex];
      accepted[duplicateIndex] = mergeDuplicate(previous, plate);
    }
  }

  return accepted.sort((a, b) =>
    (a.box?.y1 || 0) - (b.box?.y1 || 0) ||
    (a.box?.x1 || 0) - (b.box?.x1 || 0)
  );
}
