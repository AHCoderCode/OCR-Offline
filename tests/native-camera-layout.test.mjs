import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [styles, main] = await Promise.all([
  readFile(new URL('../src/style.css', import.meta.url), 'utf8'),
  readFile(new URL('../src/main.js', import.meta.url), 'utf8')
]);

test('native preview keeps the app opaque and exposes only the camera viewport', () => {
  assert.match(styles, /html\.native-camera-active,\s*body\.native-camera-active\s*\{[^}]*background-color:\s*#050505\s*!important/s);
  assert.match(styles, /body\.native-camera-active #cameraFrame,\s*body\.native-camera-active \.camera-frame\s*\{[^}]*background:\s*transparent\s*!important/s);
  assert.doesNotMatch(styles, /body\.native-camera-active \.app-shell\s*\{[^}]*background:\s*transparent/s);
  assert.doesNotMatch(styles, /body\.native-camera-active \.upload-panel[^}]*background:\s*transparent/s);
});

test('native preview locks page scrolling and restores the previous position', () => {
  assert.match(main, /function lockNativeCameraPage\(\)/);
  assert.match(main, /function unlockNativeCameraPage\(\)/);
  assert.match(main, /lockNativeCameraPage\(\);/);
  assert.match(main, /unlockNativeCameraPage\(\);/);
  assert.match(main, /window\.scrollTo\(saved\.scrollX, saved\.scrollY\)/);
});

test('live capture persists the captured image before starting OCR', () => {
  assert.match(main, /await handleFile\(file, sourceFrame\);[\s\S]*?await recognizePlate\(fastReaderCrop, sourceFrame\)/);
});
