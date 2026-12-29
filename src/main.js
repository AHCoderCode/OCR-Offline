import './style.css';
import { Capacitor } from '@capacitor/core';
import { getGuideCropBounds } from './anpr/camera-crop.js';
import { deduplicatePlateResults } from './anpr/result-deduplication.js';
import {
  LIVE_CAMERA_DETECTION_THRESHOLD,
  shouldCaptureLivePlate,
  isLiveDetectionInsideGuide,
  scaleLiveDetectionToFrame
} from './anpr/live-capture.js';
import { initializePlateDatabase, saveRecognizedPlate, syncAllPlates } from './plate-database.js';

const $ = (id) => document.getElementById(id);

const fileInput = $('fileInput');
const dropZone = $('dropZone');
const fileDetails = $('fileDetails');
const uploadStatus = $('uploadStatus');
const scanBtn = $('scanBtn');
const canvas = $('previewCanvas');
const previewStage = $('previewStage');
const plateResults = $('plateResults');

const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;

let selectedFile = null;
let previewUrl = null;
let previewImage = null;
let isProcessing = false;
let isWarming = false;
let modelsReady = false;
let warmupPromise = null;
let lastResults = [];
let activeRunToken = 0;
let plateDatabaseReady = Promise.resolve(null);
let previewVersion = 0;
let toastTimer = null;
let cameraStream = null;
let cameraTrack = null;
let nativeCameraPreview = null;
let nativeCameraActive = false;
let nativeCameraScrollLock = null;
let cameraStagePlaceholder = null;
let torchDesiredState = false;
let torchAppliedState = false;
let torchRequestId = 0;
let torchOperation = Promise.resolve();
let autoRecognitionEnabled = false;
let autoDetectionBusy = false;
let autoDetectionTimer = null;
let autoPreviousBox = null;
let autoPreviousStreak = 0;
let autoDetectionFailures = 0;
let autoDetectionFrames = 0;
let autoCaptureClaimed = false;
let autoFrameCanvas = null;
let cameraStartupInProgress = false;
let cameraGeneration = 0;
let cameraStopPromise = null;
let liveCaptureInProgress = false;
let autoRecoveryActive = false;
let autoRecoveryRegionIndex = 0;
let autoRecoveryMisses = 0;
let autoNextOCRFrame = 0;
let latestCameraFrame = null;
let latestCameraFrameTime = 0;
let cameraGuideBox = { left: 0, top: 0, right: 1, bottom: 1 };
let cameraGuideDrag = null;

function showToast(message) {
  const toast = $('toast');
  toast.textContent = message;
  toast.classList.add('show');

  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.classList.remove('show');
  }, 2600);
}

function showStatus(message, type = '') {
  uploadStatus.textContent = message;
  uploadStatus.className = 'status-line' + (type ? ' ' + type : '');
}

function setResultSummary(message) {
  const summary = $('resultSummary');
  if (summary) summary.textContent = message;
}

function setBusy(busy) {
  isProcessing = busy;
  scanBtn.disabled = busy || isWarming || !selectedFile;
  fileInput.disabled = busy;
  dropZone.setAttribute('aria-disabled', busy ? 'true' : 'false');
  $('removeBtn').disabled = busy;

  $('processingLine').classList.toggle('hidden', !busy);
  scanBtn.querySelector('.button-label').textContent = busy
    ? 'Recognizing plates…'
    : 'Detect number plate';

  scanBtn.querySelector('.button-arrow').classList.toggle('hidden', busy);
}

function clearResults() {
  lastResults = [];
  plateResults.replaceChildren();
  $('emptyState').classList.remove('hidden');
  $('resultNotice').classList.add('hidden');
  $('emptyState').querySelector('strong').textContent = 'Ready to scan';
  const emptyCaption = $('emptyState').querySelector('span');
  if (emptyCaption) emptyCaption.textContent = '';
  setResultSummary('');
  $('copyBtn').disabled = true;
}
function releasePreview() {
  previewVersion += 1;
  previewImage = null;

  if (previewUrl) {
    URL.revokeObjectURL(previewUrl);
    previewUrl = null;
  }

  const context = canvas.getContext('2d');
  context.clearRect(0, 0, canvas.width, canvas.height);
  canvas.width = 0;
  canvas.height = 0;
  previewStage.classList.add('hidden');
}

function clearImage(showMessage = true, clearSaved = true) {
  void stopLiveCamera().catch((error) => console.warn('Camera cleanup failed while clearing the image:', error));
  activeRunToken += 1;
  releasePreview();
  selectedFile = null;
  fileInput.value = '';
  fileDetails.classList.add('hidden');
  $('fileName').textContent = 'No image selected';
  $('fileSize').textContent = '';
  scanBtn.disabled = true;
  clearResults();

  if (clearSaved) {
    import('./anpr/browser-engine.js')
      .then(({ clearBrowserState }) => clearBrowserState())
      .catch((error) => console.warn('Could not clear saved browser session:', error));
  }

  if (showMessage) {
    showStatus('Image removed.');
  } else {
    showStatus('No image selected.');
  }
}

function formatSize(bytes) {
  return (bytes / 1024).toFixed(1) + ' KB';
}

