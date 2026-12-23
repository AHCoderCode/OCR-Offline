import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAlignedPanelDetection,
  overlapsSamePlateRegion,
  shouldScanRegionalRecovery
} from '../src/anpr/detection-geometry.js';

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


test('runs regional recovery when a large multi-plate image returns two to five detections', () => {
  assert.equal(shouldScanRegionalRecovery(3, 1600, 1200), true);
  assert.equal(shouldScanRegionalRecovery(5, 1600, 1200), true);
  assert.equal(shouldScanRegionalRecovery(6, 1600, 1200), false);
});

test('keeps the fast path for a single clear plate detection', () => {
  assert.equal(shouldScanRegionalRecovery(1, 1600, 1200), false);
  assert.equal(shouldScanRegionalRecovery(1, 800, 600), false);
});

test('keeps the existing empty-detection recovery path for large images', () => {
  assert.equal(shouldScanRegionalRecovery(0, 1600, 1200), true);
});

test('recognizes aligned panel detections so their boxes are not expanded across neighbors', () => {
  assert.equal(isAlignedPanelDetection({ candidate_source: 'aligned-panel-layout' }), true);
  assert.equal(isAlignedPanelDetection({ candidate_source: 'aligned-panel-model' }), true);
  assert.equal(isAlignedPanelDetection({ candidate_source: 'model' }), false);
});
