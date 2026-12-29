import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIVE_CAMERA_DETECTION_THRESHOLD,
  LIVE_CAMERA_STRONG_DETECTION_THRESHOLD,
  shouldCaptureLivePlate,
  shouldRunLiveRecovery,
  getLiveDetectionRegion,
  mapLiveDetectionToFrame,
  scaleLiveDetectionToFrame,
  isLiveDetectionInsideGuide,
  normalizeLivePlateText,
  isPlausibleLivePlateText,
  selectLivePlateReading,
  isVerifiedLivePlateReading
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

test('low-confidence recovery detections still need three stable frames and OCR confirmation', () => {
  assert.equal(shouldCaptureLivePlate(0.20, 1, 0.18), false);
  assert.equal(shouldCaptureLivePlate(0.20, 2, 0.18), false);
  assert.equal(shouldCaptureLivePlate(0.20, 3, 0.18), true);
  assert.equal(shouldCaptureLivePlate(0.16, 8, 0.18), false);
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

test('live detector coordinates are scaled back to the camera preview pixels', () => {
  const scaled = scaleLiveDetectionToFrame(
    { box: { x1: 100, y1: 50, x2: 400, y2: 150 }, detection_score: 0.7 },
    1920, 1080, 960, 540
  );
  assert.deepEqual(scaled.box, { x1: 200, y1: 100, x2: 800, y2: 300 });
});

test('detections outside the green camera frame are rejected', () => {
  const guide = { left: 0.1, top: 0.1, right: 0.9, bottom: 0.9 };
  assert.equal(isLiveDetectionInsideGuide(
    { x1: 120, y1: 100, x2: 700, y2: 260 }, 1000, 500, guide
  ), true);
  assert.equal(isLiveDetectionInsideGuide(
    { x1: 40, y1: 100, x2: 700, y2: 260 }, 1000, 500, guide
  ), false);
  assert.equal(isLiveDetectionInsideGuide(
    { x1: 120, y1: 100, x2: 950, y2: 260 }, 1000, 500, guide
  ), false);
});

test('normalizes plate separators without changing recognized characters', () => {
  assert.equal(normalizeLivePlateText('AFR - 420'), 'AFR420');
});

test('the clear Sindh plate format AFR-420 is accepted as a plate-like reading', () => {
  assert.equal(isPlausibleLivePlateText('AFR-420'), true);
  assert.equal(isPlausibleLivePlateText('AFR420'), true);
});

test('the reported false reading 53335EJ is rejected as an implausible plate format', () => {
  assert.equal(isPlausibleLivePlateText('53335EJ'), false);
});

test('live OCR rejects weak or non-consensual readings before auto-capture', () => {
  assert.equal(isVerifiedLivePlateReading({
    text: 'AFR420',
    character_score: 0.12,
    live_read_consensus: 0.2
  }), false);
  assert.equal(isVerifiedLivePlateReading({
    text: '53335EJ',
    character_score: 0.92,
    live_read_consensus: 0.99
  }), false);
});

test('live OCR accepts a plausible plate supported by independent image views', () => {
  assert.equal(isVerifiedLivePlateReading({
    text: 'AFR420',
    character_score: 0.28,
    live_read_consensus: 0.66,
    live_view_count: 2,
    live_view_total: 3
  }), true);
});

test('duplicate beam alternatives from one OCR view do not count as independent confirmation', () => {
  const selected = selectLivePlateReading([{
    text: '53335EJ',
    character_score: 0.92,
    live_read_consensus: 0.99,
    candidate_texts: [
      { text: 'AFR420', character_score: 0.32 },
      { text: 'AFR420', character_score: 0.30 }
    ]
  }]);
  assert.equal(selected.text, 'AFR420');
  assert.equal(selected.live_view_count, 1);
  assert.equal(selected.verified, false);
});

test('candidate selection prefers a valid registration confirmed in independent image views', () => {
  const selected = selectLivePlateReading([{
    text: '53335EJ',
    character_score: 0.92,
    live_view_candidates: [
      [{ text: 'AFR420', character_score: 0.32 }],
      [{ text: 'AFR420', character_score: 0.36 }],
      [{ text: '53335EJ', character_score: 0.92 }]
    ]
  }]);
  assert.equal(selected.text, 'AFR420');
  assert.equal(selected.live_view_count, 2);
  assert.equal(selected.live_view_total, 2);
  assert.equal(selected.verified, true);
});
