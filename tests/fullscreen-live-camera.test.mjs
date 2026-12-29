import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [main, styles, database, androidPatch, browserEngine, liveEngine, liveCapture] = await Promise.all([
  readFile(new URL('../src/main.js', import.meta.url), 'utf8'),
  readFile(new URL('../src/style.css', import.meta.url), 'utf8'),
  readFile(new URL('../src/plate-database.js', import.meta.url), 'utf8'),
  readFile(new URL('../scripts/patch-android-native-decoder.mjs', import.meta.url), 'utf8'),
  readFile(new URL('../src/anpr/browser-engine.js', import.meta.url), 'utf8'),
  readFile(new URL('../src/anpr/live-camera-engine.js', import.meta.url), 'utf8'),
  readFile(new URL('../src/anpr/live-capture.js', import.meta.url), 'utf8')
]);

test('native camera stage is moved out of the scrolling app layout', () => {
  assert.match(main, /function moveCameraStageToOverlay\(\)/);
  assert.match(main, /document\.body\.append\(stage\)/);
  assert.match(main, /function restoreCameraStageToPanel\(\)/);
  assert.match(main, /placeholder\.parentNode\.insertBefore\(stage, placeholder\)/);
  assert.match(main, /moveCameraStageToOverlay\(\);[\s\S]*?native-camera-active/);
});

