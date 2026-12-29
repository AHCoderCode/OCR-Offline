import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canReadDirectPlateCrop,
  getDetectionCropBounds,
  getGuideCropBounds
} from '../src/anpr/camera-crop.js';

test('maps the manual guide to native camera pixels', () => {
  const bounds = getGuideCropBounds(1920, 1080, {
    left: 0.1, top: 0.2, right: 0.9, bottom: 0.8
  });
  assert.deepEqual(bounds, { x: 192, y: 216, width: 1536, height: 648 });
});

test('a full-screen green guide keeps every camera pixel in the scan crop', () => {
  assert.deepEqual(
    getGuideCropBounds(1920, 1080, { left: 0, top: 0, right: 1, bottom: 1 }),
    { x: 0, y: 0, width: 1920, height: 1080 }
  );
});

test('expands a small detector box to a useful native-resolution crop', () => {
  const bounds = getDetectionCropBounds(
    1920, 1080,
    { x1: 300, y1: 200, x2: 340, y2: 210 },
    800, 450
  );
  assert.ok(bounds.width >= 96);
  assert.ok(bounds.height >= 32);
  assert.ok(bounds.x >= 0 && bounds.y >= 0);
  assert.ok(bounds.x + bounds.width <= 1920);
  assert.ok(bounds.y + bounds.height <= 1080);
  assert.equal(canReadDirectPlateCrop(bounds), true);
});

test('keeps expanded crops inside the frame when a plate is near an edge', () => {
  const bounds = getDetectionCropBounds(
    1280, 720,
    { x1: 785, y1: 430, x2: 800, y2: 450 },
    800, 450
  );
  assert.ok(bounds);
  assert.ok(bounds.x + bounds.width <= 1280);
  assert.ok(bounds.y + bounds.height <= 720);
});

test('rejects invalid guide coordinates and undersized direct-reader crops', () => {
  assert.equal(getGuideCropBounds(640, 480, { left: 0.8, top: 0.8, right: 0.2, bottom: 0.2 }), null);
  assert.equal(canReadDirectPlateCrop({ width: 64, height: 24 }), false);
  assert.equal(canReadDirectPlateCrop({ width: 96, height: 32 }), true);
});