async function drawPreview(plates = []) {
  if (!selectedFile) return;

  const version = previewVersion;
  try {
    if (!previewImage) {
      const { decodeImageFile } = await import('./anpr/browser-engine.js');
      previewImage = await decodeImageFile(selectedFile);
    }
    if (version !== previewVersion) return;

    canvas.width = previewImage.width;
    canvas.height = previewImage.height;
    const context = canvas.getContext('2d');
    context.drawImage(previewImage, 0, 0);

    context.lineWidth = Math.max(3, Math.round(previewImage.width / 650));
    context.font = 'bold ' + Math.max(18, Math.round(previewImage.width / 55)) + 'px Arial';

    for (let index = 0; index < plates.length; index += 1) {
      const plate = plates[index];
      if (!plate.box) continue;

      const x1 = Number(plate.box.x1);
      const y1 = Number(plate.box.y1);
      const x2 = Number(plate.box.x2);
      const y2 = Number(plate.box.y2);
      if (![x1, y1, x2, y2].every(Number.isFinite)) continue;

      context.strokeStyle = '#d9e2f1';
      context.strokeRect(x1, y1, x2 - x1, y2 - y1);

      const label = 'PLATE ' + (index + 1) + ' · ' + (plate.text || 'UNREADABLE');
      const labelWidth = context.measureText(label).width + 18;
      const labelHeight = Math.max(28, Math.round(previewImage.width / 35));
      const labelY = Math.max(labelHeight, y1);
      context.fillStyle = '#283448';
      context.fillRect(x1, labelY - labelHeight, labelWidth, labelHeight);
      context.fillStyle = '#ffffff';
      context.fillText(label, x1 + 9, labelY - Math.round(labelHeight * 0.27));
    }

    $('imageDimensions').textContent = previewImage.width + ' × ' + previewImage.height;
    previewStage.classList.remove('hidden');
  } catch (error) {
    if (version === previewVersion) {
      showStatus(error.message || 'This image could not be previewed on this device.', 'error');
    }
  }
}
async function persistCurrentState() {
  if (!selectedFile) return false;
  try {
    const { saveBrowserState } = await import('./anpr/browser-engine.js');
    const saved = await saveBrowserState(selectedFile, lastResults);
    if (!saved) throw new Error('The local image storage is unavailable.');
    return true;
  } catch (error) {
    console.warn('Could not save the current browser session:', error);
    return false;
  }
}

async function restoreSavedSession() {
  try {
    const { restoreBrowserState } = await import('./anpr/browser-engine.js');
    const saved = await restoreBrowserState();
    if (!saved?.file || !(saved.file instanceof Blob)) return;

    selectedFile = saved.file;
    previewUrl = URL.createObjectURL(saved.file);
    $('fileName').textContent = saved.file.name || 'Restored vehicle image';
    $('fileSize').textContent = formatSize(saved.file.size || 0);
    fileDetails.classList.remove('hidden');
    scanBtn.disabled = isWarming || !modelsReady;

    const savedPlates = Array.isArray(saved.plates) ? saved.plates : [];
    if (savedPlates.length) {
      renderResults({ plates: savedPlates });
      await saveFinalResultsToDatabase(activeRunToken, false);
      showStatus('Restored your previous image and recognition results from this browser.', 'success');
    } else {
      showStatus('Your previous image has been restored from this browser.', 'success');
      setResultSummary('Image restored');
      drawPreview();
    }
  } catch (error) {
    console.warn('Could not restore the saved browser session:', error);
  }
}

async function startModelWarmup() {
  if (modelsReady) return true;
  if (warmupPromise) return warmupPromise;

  isWarming = true;
  scanBtn.disabled = true;
  showStatus('Loading the compact plate detector and plate reader.');

  warmupPromise = import('./anpr/browser-engine.js')
    .then(({ preloadBrowserAnpr }) => preloadBrowserAnpr((message) => {
      if (selectedFile && !isProcessing) showStatus(message);
    }))
    .then(() => {
      modelsReady = true;
      if (selectedFile) {
        showStatus('Plate models are ready. You can now scan; the models stay saved in this browser.', 'success');
      }
      return true;
    })
    .catch((error) => {
      modelsReady = false;
      console.warn('Recognition model preparation failed:', error);
      if (selectedFile) {
        showStatus('Model preparation failed: ' + (error.message || 'Please check the connection and retry.'), 'error');
      }
      return false;
    })
    .finally(() => {
      isWarming = false;
      warmupPromise = null;
      scanBtn.disabled = isProcessing || !selectedFile;
    });

  return warmupPromise;
}

function handleFile(file, decodedImage = null) {
  if (!file || isProcessing) return;
  void stopLiveCamera().catch((error) => console.warn('Camera cleanup failed while selecting an image:', error));

  if (file.size > MAX_UPLOAD_BYTES) {
    showStatus('This image is larger than 30 MB. Choose a smaller image.', 'error');
    return;
  }

  if (file.size === 0) {
    showStatus('The selected image is empty.', 'error');
    return;
  }

  clearImage(false, false);

  selectedFile = file;
  previewImage = decodedImage;
  previewUrl = URL.createObjectURL(file);

  $('fileName').textContent = file.name;
  $('fileSize').textContent = formatSize(file.size);
  fileDetails.classList.remove('hidden');

  scanBtn.disabled = isWarming || !modelsReady;
  showStatus('Image ready. Preparing the compact plate models…');
  setResultSummary('Ready to recognize');
  drawPreview();
  const imageSave = persistCurrentState();
  startModelWarmup();
  return imageSave;
}


function stopAutoRecognition() {
  autoRecognitionEnabled = false;
  autoPreviousBox = null;
  autoPreviousStreak = 0;
  autoRecoveryActive = false;
  autoRecoveryRegionIndex = 0;
  autoRecoveryMisses = 0;
  if (autoDetectionTimer !== null) {
    window.clearTimeout(autoDetectionTimer);
    autoDetectionTimer = null;
  }
}

function isLiveCameraActive() {
  return Boolean(cameraStream || nativeCameraActive);
}

function moveCameraStageToOverlay() {
  const stage = $('cameraStage');
  if (!stage) throw new Error('The live camera view is unavailable.');

  if (!cameraStagePlaceholder) {
    cameraStagePlaceholder = document.createComment('camera-stage-placeholder');
    stage.parentNode.insertBefore(cameraStagePlaceholder, stage);
  }

  if (stage.parentNode !== document.body) {
    document.body.append(stage);
  }
}

function restoreCameraStageToPanel() {
  const stage = $('cameraStage');
  const placeholder = cameraStagePlaceholder;
  if (!stage || !placeholder) return;

  if (placeholder.parentNode) {
    placeholder.parentNode.insertBefore(stage, placeholder);
    placeholder.remove();
  }
  cameraStagePlaceholder = null;
}

