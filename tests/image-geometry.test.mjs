import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateTextSkewDegrees } from '../src/anpr/image-geometry.js';

function makeSlantedLine(angleDegrees) {
  const width = 240;
  const height = 100;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let offset = 0; offset < rgba.length; offset += 4) {
    rgba[offset] = 255;
    rgba[offset + 1] = 255;
    rgba[offset + 2] = 255;
    rgba[offset + 3] = 255;
  }

  const angle = angleDegrees * Math.PI / 180;
  for (let x = 18; x < width - 18; x += 1) {
    const centerY = Math.round(height / 2 + Math.tan(angle) * (x - width / 2));
    for (let y = centerY - 4; y <= centerY + 4; y += 1) {
      if (y < 0 || y >= height) continue;
      const offset = (y * width + x) * 4;
      rgba[offset] = 12;
      rgba[offset + 1] = 12;
      rgba[offset + 2] = 12;
    }
  }

  return { rgba, width, height };
}

test('estimates the direction and magnitude of a tilted text line', () => {
  const image = makeSlantedLine(-13);
  const angle = estimateTextSkewDegrees(image.rgba, image.width, image.height);
  assert.ok(Math.abs(angle - (-13)) < 2, 'expected about -13 degrees, received ' + angle);
});

test('does not deskew an already horizontal line', () => {
  const image = makeSlantedLine(0);
  assert.equal(estimateTextSkewDegrees(image.rgba, image.width, image.height), 0);
});

test('returns zero for an image without dark character strokes', () => {
  const width = 120;
  const height = 50;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let offset = 0; offset < rgba.length; offset += 4) {
    rgba[offset] = 245;
    rgba[offset + 1] = 245;
    rgba[offset + 2] = 245;
    rgba[offset + 3] = 255;
  }
  assert.equal(estimateTextSkewDegrees(rgba, width, height), 0);
});
