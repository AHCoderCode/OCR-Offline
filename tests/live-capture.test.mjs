import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIVE_CAMERA_DETECTION_THRESHOLD,
  shouldCaptureLivePlate
} from '../src/anpr/live-capture.js';

test('a strong first detection waits for one stable follow-up frame', () => {
  assert.equal(shouldCaptureLivePlate(0.82, 1), false);
  assert.equal(shouldCaptureLivePlate(0.82, 2), true);
});

test('a moderate detection triggers after two stable frames', () => {
  assert.equal(shouldCaptureLivePlate(0.35, 1), false);
  assert.equal(shouldCaptureLivePlate(0.35, 2), true);
});

test('detections below the live threshold never trigger capture', () => {
  assert.equal(shouldCaptureLivePlate(LIVE_CAMERA_DETECTION_THRESHOLD - 0.01, 4), false);
});

test('invalid detector scores never trigger camera capture', () => {
  assert.equal(shouldCaptureLivePlate(Number.NaN, 3), false);
  assert.equal(shouldCaptureLivePlate(undefined, 2), false);
});