function lockNativeCameraPage() {
  if (nativeCameraScrollLock) return;

  const html = document.documentElement;
  const body = document.body;

  nativeCameraScrollLock = {
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    htmlOverflow: html.style.overflow,
    bodyOverflow: body.style.overflow,
    htmlOverscrollBehavior: html.style.overscrollBehavior,
    bodyOverscrollBehavior: body.style.overscrollBehavior
  };

  html.style.overflow = 'hidden';
  body.style.overflow = 'hidden';
  html.style.overscrollBehavior = 'none';
  body.style.overscrollBehavior = 'none';
}

function unlockNativeCameraPage() {
  const saved = nativeCameraScrollLock;
  if (!saved) return;

  nativeCameraScrollLock = null;
  const html = document.documentElement;
  const body = document.body;

  html.style.overflow = saved.htmlOverflow;
  body.style.overflow = saved.bodyOverflow;
  html.style.overscrollBehavior = saved.htmlOverscrollBehavior;
  body.style.overscrollBehavior = saved.bodyOverscrollBehavior;

  window.scrollTo(saved.scrollX, saved.scrollY);
}

async function stopLiveCamera(invalidateGeneration = true) {
  if (invalidateGeneration) cameraGeneration += 1;
  stopAutoRecognition();
  torchRequestId += 1;
  torchDesiredState = false;
  torchAppliedState = false;

  if (cameraStopPromise) {
    await cameraStopPromise;
    return;
  }

  const preview = nativeCameraPreview;
  nativeCameraPreview = null;
  nativeCameraActive = false;
  const stream = cameraStream;
  cameraStream = null;
  cameraTrack = null;

  const cleanup = (async () => {
    if (preview) {
      try {
        await torchOperation.catch(() => undefined);
        await preview.setFlashMode({ flashMode: 'off' });
      } catch {
      }
      try {
        await preview.stop();
      } catch (error) {
        console.warn('Native camera preview cleanup reported an issue:', error);
      }
    }

    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch (error) {
          console.warn('Camera track cleanup reported an issue:', error);
        }
      }
    }

    const video = $('cameraVideo');
    if (video) {
      video.srcObject = null;
      video.classList.remove('hidden');
    }

    document.documentElement.classList.remove('native-camera-active');
    document.body.classList.remove('native-camera-active');
    $('uploadPanel')?.classList.remove('native-camera-active');

    const stage = $('cameraStage');
    if (stage) stage.classList.add('hidden');
    restoreCameraStageToPanel();
    unlockNativeCameraPage();

    const flash = $('flashBtn');
    if (flash) {
      flash.disabled = true;
      flash.textContent = 'Light unavailable';
      flash.setAttribute('aria-pressed', 'false');
    }
    latestCameraFrame = null;
    latestCameraFrameTime = 0;

    const live = $('liveBtn');
    if (live) {
      live.setAttribute('aria-pressed', 'false');
      live.querySelector('strong').textContent = 'Live camera';
      live.querySelector('.live-action').textContent = 'OPEN';
    }
  })();

  cameraStopPromise = cleanup;
  try {
    await cleanup;
  } finally {
    if (cameraStopPromise === cleanup) cameraStopPromise = null;
  }
}

async function openLiveCamera() {
  if (isProcessing || cameraStartupInProgress) return false;

  cameraStartupInProgress = true;
  const generation = ++cameraGeneration;
  torchDesiredState = false;
  torchAppliedState = false;
  torchRequestId += 1;
  const liveButton = $('liveBtn');
  liveButton.disabled = true;

  try {
    const isNativeAndroid = Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
    if (!isNativeAndroid && !navigator.mediaDevices?.getUserMedia) {
      showStatus('Live camera is not available in this app environment.', 'error');
      return false;
    }

    if (!modelsReady) {
      const ready = await startModelWarmup();
      if (!ready || !modelsReady || generation !== cameraGeneration) return false;
    }

    await stopLiveCamera(false);
    if (generation !== cameraGeneration) return false;
    showStatus('Opening the rear camera…');
    const stage = $('cameraStage');
    const video = $('cameraVideo');
    const flash = $('flashBtn');

    try {
      stage.classList.remove('hidden');

      if (isNativeAndroid) {
        const cameraModule = await import('@capacitor-community/camera-preview');
        if (generation !== cameraGeneration) return false;
        const preview = cameraModule.CameraPreview;
        nativeCameraPreview = preview;
        video.classList.add('hidden');
        moveCameraStageToOverlay();

        document.documentElement.classList.add('native-camera-active');
        document.body.classList.add('native-camera-active');
        lockNativeCameraPage();

        updateCameraGuide();
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        if (generation !== cameraGeneration) return false;
        const frameRect = stage.getBoundingClientRect();
        if (frameRect.width < 160 || frameRect.height < 240) {
          throw new Error('The full-screen camera area is not ready yet.');
        }

        nativeCameraActive = true;
        await preview.start({
          position: 'rear',
          x: Math.round(frameRect.left),
          y: Math.round(frameRect.top),
          width: Math.round(frameRect.width),
          height: Math.round(frameRect.height),
          toBack: true,
          disableAudio: true,
          enableZoom: true,
          lockAndroidOrientation: false
        });

        if (generation !== cameraGeneration) {
          try {
            await preview.stop();
          } catch {
          }
          if (nativeCameraPreview === preview) nativeCameraPreview = null;
          nativeCameraActive = false;
          return false;
        }

        let modes = [];
        try {
          const supported = await preview.getSupportedFlashModes();
          modes = Array.isArray(supported?.result) ? supported.result : [];
        } catch {
          modes = [];
        }
        const hasTorch = modes.includes('torch');
        flash.disabled = !hasTorch;
        flash.textContent = hasTorch ? 'Turn light on' : 'Light unavailable';
        $('cameraHint').textContent =
          'Only plates inside the green frame are scanned. Hold the plate steady.';
      } else {
        video.classList.remove('hidden');
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1920 },
            height: { ideal: 1080 }
          }
        });
        if (generation !== cameraGeneration) {
          for (const track of stream.getTracks()) track.stop();
          return false;
        }

        cameraStream = stream;
        video.srcObject = stream;
        await video.play();
        if (generation !== cameraGeneration) return false;
        updateCameraFrameLayout();
        updateCameraGuide();

        cameraTrack = stream.getVideoTracks()[0] || null;
        let capabilities = {};
        try {
          capabilities = cameraTrack?.getCapabilities?.() || {};
        } catch {
          capabilities = {};
        }
        const hasTorch = Boolean(capabilities.torch);
        flash.disabled = !hasTorch;
        flash.textContent = hasTorch ? 'Turn light on' : 'Light unavailable';
        $('cameraHint').textContent =
          'Hold the plate steady inside the frame. The camera closes as soon as it is detected.';
      }

      if (generation !== cameraGeneration) return false;
      const live = $('liveBtn');
      live.setAttribute('aria-pressed', 'true');
      live.querySelector('strong').textContent = 'Camera is open';
      live.querySelector('.live-action').textContent = 'CLOSE';
      showStatus('Live camera is ready. Hold a number plate steady in view.', 'success');
      startAutoRecognition();
      return true;
    } catch (error) {
      await stopLiveCamera(false);
      if (generation !== cameraGeneration) return false;
      const errorMessage = String(error?.message || '').trim();
      const permissionDenied = error?.name === 'NotAllowedError' ||
        /permission.*(denied|not granted)|denied.*permission/i.test(errorMessage);
      const message = permissionDenied
        ? 'Camera access is blocked. Enable Camera permission for OCR Offline in Android app settings, then try again.'
        : error?.name === 'NotFoundError'
          ? 'No rear camera was found on this device.'
          : 'Camera could not start: ' + (errorMessage || 'The camera service did not provide an error detail.');
      console.warn('Live camera startup failed:', error);
      showStatus(message, 'error');
      return false;
    }
  } finally {
    cameraStartupInProgress = false;
    liveButton.disabled = false;
  }
}


