import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [main, styles, database, androidPatch] = await Promise.all([
  readFile(new URL('../src/main.js', import.meta.url), 'utf8'),
  readFile(new URL('../src/style.css', import.meta.url), 'utf8'),
  readFile(new URL('../src/plate-database.js', import.meta.url), 'utf8'),
  readFile(new URL('../scripts/patch-android-native-decoder.mjs', import.meta.url), 'utf8')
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

test('the green guide fills the entire camera preview', () => {
  assert.match(main, /let cameraGuideBox = \{ left: 0, top: 0, right: 1, bottom: 1 \}/);
  assert.match(main, /cameraGuideBox = \{ left: 0, top: 0, right: 1, bottom: 1 \}/);
  const openStart = main.indexOf('async function openLiveCamera()');
  const openEnd = main.indexOf('function cameraBoxOverlap', openStart);
  const openCamera = main.slice(openStart, openEnd);
  const updateIndex = openCamera.indexOf('updateCameraGuide();');
  const startIndex = openCamera.indexOf('await preview.start({');
  assert.ok(updateIndex >= 0 && startIndex > updateIndex);
  assert.match(styles, /body\.native-camera-active #cameraGuide\s*\{[^}]*inset:\s*0[^}]*border:\s*3px solid var\(--green\)[^}]*border-radius:\s*0/s);
  assert.match(styles, /body\.native-camera-active \.camera-handle\s*\{[^}]*display:\s*none/s);
});

test('the native window remains black behind the transparent camera WebView', () => {
  assert.match(androidPatch, /new ColorDrawable\(Color\.BLACK\)/);
  assert.match(androidPatch, /setStatusBarColor\(Color\.BLACK\)/);
  assert.match(androidPatch, /setNavigationBarColor\(Color\.BLACK\)/);
});

test('startup sync attempts authentication even when Android reports offline', () => {
  assert.match(main, /requestPlateSynchronization\(\);\s*$/m);
  assert.doesNotMatch(database, /if \(!db \|\| !navigator\.onLine\)/);
  assert.match(database, /const healthResponse = await fetch\(API_URL,\s*\{\s*method: "GET"/);
  assert.ok(database.indexOf('const healthResponse = await fetch') < database.indexOf('const password = await requestSyncPassword'));
});

test('live camera verifies plate characters before auto-capture and keeps normal OCR intact', () => {
  assert.ok(main.includes("const imageSaved = await handleFile(file);"));
  assert.ok(main.includes("await recognizePlate(verifiedLivePlate);"));
  assert.ok(main.includes("detectLiveCameraCandidates"));
  assert.ok(main.includes("verifyLiveCameraCandidate"));
  assert.ok(main.includes("cropCameraFrameToGuide(cameraFrame)"));
  assert.ok(main.includes("scaleLiveDetectionToFrame"));
  assert.ok(main.includes("const maxSide = 1920"));
  assert.doesNotMatch(main, /readDetectedPlateCrop/);
});

test('manual and automatic capture use the latest preview sample rather than a delayed still-photo request', () => {
  const start = main.indexOf('async function captureCameraStill');
  const end = main.indexOf('function drawAutoRecognitionFrame', start);
  const captureStill = main.slice(start, end);
  assert.match(main, /nativeCameraPreview\.captureSample\(\{ quality \}\)/);
  assert.match(captureStill, /latestCameraFrame/);
  assert.doesNotMatch(captureStill, /nativeCameraPreview\.capture\(/);
  assert.match(main, /captureLivePhoto\(false\)/);
});

test('a verified live reading overrides a weaker result for the same captured plate', () => {
  assert.match(main, /function renderResults\(data, options = \{\}\)/);
  assert.match(main, /const verifiedLivePlate = options\.verifiedLivePlate/);
  assert.match(main, /candidate_source: 'live-camera-verified'/);
});

test('native capture retries full-resolution photos instead of silently using a preview frame', () => {
  const start = main.indexOf('async function captureCameraStill');
  const end = main.indexOf('function drawAutoRecognitionFrame', start);
  const captureStill = main.slice(start, end);
  const nativeStart = captureStill.indexOf('if (isNativeAndroid) {');
  const browserStart = captureStill.indexOf('if (fallbackFrame?.width', nativeStart);
  const nativeCapture = captureStill.slice(nativeStart, browserStart);
  assert.match(nativeCapture, /for \(let attempt = 0; attempt < 2; attempt \+= 1\)/);
  assert.match(nativeCapture, /Full-resolution capture failed/);
  assert.doesNotMatch(nativeCapture, /fallbackFrame|captureCameraFrameSample/);
  assert.match(captureStill, /return fallbackFrame/);
});

test('a plate found in a recovery tile keeps the same tile active for confirmation frames', () => {
  assert.match(main, /let autoRecoveryActive = false/);
  assert.match(main, /let autoRecoveryRegionIndex = 0/);
  assert.match(main, /const useRecoveryScan = autoRecoveryActive \|\| shouldRunLiveRecovery\(autoDetectionFrames\)/);
  assert.match(main, /autoRecoveryActive\s*\?\s*autoRecoveryRegionIndex/);
  assert.match(main, /candidate\.candidate_source === 'live-recovery-tile'/);
  assert.match(main, /if \(autoRecoveryMisses >= 2\)/);
});

test('live camera torch button updates immediately and serializes native flash commands', () => {
  const start = main.indexOf('function toggleCameraLight()');
  const end = main.indexOf('function clampCameraValue', start);
  const toggle = main.slice(start, end);
  const labelIndex = toggle.indexOf('flash.textContent = next ?');
  const queueIndex = toggle.indexOf('const operation = torchOperation');
  assert.ok(labelIndex >= 0 && queueIndex > labelIndex);
  assert.match(toggle, /torchDesiredState = next/);
  assert.match(toggle, /torchAppliedState = next/);
  assert.match(main, /let torchOperation = Promise\.resolve\(\)/);
});

test('the live scanner verifies OCR text before closing the camera', () => {
  const start = main.indexOf('async function scanAutoRecognitionFrame()');
  const end = main.indexOf('function startAutoRecognition()', start);
  const scan = main.slice(start, end);
  const verifyIndex = scan.indexOf('await verifyLiveCameraCandidate');
  const captureIndex = scan.indexOf('await captureLivePhoto(true, guideFrame, reading)');
  assert.ok(verifyIndex >= 0 && captureIndex > verifyIndex);
  assert.match(scan, /if \(reading\?\.verified\)/);
});

test('camera start and stop operations are serialized against stale startup results', () => {
  assert.match(main, /let cameraGeneration = 0/);
  assert.match(main, /let cameraStopPromise = null/);
  assert.match(main, /const generation = \+\+cameraGeneration/);
  assert.match(main, /if \(generation !== cameraGeneration\)/);
  assert.match(main, /if \(cameraStopPromise\)/);
  assert.match(main, /await stopLiveCamera\(false\)/);
});

test('sync password dialog stays interactive while the full-screen camera hides the app shell', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const dialogPosition = html.indexOf('<dialog id="syncPasswordDialog"');
  const appShellEnd = html.indexOf('</main>');
  assert.ok(dialogPosition > appShellEnd, 'password dialog must be a direct body child, outside the hidden app shell');
  assert.ok(styles.includes(".sync-password-dialog {\n  position: fixed;\n  z-index: 2147483647;\n  pointer-events: auto;"));
  assert.ok(styles.includes(".sync-password-form input {\n  pointer-events: auto;\n  touch-action: manipulation;"));
  assert.ok(styles.includes(".sync-password-actions button {\n  pointer-events: auto;\n  touch-action: manipulation;"));
});

test('full-screen camera keeps manual controls reachable without exposing page controls', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /id="closeCameraBtn"/);
  assert.match(main, /closeCameraBtn.*addEventListener\('click'/);
  assert.match(styles, /body\.native-camera-active \.camera-controls\s*\{[^}]*grid-template-columns:\s*1fr 1fr 1fr/s);
});

test('native camera cleanup always calls stop and clears the plugin reference', () => {
  assert.ok(main.includes("await preview.stop();"));
  assert.ok(main.includes("nativeCameraPreview = null;"));
  assert.ok(main.includes("cameraStartupInProgress"));
});

test('camera is released when the app leaves the foreground', () => {
  assert.ok(main.includes("document.hidden && isLiveCameraActive()"));
  assert.ok(main.includes("stopLiveCamera().catch("));
});

test('camera is released when the app leaves the foreground', () => {
  assert.ok(main.includes("document.hidden && isLiveCameraActive()"));
  assert.ok(main.includes("stopLiveCamera().catch("));
});

test('camera is released when the app leaves the foreground', () => {
  assert.ok(main.includes("document.hidden && isLiveCameraActive()"));
  assert.ok(main.includes("stopLiveCamera().catch("));
});

test('completed plate saves always attempt shared synchronization', () => {
  assert.match(main, /if \(shouldSync\)\s*\{\s*requestPlateSynchronization\(\);/);
  assert.doesNotMatch(main, /if \(shouldSync && navigator\.onLine\)/);
});
