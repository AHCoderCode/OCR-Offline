import test from 'node:test';
import assert from 'node:assert/strict';
import { overlapsSamePlateRegion } from '../src/anpr/detection-geometry.js';

test('recognizes nested detector boxes as the same plate region', () => {
  assert.equal(
    overlapsSamePlateRegion(
      { x1: 0, y1: 0, x2: 100, y2: 40 },
      { x1: 8, y1: 4, x2: 92, y2: 36 }
    ),
    true
  );
});

test('does not merge separate side-by-side plates', () => {
  assert.equal(
    overlapsSamePlateRegion(
      { x1: 0, y1: 0, x2: 100, y2: 40 },
      { x1: 90, y1: 0, x2: 190, y2: 40 }
    ),
    false
  );
});

test('recognizes exact overlapping boxes as duplicate detections', () => {
  const box = { x1: 20, y1: 30, x2: 220, y2: 90 };
  assert.equal(overlapsSamePlateRegion(box, { ...box }), true);
});