function cameraBoxOverlap(a, b) {
  if (!a || !b) return 0;
  const x1 = Math.max(a.x1, b.x1);
  const y1 = Math.max(a.y1, b.y1);
  const x2 = Math.min(a.x2, b.x2);
  const y2 = Math.min(a.y2, b.y2);
  const intersection = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const areaA = Math.max(0, a.x2 - a.x1) * Math.max(0, a.y2 - a.y1);
  const areaB = Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1);
  const union = areaA + areaB - intersection;
  return union > 0 ? intersection / union : 0;
}

async function canvasFromBase64Image(value) {
  const encoded = String(value || '').includes(',')
    ? String(value).slice(String(value).indexOf(',') + 1)
    : String(value || '');
  if (!encoded) throw new Error('The camera returned an empty frame.');

  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  const blob = new Blob([bytes], { type: 'image/jpeg' });
  let bitmap;
  if (typeof createImageBitmap === 'function') {
    bitmap = await createImageBitmap(blob);
  } else {
    const objectUrl = URL.createObjectURL(blob);
    try {
      const image = new Image();
      image.src = objectUrl;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      canvas.getContext('2d').drawImage(image, 0, 0);
      return canvas;
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  bitmap.close?.();
  return canvas;
}

async function captureCameraFrameSample(quality = 94) {
  let frame = null;

  if (nativeCameraActive && nativeCameraPreview) {
    const sample = await nativeCameraPreview.captureSample({ quality });
    frame = await canvasFromBase64Image(sample?.value);
  } else {
    const video = $('cameraVideo');
    if (!cameraStream || !video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
      return null;
    }

    frame = document.createElement('canvas');
    frame.width = video.videoWidth;
    frame.height = video.videoHeight;
    frame.getContext('2d', { willReadFrequently: true }).drawImage(video, 0, 0);
  }

  return frame;
}

function cropCameraFrameToGuide(sourceFrame) {
  if (!sourceFrame?.width || !sourceFrame?.height) return null;
  const bounds = getGuideCropBounds(
    sourceFrame.width,
    sourceFrame.height,
    cameraGuideBox
  );
  if (!bounds) return null;
  if (
    bounds.x === 0 &&
    bounds.y === 0 &&
    bounds.width === sourceFrame.width &&
    bounds.height === sourceFrame.height
  ) return sourceFrame;

  const crop = document.createElement('canvas');
  crop.width = bounds.width;
  crop.height = bounds.height;
  const context = crop.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(
    sourceFrame,
    bounds.x,
    bounds.y,
    bounds.width,
    bounds.height,
    0,
    0,
    bounds.width,
    bounds.height
  );
  return crop;
}

async function captureCameraStill(fallbackFrame = null) {
  if (fallbackFrame?.width > 0 && fallbackFrame?.height > 0) return fallbackFrame;

  const sample = await captureCameraFrameSample(92);
  return cropCameraFrameToGuide(sample);
}


function drawAutoRecognitionFrame(sourceFrame) {
  if (!sourceFrame?.width || !sourceFrame?.height) return null;

  const maxSide = 1920;
  const scale = Math.min(1, maxSide / Math.max(sourceFrame.width, sourceFrame.height));
  const width = Math.max(1, Math.round(sourceFrame.width * scale));
  const height = Math.max(1, Math.round(sourceFrame.height * scale));

  if (!autoFrameCanvas) autoFrameCanvas = document.createElement('canvas');
  if (autoFrameCanvas.width !== width) autoFrameCanvas.width = width;
  if (autoFrameCanvas.height !== height) autoFrameCanvas.height = height;

  const context = autoFrameCanvas.getContext('2d', { willReadFrequently: true });
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(sourceFrame, 0, 0, width, height);
  return autoFrameCanvas;
}

async function scanAutoRecognitionFrame() {
  if (!autoRecognitionEnabled || !isLiveCameraActive() || autoDetectionBusy) return;
  autoDetectionBusy = true;

  try {
    const cameraFrame = await captureCameraFrameSample(94);
    if (!cameraFrame) {
      showStatus('Camera is adjusting. Keep the plate in view…');
    } else {
      const guideFrame = cropCameraFrameToGuide(cameraFrame);
      if (!guideFrame) throw new Error('The green camera frame could not be read.');
      latestCameraFrame = guideFrame;
      latestCameraFrameTime = Date.now();

      const detectionFrame = drawAutoRecognitionFrame(guideFrame);
      const { detectLiveCameraCandidates, verifyLiveCameraCandidate } =
        await import('./anpr/live-camera-engine.js');
      autoDetectionFrames += 1;
      const candidates = await detectLiveCameraCandidates(
        detectionFrame,
        autoDetectionFrames,
        () => {},
        autoRecoveryActive ? autoRecoveryRegionIndex : null
      );
      const candidate = candidates
        .filter((item) => {
          const width = item.box.x2 - item.box.x1;
          const height = item.box.y2 - item.box.y1;
          const ratio = width / Math.max(1, height);
          const minimumScore = item.candidate_source === 'live-recovery-tile'
            ? 0.18
            : LIVE_CAMERA_DETECTION_THRESHOLD;
          return item.detection_score >= minimumScore &&
            width >= 20 &&
            height >= 6 &&
            ratio >= 1.2 &&
            ratio <= 9 &&
            isLiveDetectionInsideGuide(
              item.box,
              detectionFrame.width,
              detectionFrame.height,
              { left: 0, top: 0, right: 1, bottom: 1 }
            );
        })
        .sort((a, b) => b.detection_score - a.detection_score)[0];

      if (!autoRecognitionEnabled || !isLiveCameraActive()) return;

      if (candidate) {
        autoRecoveryMisses = 0;
        if (candidate.candidate_source === 'live-recovery-tile') {
          autoRecoveryActive = true;
          autoRecoveryRegionIndex = Number.isInteger(candidate.recovery_region_index)
            ? candidate.recovery_region_index
            : Math.floor(autoDetectionFrames / 3) % 4;
        }

        if (autoPreviousBox && cameraBoxOverlap(autoPreviousBox, candidate.box) >= 0.30) {
          autoPreviousStreak += 1;
        } else {
          autoPreviousStreak = 1;
        }
        autoPreviousBox = candidate.box;

        if (
          !autoCaptureClaimed &&
          autoDetectionFrames >= autoNextOCRFrame &&
          shouldCaptureLivePlate(
            candidate.detection_score,
            autoPreviousStreak,
            candidate.candidate_source === 'live-recovery-tile' ? 0.18 : LIVE_CAMERA_DETECTION_THRESHOLD
          )
        ) {
          showStatus('Plate located. Reading its characters…', 'success');
          const sourceCandidate = scaleLiveDetectionToFrame(
            candidate,
            guideFrame.width,
            guideFrame.height,
            detectionFrame.width,
            detectionFrame.height
          );
          const reading = sourceCandidate
            ? await verifyLiveCameraCandidate(guideFrame, sourceCandidate, () => {})
            : null;

          if (!autoRecognitionEnabled || !isLiveCameraActive()) return;

          if (reading?.verified) {
            autoCaptureClaimed = true;
            autoRecognitionEnabled = false;
            if (autoDetectionTimer !== null) {
              window.clearTimeout(autoDetectionTimer);
              autoDetectionTimer = null;
            }
            showStatus('Plate verified. Closing the camera and scanning…', 'success');
            await captureLivePhoto(true, guideFrame, reading);
            return;
          }

          autoNextOCRFrame = autoDetectionFrames + 6;
          showStatus('Plate found. Improving the character reading…');
        } else {
          showStatus('Plate found. Confirming it…');
        }
      } else {
        if (autoRecoveryActive) {
          autoRecoveryMisses += 1;
          if (autoRecoveryMisses >= 2) {
            autoRecoveryActive = false;
            autoRecoveryMisses = 0;
            autoPreviousBox = null;
            autoPreviousStreak = 0;
          }
        } else {
          autoPreviousBox = null;
          autoPreviousStreak = 0;
        }
        autoNextOCRFrame = 0;
        showStatus('Looking for a number plate inside the green frame…');
      }
    }
  } catch (error) {
    autoDetectionFailures += 1;
    console.warn('Live camera frame check failed; retrying:', error);
    showStatus(autoDetectionFailures >= 4
      ? 'Camera is adjusting. Keep the plate in view…'
      : 'Adjusting the live camera…');
  } finally {
    autoDetectionBusy = false;
  }

  if (autoRecognitionEnabled && isLiveCameraActive()) {
    const delay = autoDetectionFailures ? 220 : 70;
    autoDetectionTimer = window.setTimeout(scanAutoRecognitionFrame, delay);
  }
}

function startAutoRecognition() {
  if (isProcessing || !isLiveCameraActive() || !modelsReady || autoRecognitionEnabled) return;
  autoCaptureClaimed = false;
  autoRecognitionEnabled = true;
  autoDetectionFailures = 0;
  autoDetectionFrames = 0;
  autoPreviousBox = null;
  autoPreviousStreak = 0;
  autoRecoveryActive = false;
  autoRecoveryRegionIndex = 0;
  autoRecoveryMisses = 0;
  autoNextOCRFrame = 0;
  latestCameraFrame = null;
  latestCameraFrameTime = 0;
  showStatus('Live camera is ready. Searching inside the green frame…', 'success');
  scanAutoRecognitionFrame();
}

function toggleCameraLight() {
  const flash = $('flashBtn');
  if (!flash || flash.disabled || !isLiveCameraActive()) return;

  const next = !torchDesiredState;
  torchDesiredState = next;
  const requestId = ++torchRequestId;

  flash.textContent = next ? 'Turn light off' : 'Turn light on';
  flash.setAttribute('aria-pressed', next ? 'true' : 'false');

  const operation = torchOperation
    .catch(() => undefined)
    .then(async () => {
      if (requestId !== torchRequestId || !isLiveCameraActive()) return;

      if (nativeCameraActive && nativeCameraPreview) {
        await nativeCameraPreview.setFlashMode({ flashMode: next ? 'torch' : 'off' });
      } else if (cameraTrack) {
        await cameraTrack.applyConstraints({ advanced: [{ torch: next }] });
      } else {
        throw new Error('Flashlight control is unavailable.');
      }

      torchAppliedState = next;
    })
    .catch((error) => {
      console.warn('Camera torch could not be changed:', error);
      if (requestId === torchRequestId) {
        torchDesiredState = torchAppliedState;
        flash.textContent = torchAppliedState ? 'Turn light off' : 'Turn light on';
        flash.setAttribute('aria-pressed', torchAppliedState ? 'true' : 'false');
        showToast('Flashlight control is not supported by this camera.');
      }
    });

  torchOperation = operation;
  return operation;
}

function clampCameraValue(value, min = 0.01, max = 0.99) {
  return Math.max(min, Math.min(max, value));
}

function updateCameraGuide() {
  const guide = $('cameraGuide');
  if (!guide) return;
  guide.style.left = (cameraGuideBox.left * 100) + '%';
  guide.style.top = (cameraGuideBox.top * 100) + '%';
  guide.style.width = ((cameraGuideBox.right - cameraGuideBox.left) * 100) + '%';
  guide.style.height = ((cameraGuideBox.bottom - cameraGuideBox.top) * 100) + '%';
}

function updateCameraFrameLayout(width = 0, height = 0) {
  const video = $('cameraVideo');
  const frame = $('cameraFrame');
  if (!frame) return;

  const frameWidth = Number(width) || video?.videoWidth || 0;
  const frameHeight = Number(height) || video?.videoHeight || 0;
  if (frameWidth < 1 || frameHeight < 1) return;

  frame.style.width = '100%';
  frame.style.aspectRatio = frameWidth + ' / ' + frameHeight;
  cameraGuideBox = { left: 0, top: 0, right: 1, bottom: 1 };
  updateCameraGuide();
}

function beginCameraGuideDrag(event) {
  const handle = event.target.closest('[data-corner]');
  if (!handle) return;
  event.preventDefault();
  event.stopPropagation();
  cameraGuideDrag = { corner: handle.dataset.corner, pointerId: event.pointerId };
  handle.setPointerCapture?.(event.pointerId);
}

function moveCameraGuideDrag(event) {
  if (!cameraGuideDrag || event.pointerId !== cameraGuideDrag.pointerId) return;
  const rect = $('cameraFrame').getBoundingClientRect();
  const x = clampCameraValue((event.clientX - rect.left) / rect.width);
  const y = clampCameraValue((event.clientY - rect.top) / rect.height);
  const minWidth = 0.14;
  const minHeight = 0.06;
  const corner = cameraGuideDrag.corner;

  if (corner.includes('left')) cameraGuideBox.left = Math.min(x, cameraGuideBox.right - minWidth);
  if (corner.includes('right')) cameraGuideBox.right = Math.max(x, cameraGuideBox.left + minWidth);
  if (corner.includes('top')) cameraGuideBox.top = Math.min(y, cameraGuideBox.bottom - minHeight);
  if (corner.includes('bottom')) cameraGuideBox.bottom = Math.max(y, cameraGuideBox.top + minHeight);
  updateCameraGuide();
}

function endCameraGuideDrag(event) {
  if (cameraGuideDrag && event.pointerId === cameraGuideDrag.pointerId) cameraGuideDrag = null;
}

async function captureLivePhoto(
  autoCapture = false,
  suppliedSampleFrame = null,
  verifiedLivePlate = null
) {
  if (!isLiveCameraActive()) {
    showStatus('The camera is not open.', 'error');
    return;
  }
  if (liveCaptureInProgress) return;

  liveCaptureInProgress = true;
  const restartAutoRecognition = autoCapture || autoRecognitionEnabled;
  stopAutoRecognition();
  let shouldRestartSearch = false;

  try {
    let sourceFrame = null;
    try {
      sourceFrame = await captureCameraStill(suppliedSampleFrame);
    } catch (error) {
      console.warn('Could not capture the live camera frame:', error);
      showStatus(error.message || 'The camera frame could not be captured. Try again.', 'error');
      shouldRestartSearch = restartAutoRecognition;
      return;
    }

    if (!sourceFrame?.width || !sourceFrame?.height) {
      showStatus('The camera frame is not ready. Try again.', 'error');
      shouldRestartSearch = restartAutoRecognition;
      return;
    }

    const blob = await new Promise((resolve) => {
      sourceFrame.toBlob(resolve, 'image/jpeg', 0.98);
    });
    if (!blob || blob.size === 0) {
      showStatus('The captured photo could not be saved. Try again.', 'error');
      shouldRestartSearch = restartAutoRecognition;
      return;
    }

    await stopLiveCamera();
    const file = new File([blob], 'live-capture-' + Date.now() + '.jpg', { type: 'image/jpeg' });
    const imageSaved = await handleFile(file);
    if (!imageSaved) {
      showStatus('The captured image could not be saved on this device. OCR was not started.', 'error');
      showToast('Image could not be saved');
      return;
    }

    showToast(autoCapture
      ? 'Plate verified. Camera closed. Scanning…'
      : 'Camera frame saved. Scanning…');

    await recognizePlate(verifiedLivePlate);
  } catch (error) {
    console.error('Live camera capture failed:', error);
    showStatus(error?.message || 'The live camera photo could not be processed.', 'error');
    shouldRestartSearch = restartAutoRecognition;
  } finally {
    liveCaptureInProgress = false;
    if (shouldRestartSearch && isLiveCameraActive() && !isProcessing) {
      startAutoRecognition();
    }
  }
}


function modelScorePercent(plate) {
  const value = typeof plate.character_score === 'number' && Number.isFinite(plate.character_score)
    ? plate.character_score
    : null;
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(Math.max(0, Math.min(1, value)) * 100);
}

function databaseStatusLabel(status) {
  const labels = {
    NEWLY_SAVED: 'NEWLY SAVED',
    ALREADY_SAVED: 'ALREADY SAVED',
    NOT_SAVED: 'NOT SAVED',
    UNAVAILABLE: 'LOCAL DATABASE UNAVAILABLE'
  };

  return labels[status] || 'DATABASE CHECK PENDING';
}

function animateScore(valueElement, target) {
  if (target === null) {
    valueElement.textContent = '—';
    return;
  }
  const duration = 620;
  const started = performance.now();
  const tick = (now) => {
    const progress = Math.min(1, (now - started) / duration);
    const eased = 1 - Math.pow(1 - progress, 3);
    valueElement.textContent = Math.round(target * eased) + '%';
    if (progress < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}


function createPlateCard(plate, index) {
  const card = document.createElement('article');
  card.className = 'plate-card';

  const identity = document.createElement('div');
  identity.className = 'plate-identity';

  const ordinal = document.createElement('span');
  ordinal.className = 'plate-ordinal';
  ordinal.textContent = 'PLATE ' + (index + 1);

  const text = document.createElement('div');
  text.className = 'plate-number';
  text.textContent = plate.text || '—';
  identity.append(ordinal, text);

  const accuracy = modelScorePercent(plate);
  const scorePanel = document.createElement('div');
  scorePanel.className = 'score-panel';

  const scoreHeader = document.createElement('div');
  scoreHeader.className = 'score-header';

  const label = document.createElement('span');
  label.className = 'score-label';
  label.textContent = 'CHARACTER CONFIDENCE · EST.';

  const value = document.createElement('strong');
  value.className = 'score-value';
  value.textContent = accuracy === null ? '—' : '0%';

  scoreHeader.append(label, value);

  const track = document.createElement('div');
  track.className = 'score-track';
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-label', 'Model score');
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', '100');
  track.setAttribute('aria-valuenow', String(accuracy ?? 0));

  const fill = document.createElement('span');
  fill.className = 'score-fill';
  fill.style.width = '0%';
  track.append(fill);
  scorePanel.append(scoreHeader, track);
  const databaseStatus = document.createElement('p');
  databaseStatus.className = 'database-save-status';
  databaseStatus.dataset.status = plate.databaseStatus || 'PENDING';
  databaseStatus.textContent = databaseStatusLabel(plate.databaseStatus);

  card.append(identity, scorePanel, databaseStatus);

  const scoreNote = document.createElement('p');
  scoreNote.className = 'score-note';
  scoreNote.textContent = 'Mean OCR model score for the decoded characters; not a verified probability.';
  card.append(scoreNote);

  if (accuracy !== null && accuracy < 70) {
    const warning = document.createElement('p');
    warning.className = 'confidence-warning';
    warning.textContent = 'Unsure about this number plate.';
    card.append(warning);
  }

  requestAnimationFrame(() => {
    fill.style.width = (accuracy ?? 0) + '%';
    animateScore(value, accuracy);
  });

  return card;
}

function appendProgressResult(plate, completed, total) {
  lastResults = deduplicatePlateResults([...lastResults, plate]);
  $('emptyState').classList.add('hidden');
  $('resultNotice').classList.add('hidden');
  plateResults.replaceChildren();
  lastResults.forEach((item, index) => {
    plateResults.appendChild(createPlateCard(item, index));
  });
  setResultSummary(completed + ' of ' + total + ' plates processed');
  $('copyBtn').disabled = !lastResults.some((item) => item.text);
  showStatus('Reading plates… ' + completed + ' of ' + total);
}

function renderResults(data, options = {}) {
  lastResults = deduplicatePlateResults(data.plates);

  const verifiedLivePlate = options.verifiedLivePlate;
  if (verifiedLivePlate?.verified && verifiedLivePlate.text) {
    const matchingIndex = lastResults.findIndex((plate) =>
      cameraBoxOverlap(plate.box, verifiedLivePlate.box) >= 0.12
    );
    const trustedLiveResult = {
      ...verifiedLivePlate,
      candidate_source: 'live-camera-verified',
      human_verification_required: true
    };

    if (matchingIndex >= 0) {
      lastResults[matchingIndex] = {
        ...lastResults[matchingIndex],
        ...trustedLiveResult
      };
    } else if (lastResults.length === 1) {
      lastResults[0] = trustedLiveResult;
    } else {
      lastResults.unshift(trustedLiveResult);
    }
  }

  plateResults.replaceChildren();

  if (lastResults.length === 0) {
    $('emptyState').classList.add('hidden');
    $('resultNotice').classList.remove('hidden');
    setResultSummary('No plate detected');
    $('resultNotice').textContent = 'This image is not a number plate.';
    showStatus('Scan complete.', 'success');
    $('copyBtn').disabled = true;
    drawPreview([]);
    persistCurrentState();
    return;
  }

  $('emptyState').classList.add('hidden');
  $('resultNotice').classList.add('hidden');
  setResultSummary(lastResults.length + (lastResults.length === 1 ? ' plate detected' : ' plates detected'));
  lastResults.forEach((plate, index) => {
    plateResults.appendChild(createPlateCard(plate, index));
  });

  $('copyBtn').disabled = !lastResults.some((plate) => plate.text);
  if (!options.partial) {
    showStatus('Scan complete.', 'success');
    drawPreview(lastResults);
    persistCurrentState();
  }
}


async function saveFinalResultsToDatabase(runToken, shouldSync = true) {
  await plateDatabaseReady;

  if (runToken !== activeRunToken) return;

  const savedResults = [];

  for (const plate of lastResults) {
    if (runToken !== activeRunToken) return;

    try {
      const result = await saveRecognizedPlate(
        plate.text,
        modelScorePercent(plate)
      );

      savedResults.push({
        ...plate,
        databaseStatus: result.status
      });
    } catch (error) {
      console.warn('Could not save the recognized plate locally:', error);
      savedResults.push({
        ...plate,
        databaseStatus: 'NOT_SAVED'
      });
    }
  }

  if (runToken !== activeRunToken) return;

  lastResults = savedResults;

  const cards = plateResults.querySelectorAll('.plate-card');
  cards.forEach((card, index) => {
    const status = card.querySelector('.database-save-status');

    if (status && savedResults[index]) {
      const state = savedResults[index].databaseStatus;
      status.dataset.status = state || 'PENDING';
      status.textContent = databaseStatusLabel(state);
    }
  });

  await persistCurrentState();

  if (shouldSync) {
    requestPlateSynchronization();
  }
}

function requestPlateSynchronization() {
  Promise.resolve(plateDatabaseReady)
    .then(() => syncAllPlates())
    .then((result) => {
      if (result?.synchronized) {
        if (result.uploaded > 0 || result.downloaded > 0) {
          showToast('Shared database synchronized');
        } else {
          showToast('Shared database connected');
        }
      }
    })
    .catch((error) => {
      console.warn('Shared plate synchronization will retry when the app reconnects:', error);
      showToast('Shared database unavailable. Scans remain saved on this phone.');
    });
}

async function recognizePlate(verifiedLivePlate = null) {
  if (!selectedFile || isProcessing) return;
  if (!modelsReady) {
    const ready = await startModelWarmup();
    if (!ready || !modelsReady) return;
  }

  const fileForRun = selectedFile;
  const runToken = ++activeRunToken;
  clearResults();
  setBusy(true);
  showStatus('Scanning…');

  try {
    let result;

    if (verifiedLivePlate?.verified && verifiedLivePlate.text) {
      showStatus('Live plate verified. Saving result…');
      result = {
        engine: 'browser-fast-alpr-live-camera',
        processing_location: 'device',
        human_verification_required: true,
        plates: [verifiedLivePlate]
      };
    } else {
      const { runBrowserAnpr } = await import('./anpr/browser-engine.js');
      const onRecognitionStatus = (message) => {
        if (runToken !== activeRunToken) return;
        $('processingText').textContent = message;
        showStatus(message);
      };
      const onPlateResult = (plate, completed, total) => {
        if (runToken !== activeRunToken) return;
        appendProgressResult(plate, completed, total);
      };

      result = await runBrowserAnpr(
        fileForRun,
        onRecognitionStatus,
        previewImage,
        onPlateResult
      );
    }

    if (runToken !== activeRunToken) return;
    renderResults(result);
    if (lastResults.length > 0) {
      await saveFinalResultsToDatabase(runToken);
      if (runToken !== activeRunToken) return;
      showToast('Scan complete');
    }
  } catch (error) {
    if (runToken !== activeRunToken) return;
    console.error('Number-plate recognition error:', error);
    showStatus(error.message || 'Scan failed.', 'error');
    showToast('Scan failed');
  } finally {
    if (runToken === activeRunToken) setBusy(false);
  }
}


function resultText() {
  return lastResults
    .map((plate) => String(plate.text || '').trim())
    .filter(Boolean)
    .join('\n');
}

async function copyResults() {
  const text = resultText();
  if (!text.trim()) return;

  try {
    await navigator.clipboard.writeText(text);
    showToast('Copied');
  } catch {
    showToast('Copy unavailable');
  }
}

dropZone.addEventListener('click', () => {
  if (!isProcessing) fileInput.click();
});

dropZone.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    if (!isProcessing) fileInput.click();
  }
});

fileInput.addEventListener('change', (event) => {
  handleFile(event.currentTarget.files && event.currentTarget.files[0]);
  event.currentTarget.value = '';
});

dropZone.addEventListener('dragover', (event) => {
  event.preventDefault();
  if (!isProcessing) dropZone.classList.add('dragging');
});

dropZone.addEventListener('dragleave', () => {
  dropZone.classList.remove('dragging');
});

dropZone.addEventListener('drop', (event) => {
  event.preventDefault();
  dropZone.classList.remove('dragging');

  if (!isProcessing && event.dataTransfer.files.length > 0) {
    handleFile(event.dataTransfer.files[0]);
  }
});

$('removeBtn').addEventListener('click', () => {
  if (!isProcessing) clearImage(true);
});

scanBtn.addEventListener('click', recognizePlate);
$('copyBtn').addEventListener('click', copyResults);
$('liveBtn').addEventListener('click', () => {
  if (isLiveCameraActive()) {
    stopLiveCamera();
    showStatus('Live camera closed.');
  } else {
    openLiveCamera();
  }
});
$('flashBtn').addEventListener('click', toggleCameraLight);
$('captureBtn').addEventListener('click', () => captureLivePhoto(false));
$('closeCameraBtn').addEventListener('click', async () => {
  await stopLiveCamera();
  showStatus('Live camera closed.');
});
$('cameraGuide').addEventListener('pointerdown', beginCameraGuideDrag);
window.addEventListener('pointermove', moveCameraGuideDrag);
window.addEventListener('pointerup', endCameraGuideDrag);
window.addEventListener('pointercancel', endCameraGuideDrag);

plateDatabaseReady = initializePlateDatabase().catch((error) => {
  console.warn('Local plate database initialization failed:', error);
  return null;
});

window.addEventListener('online', requestPlateSynchronization);
document.addEventListener('visibilitychange', () => {
  if (document.hidden && isLiveCameraActive()) {
    stopLiveCamera().catch((error) => console.warn('Camera cleanup after app backgrounding failed:', error));
    return;
  }
  if (!document.hidden) requestPlateSynchronization();
});

restoreSavedSession();
startModelWarmup();

requestPlateSynchronization();

window.addEventListener('beforeunload', () => {
  void stopLiveCamera().catch((error) => console.warn('Camera cleanup before closing failed:', error));
  if (previewUrl) URL.revokeObjectURL(previewUrl);
});
