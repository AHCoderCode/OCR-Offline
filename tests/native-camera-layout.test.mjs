import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [styles, main] = await Promise.all([
  readFile(new URL('../src/style.css', import.meta.url), 'utf8'),
  readFile(new URL('../src/main.js', import.meta.url), 'utf8')
]);

test('native preview exposes a full-screen transparent camera viewport over a black activity window', () => {
  assert.match(styles, /html\.native-camera-active,\s*body\.native-camera-active\s*\{[^}]*background:\s*transparent\s*!important/s);
  assert.match(styles, /body\.native-camera-active > #cameraStage\s*\{[^}]*position:\s*fixed[^}]*inset:\s*0/s);
  assert.match(styles, /body\.native-camera-active #cameraFrame\s*\{[^}]*background:\s*transparent\s*!important/s);
  assert.match(styles, /body\.native-camera-active > \.app-shell\s*\{[^}]*visibility:\s*hidden/s);
  assert.doesNotMatch(styles, /body\.native-camera-active \.upload-panel[^}]*background:\s*transparent/s);
});

test('native preview locks page scrolling and restores the previous position', () => {
  assert.match(main, /function lockNativeCameraPage\(\)/);
  assert.match(main, /function unlockNativeCameraPage\(\)/);
  assert.match(main, /lockNativeCameraPage\(\);/);
  assert.match(main, /unlockNativeCameraPage\(\);/);
  assert.match(main, /window\.scrollTo\(saved\.scrollX, saved\.scrollY\)/);
});

test('live camera uses preview-frame samples for fast capture and retains the full-image scanner for uploads', () => {
  assert.ok(main.includes("nativeCameraPreview.captureSample({ quality })"));
  assert.ok(main.includes("await handleFile(file);"));
  assert.ok(main.includes("await recognizePlate(verifiedLivePlate);"));
  assert.ok(main.includes("await runBrowserAnpr("));
  assert.ok(main.includes("cropCameraFrameToGuide(sample)"));
  assert.doesNotMatch(main, /nativeCameraPreview\.capture\(\{ quality: 98 \}\)/);
  assert.doesNotMatch(main, /readDetectedPlateCrop/);
});
