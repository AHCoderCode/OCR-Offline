import { overlapsSamePlateRegion } from './detection-geometry.js';

function normalize(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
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
      if (sameRegion) return true;
      if (!text || text !== normalize(other.text)) return false;

      const a = plate.box;
      const b = other.box;
      const centerAX = (a.x1 + a.x2) / 2;
      const centerAY = (a.y1 + a.y2) / 2;
      const centerBX = (b.x1 + b.x2) / 2;
      const centerBY = (b.y1 + b.y2) / 2;
      const width = Math.max(1, a.x2 - a.x1, b.x2 - b.x1);
      const height = Math.max(1, a.y2 - a.y1, b.y2 - b.y1);
      return Math.abs(centerAX - centerBX) <= width * 0.55 &&
        Math.abs(centerAY - centerBY) <= height * 0.8;
    });

    if (duplicateIndex < 0) {
      accepted.push(plate);
    } else {
      const previous = accepted[duplicateIndex];
      if ((Number(plate.detection_score) || 0) > (Number(previous.detection_score) || 0)) {
        accepted[duplicateIndex] = plate;
      }
    }
  }

  return accepted.sort((a, b) =>
    (a.box?.y1 || 0) - (b.box?.y1 || 0) ||
    (a.box?.x1 || 0) - (b.box?.x1 || 0)
  );
}