test('native camera uses the full viewport and hides the scrolling app controls', () => {
  assert.match(styles, /body\.native-camera-active > #cameraStage\s*\{[^}]*position:\s*fixed[^}]*inset:\s*0[^}]*width:\s*100vw[^}]*height:\s*100dvh/s);
  assert.match(styles, /body\.native-camera-active > \.app-shell\s*\{[^}]*visibility:\s*hidden/s);
  assert.match(main, /const frameRect = stage\.getBoundingClientRect\(\)/);
  assert.match(main, /width:\s*Math\.round\(frameRect\.width\)/);
  assert.match(main, /height:\s*Math\.round\(frameRect\.height\)/);
});

test('green border fills the complete preview and the scan region is full-frame', () => {
  assert.match(main, /let cameraGuideBox = \{ left: 0, top: 0, right: 1, bottom: 1 \}/);
  assert.match(main, /cameraGuideBox = \{ left: 0, top: 0, right: 1, bottom: 1 \}/);
  assert.match(styles, /body\.native-camera-active #cameraGuide\s*\{[^}]*inset:\s*0[^}]*border:\s*3px solid var\(--green\)[^}]*border-radius:\s*0/s);
  assert.match(styles, /body\.native-camera-active \.camera-handle\s*\{[^}]*display:\s*none/s);
});

test('camera frame is cropped to the visible green guide before detection', () => {
  const start = main.indexOf('async function scanAutoRecognitionFrame()');
  const end = main.indexOf('function startAutoRecognition()', start);
  const scan = main.slice(start, end);
  const cropIndex = scan.indexOf('cropCameraFrameToGuide(cameraFrame)');
  const detectionIndex = scan.indexOf('detectLiveCameraCandidates(');
  assert.ok(cropIndex >= 0 && detectionIndex > cropIndex);
  assert.match(main, /getGuideCropBounds\(/);
  assert.match(main, /context\.drawImage\([\s\S]*?bounds\.x[\s\S]*?bounds\.width/s);
});

test('the live scanner uses a separate live-only detection and character-recognition module', () => {
  assert.match(main, /import\('\.\/anpr\/live-camera-engine\.js'\)/);
  assert.match(main, /detectLiveCameraCandidates/);
  assert.match(main, /verifyLiveCameraCandidate/);
  assert.match(liveEngine, /recognizeLivePlateCandidate/);
  assert.match(browserEngine, /export async function recognizeLivePlateCandidate/);
  assert.doesNotMatch(main, /readDetectedPlateCrop/);
});

test('auto-capture happens only after a verified OCR reading, not from a detector box alone', () => {
  const start = main.indexOf('async function scanAutoRecognitionFrame()');
  const end = main.indexOf('function startAutoRecognition()', start);
  const scan = main.slice(start, end);
  const verifyIndex = scan.indexOf('await verifyLiveCameraCandidate');
  const verifiedIndex = scan.indexOf('if (reading?.verified)');
  const captureIndex = scan.indexOf('await captureLivePhoto(true, guideFrame, reading)');
  assert.ok(verifyIndex >= 0 && verifiedIndex > verifyIndex && captureIndex > verifiedIndex);
  assert.match(scan, /if \(!autoRecognitionEnabled \|\| !isLiveCameraActive\(\)\) return/);
});

test('live OCR checks plate syntax and requires at least two independent agreeing views', () => {
  assert.match(liveCapture, /live_view_candidates/);
  assert.match(liveCapture, /supportingViews >= 2/);
  assert.match(liveCapture, /totalViews >= 2/);
  assert.match(liveCapture, /consensus >= 0\.66/);
  assert.match(browserEngine, /live_view_candidates:\s*readings\.map/);
});

test('the exact reported false reading is rejected by the live plate-format gate', () => {
  assert.match(liveCapture, /export function isPlausibleLivePlateText/);
  assert.match(liveCapture, /\^\[A-Z\]\{1,6\}\[0-9\]\{2,5\}\[A-Z\]\{0,2\}\$/);
  assert.match(liveCapture, /export function isVerifiedLivePlateReading/);
});

test('live recovery holds the same region while checking a low-confidence candidate', () => {
  assert.match(main, /candidate\.recovery_region_index/);
  assert.match(liveEngine, /recoveryRegionOverride/);
  assert.match(liveEngine, /detectLiveBrowserPlateCandidates\(image, override % 4, onStatus, true\)/);
  assert.match(browserEngine, /recovery_region_index:\s*recoveryIndex/);
  assert.match(browserEngine, /recoveryOnly\s*=\s*false/);
});

test('manual capture requests a fresh preview sample and avoids the slow full still-photo API', () => {
  const start = main.indexOf('async function captureCameraStill');
  const end = main.indexOf('function drawAutoRecognitionFrame', start);
  const captureStill = main.slice(start, end);
  assert.match(captureStill, /captureCameraFrameSample\(92\)/);
  assert.doesNotMatch(captureStill, /nativeCameraPreview\.capture\(/);
  assert.match(main, /nativeCameraPreview\.captureSample\(\{ quality \}\)/);
  assert.match(main, /let cameraSampleQueue = Promise\.resolve\(\)/);
  assert.match(main, /cameraSampleQueue\s*\.catch\(\(\) => undefined\)/);
  assert.match(main, /captureLivePhoto\(false\)/);
});

test('a verified live result is saved directly instead of being overwritten by the general image detector', () => {
  const start = main.indexOf('async function recognizePlate(');
  const end = main.indexOf('function resultText()', start);
  const recognize = main.slice(start, end);
  assert.match(recognize, /if \(verifiedLivePlate\?\.verified && verifiedLivePlate\.text\)/);
  assert.match(recognize, /engine: 'browser-fast-alpr-live-camera'/);
  assert.match(recognize, /runBrowserAnpr\(/);
  assert.match(recognize, /await saveFinalResultsToDatabase\(runToken\)/);
});

test('ONNX inference is moved off the camera UI thread with a direct-WASM fallback', () => {
  assert.match(browserEngine, /ort\.env\.wasm\.proxy = true/);
  assert.match(browserEngine, /ONNX proxy worker is unavailable/);
  assert.match(browserEngine, /ort\.env\.wasm\.proxy = false/);
});

test('torch label updates synchronously before the native flashlight command', () => {
  const start = main.indexOf('function toggleCameraLight()');
  const end = main.indexOf('function clampCameraValue', start);
  const toggle = main.slice(start, end);
  const labelIndex = toggle.indexOf('flash.textContent = next ?');
  const nativeCommandIndex = toggle.indexOf('nativeCameraPreview.setFlashMode');
  assert.ok(labelIndex >= 0 && nativeCommandIndex > labelIndex);
  assert.match(toggle, /torchDesiredState = next/);
  assert.match(toggle, /torchOperation/);
});

test('camera startup and shutdown reject stale operations and serialize cleanup', () => {
  assert.match(main, /let cameraGeneration = 0/);
  assert.match(main, /let cameraStopPromise = null/);
  assert.match(main, /const generation = \+\+cameraGeneration/);
  assert.match(main, /if \(generation !== cameraGeneration\)/);
  assert.match(main, /if \(cameraStopPromise\)/);
  assert.match(main, /await preview\.stop\(\)/);
  assert.match(main, /nativeCameraPreview = null/);
});

test('native window remains black behind the transparent camera WebView', () => {
  assert.match(androidPatch, /new ColorDrawable\(Color\.BLACK\)/);
  assert.match(androidPatch, /setStatusBarColor\(Color\.BLACK\)/);
  assert.match(androidPatch, /setNavigationBarColor\(Color\.BLACK\)/);
});

test('camera is released when the app leaves the foreground', () => {
  assert.match(main, /document\.hidden && isLiveCameraActive\(\)/);
  assert.match(main, /stopLiveCamera\(\)\.catch\(/);
});

test('startup and completed scans continue to use the existing shared database flow', () => {
  assert.match(main, /requestPlateSynchronization\(\);\s*$/m);
  assert.match(main, /if \(shouldSync\)\s*\{\s*requestPlateSynchronization\(\);/);
  assert.doesNotMatch(database, /if \(!db \|\| !navigator\.onLine\)/);
  assert.match(database, /const healthResponse = await fetch\(API_URL,/);
});

test('full-screen camera keeps manual controls reachable without exposing page controls', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /id="closeCameraBtn"/);
  assert.match(main, /closeCameraBtn.*addEventListener\('click'/);
  assert.match(styles, /body\.native-camera-active \.camera-controls\s*\{[^}]*grid-template-columns:\s*1fr 1fr 1fr/s);
});
