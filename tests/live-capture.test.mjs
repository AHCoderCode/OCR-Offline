import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldCaptureLivePlate } from '../src/anpr/live-capture.js';

test('a strong first plate detection immediately commits capture', () => {
  assert.equal(shouldCaptureLivePlate(0.62, 1), true);
});

test('a weaker plate detection waits for a second consecutive frame', () => {
  assert.equal(shouldCaptureLivePlate(0.57, 1), false);
  assert.equal(shouldCaptureLivePlate(0.51, 2), true);
});

test('invalid detector scores never trigger camera capture', () => {
  assert.equal(shouldCaptureLivePlate(Number.NaN, 3), false);
  assert.equal(shouldCaptureLivePlate(undefined, 1), false);
});
