import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIVE_CAMERA_DETECTION_THRESHOLD,
  LIVE_CAMERA_STRONG_DETECTION_THRESHOLD,
  shouldCaptureLivePlate,
  shouldRunLiveRecovery,
  getLiveDetectionRegion,
  mapLiveDetectionToFrame
} from '../src/anpr/live-capture.js';

test('a strong plate detection requires a stable follow-up frame', () => {
  assert.equal(shouldCaptureLivePlate(0.82, 1), false);
  assert.equal(shouldCaptureLivePlate(0.82, 2), true);
});

test('a moderate plate detection must remain stable for three frames', () => {
  assert.equal(shouldCaptureLivePlate(0.35, 1), false);
  assert.equal(shouldCaptureLivePlate(0.35, 2), false);
  assert.equal(shouldCaptureLivePlate(0.35, 3), true);
});

test('detections below the live threshold never trigger capture', () => {
  assert.equal(shouldCaptureLivePlate(LIVE_CAMERA_DETECTION_THRESHOLD - 0.01, 8), false);
  assert.equal(shouldCaptureLivePlate(LIVE_CAMERA_STRONG_DETECTION_THRESHOLD - 0.01, 2), false);
});

test('invalid scores and streaks never trigger camera capture', () => {
  assert.equal(shouldCaptureLivePlate(Number.NaN, 3), false);
  assert.equal(shouldCaptureLivePlate(undefined, 2), false);
  assert.equal(shouldCaptureLivePlate(0.9, Number.NaN), false);
  assert.equal(shouldCaptureLivePlate(0.9, 0), false);
});

test('recovery scans start immediately and then run at a bounded interval', () => {
  assert.equal(shouldRunLiveRecovery(1), true);
  assert.equal(shouldRunLiveRecovery(2), false);
  assert.equal(shouldRunLiveRecovery(3), true);
  assert.equal(shouldRunLiveRecovery(6), true);
  assert.equal(shouldRunLiveRecovery(0), false);
  assert.equal(shouldRunLiveRecovery(-1), false);
});

test('the four overlapping recovery regions stay inside the source frame', () => {
  const regions = [0, 1, 2, 3].map((index) => getLiveDetectionRegion(1000, 600, index));
  assert.equal(new Set(regions.map((region) => JSON.stringify(region))).size, 4);
  for (const region of regions) {
    assert.ok(region.x1 >= 0 && region.y1 >= 0);
    assert.ok(region.x2 <= 1000 && region.y2 <= 600);
    assert.ok(region.x2 > region.x1 && region.y2 > region.y1);
  }
  assert.equal(regions[0].x1, 0);
  assert.equal(regions[0].y1, 0);
  assert.equal(regions[1].y2, regions[0].y2);
  assert.equal(regions[2].x2, regions[0].x2);
});

test('a tile detection is mapped back to original camera-frame coordinates', () => {
  const mapped = mapLiveDetectionToFrame(
    { box: { x1: 12, y1: 18, x2: 112, y2: 48 }, detection_score: 0.4 },
    { x1: 300, y1: 200, x2: 900, y2: 500 }
  );
  assert.deepEqual(mapped.box, { x1: 312, y1: 218, x2: 412, y2: 248 });
  assert.equal(mapped.candidate_source, 'live-recovery-tile');
  assert.equal(mapLiveDetectionToFrame(null, null), null);
});
