import './style.css';
import { canReadDirectPlateCrop, getDetectionCropBounds, getGuideCropBounds } from './anpr/camera-crop.js';
import { deduplicatePlateResults } from './anpr/result-deduplication.js';
import { lookupVehicle } from './vehicle-registry.js';
import { buildOfficialExciseLookupUrl } from './official-excise.js';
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
let torchEnabled = false;
let autoRecognitionEnabled = false;
let autoDetectionBusy = false;
let autoDetectionTimer = null;
let autoPreviousBox = null;
let autoPreviousStreak = 0;
let autoFrameCanvas = null;
let cameraGuideBox = { left: 0.07, top: 0.35, right: 0.93, bottom: 0.65 };
let cameraGuideDrag = null;
let lockedCameraOrientation = null;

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
  stopLiveCamera();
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
  if (!selectedFile) return;
  try {
    const { saveBrowserState } = await import('./anpr/browser-engine.js');
    await saveBrowserState(selectedFile, lastResults);
  } catch (error) {
    console.warn('Could not save the current browser session:', error);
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

function handleFile(file) {
  if (!file || isProcessing) return;
  stopLiveCamera();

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
  previewUrl = URL.createObjectURL(file);

  $('fileName').textContent = file.name;
  $('fileSize').textContent = formatSize(file.size);
  fileDetails.classList.remove('hidden');

  scanBtn.disabled = isWarming || !modelsReady;
  showStatus('Image ready. Preparing the compact plate models…');
  setResultSummary('Ready to recognize');
  drawPreview();
  persistCurrentState();
  startModelWarmup();
}


function stopAutoRecognition() {
  autoRecognitionEnabled = false;
  autoDetectionBusy = false;
  autoPreviousBox = null;
  autoPreviousStreak = 0;
  if (autoDetectionTimer !== null) {
    window.clearTimeout(autoDetectionTimer);
    autoDetectionTimer = null;
  }
}

async function stopLiveCamera() {
  stopAutoRecognition();
  torchEnabled = false;
  if (cameraStream) {
    for (const track of cameraStream.getTracks()) track.stop();
    cameraStream = null;
  }
  cameraTrack = null;
  const video = $('cameraVideo');
  if (video) video.srcObject = null;
  try {
    screen.orientation?.unlock?.();
  } catch {
  }
  lockedCameraOrientation = null;
  const rotate = $('rotateBtn');
  if (rotate) rotate.textContent = 'Rotate view';
  const stage = $('cameraStage');
  if (stage) stage.classList.add('hidden');
  const flash = $('flashBtn');
  if (flash) {
    flash.disabled = true;
    flash.textContent = 'Light unavailable';
  }
  const live = $('liveBtn');
  if (live) {
    live.setAttribute('aria-pressed', 'false');
    live.querySelector('strong').textContent = 'Live camera';
    live.querySelector('.live-action').textContent = 'OPEN';
  }
}

async function openLiveCamera() {
  if (isProcessing) return false;
  if (!navigator.mediaDevices?.getUserMedia) {
    showStatus('Live camera is not available in this app environment.', 'error');
    return false;
  }

  if (!modelsReady) {
    const ready = await startModelWarmup();
    if (!ready || !modelsReady) return false;
  }

  await stopLiveCamera();
  showStatus('Requesting camera access…');
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1920 },
        height: { ideal: 1080 }
      }
    });

    const video = $('cameraVideo');
    video.srcObject = cameraStream;
    await video.play();
    updateCameraFrameLayout();

    cameraTrack = cameraStream.getVideoTracks()[0] || null;
    let capabilities = {};
    try {
      capabilities = cameraTrack?.getCapabilities?.() || {};
    } catch {
      capabilities = {};
    }

    const flash = $('flashBtn');
    flash.disabled = !capabilities.torch;
    flash.textContent = capabilities.torch ? 'Turn light on' : 'Light unavailable';
    $('cameraHint').textContent =
      'The green border follows the full camera frame. A detected plate closes the camera and starts scanning automatically.';

    $('cameraStage').classList.remove('hidden');
    const live = $('liveBtn');
    live.setAttribute('aria-pressed', 'true');
    live.querySelector('strong').textContent = 'Camera is open';
    live.querySelector('.live-action').textContent = 'CLOSE';
    showStatus('Live camera is open. Move it over a plate; it will capture and scan automatically.', 'success');
    startAutoRecognition();
    return true;
  } catch (error) {
    await stopLiveCamera();
    const message = error?.name === 'NotAllowedError'
      ? 'Camera permission was not granted.'
      : error?.name === 'NotFoundError'
        ? 'No rear or front camera was found on this device.'
        : error?.message || 'The live camera could not be started.';
    showStatus(message, 'error');
    return false;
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

function drawAutoRecognitionFrame() {
  const video = $('cameraVideo');
  if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;

  const maxSide = 800;
  const scale = Math.min(1, maxSide / Math.max(video.videoWidth, video.videoHeight));
  const width = Math.max(1, Math.round(video.videoWidth * scale));
  const height = Math.max(1, Math.round(video.videoHeight * scale));

  if (!autoFrameCanvas) autoFrameCanvas = document.createElement('canvas');
  if (autoFrameCanvas.width !== width) autoFrameCanvas.width = width;
  if (autoFrameCanvas.height !== height) autoFrameCanvas.height = height;

  const context = autoFrameCanvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(video, 0, 0, width, height);
  return autoFrameCanvas;
}

async function scanAutoRecognitionFrame() {
  if (!autoRecognitionEnabled || !cameraStream || autoDetectionBusy) return;
  autoDetectionBusy = true;

  try {
    const frame = drawAutoRecognitionFrame();
    if (!frame) {
      showStatus('Waiting for the live camera frame…');
    } else {
      const { detectBrowserPlateCandidates } = await import('./anpr/browser-engine.js');
      const candidates = await detectBrowserPlateCandidates(frame);
      const candidate = candidates
        .filter((item) => {
          const width = item.box.x2 - item.box.x1;
          const height = item.box.y2 - item.box.y1;
          const ratio = width / Math.max(1, height);
          return item.detection_score >= 0.42 && ratio >= 1.45 && ratio <= 9;
        })
        .sort((a, b) => b.detection_score - a.detection_score)[0];

      if (!autoRecognitionEnabled || !cameraStream) return;

      if (candidate) {
        if (autoPreviousBox && cameraBoxOverlap(autoPreviousBox, candidate.box) >= 0.30) {
          autoPreviousStreak += 1;
        } else {
          autoPreviousStreak = 1;
        }
        autoPreviousBox = candidate.box;

        if (candidate.detection_score >= 0.78 || autoPreviousStreak >= 2) {
          showStatus('Plate detected. Closing the camera and scanning automatically…', 'success');
          await captureLivePhoto(true, candidate.box, frame);
          return;
        }

        showStatus('Plate found. Confirming the camera detection…');
      } else {
        autoPreviousBox = null;
        autoPreviousStreak = 0;
        showStatus('Looking for a number plate…');
      }
    }
  } catch (error) {
    console.warn('Automatic plate detection could not process this camera frame:', error);
    showStatus('Auto recognition paused. Check camera access and try again.', 'error');
    stopAutoRecognition();
    return;
  } finally {
    autoDetectionBusy = false;
  }

  if (autoRecognitionEnabled && cameraStream) {
    autoDetectionTimer = window.setTimeout(scanAutoRecognitionFrame, 120);
  }
}

function startAutoRecognition() {
  if (isProcessing || !cameraStream || !modelsReady || autoRecognitionEnabled) return;
  autoRecognitionEnabled = true;
  autoPreviousBox = null;
  autoPreviousStreak = 0;
  showStatus('Live camera is open. Searching for a number plate…', 'success');
  scanAutoRecognitionFrame();
}

async function toggleCameraLight() {
  if (!cameraTrack) return;
  const flash = $('flashBtn');
  try {
    const next = !torchEnabled;
    await cameraTrack.applyConstraints({ advanced: [{ torch: next }] });
    torchEnabled = next;
    flash.textContent = torchEnabled ? 'Turn light off' : 'Turn light on';
  } catch (error) {
    torchEnabled = false;
    flash.textContent = 'Light unavailable';
    flash.disabled = true;
    showStatus('The camera opened, but this device does not support flashlight control here.', 'error');
  }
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

function updateCameraFrameLayout() {
  const video = $('cameraVideo');
  const frame = $('cameraFrame');
  if (!video?.videoWidth || !video?.videoHeight || !frame) return;
  frame.style.width = '100%';
  frame.style.aspectRatio = video.videoWidth + ' / ' + video.videoHeight;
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

async function toggleCameraOrientation() {
  const orientation = screen.orientation;
  const current = lockedCameraOrientation || (orientation?.type?.startsWith('landscape') ? 'landscape' : 'portrait');
  const next = current === 'landscape' ? 'portrait' : 'landscape';
  if (typeof orientation?.lock !== 'function') {
    showStatus('Rotate your phone to change the camera orientation on this device.', 'error');
    return;
  }
  try {
    await orientation.lock(next);
    lockedCameraOrientation = next;
    $('rotateBtn').textContent = next === 'landscape' ? 'Landscape view' : 'Portrait view';
    showStatus('Camera orientation changed to ' + next + '.', 'success');
    updateCameraFrameLayout();
  } catch {
    showStatus('Orientation locking is unavailable here. Rotate your phone; the camera will follow the device.', 'error');
  }
}

async function captureLivePhoto(autoCapture = false, detectedBox = null, detectionFrame = null) {
  const video = $('cameraVideo');
  if (!cameraStream || !video.videoWidth || !video.videoHeight) {
    showStatus('The camera is not ready yet. Try again in a moment.', 'error');
    return;
  }

  const bounds = detectedBox && detectionFrame?.width && detectionFrame?.height
    ? getDetectionCropBounds(
        video.videoWidth,
        video.videoHeight,
        detectedBox,
        detectionFrame.width,
        detectionFrame.height
      )
    : getGuideCropBounds(video.videoWidth, video.videoHeight, cameraGuideBox);

  if (!bounds) {
    showStatus('The camera crop could not be mapped. Reopen the camera and try again.', 'error');
    return;
  }

  const { x: sourceX, y: sourceY, width: sourceWidth, height: sourceHeight } = bounds;
  if (sourceWidth < 1 || sourceHeight < 1) {
    showStatus('The selected camera crop contains no image pixels. Adjust the green corners.', 'error');
    return;
  }

  const captureCanvas = document.createElement('canvas');
  captureCanvas.width = sourceWidth;
  captureCanvas.height = sourceHeight;
  const context = captureCanvas.getContext('2d');
  if (!context) {
    showStatus('The camera crop could not be prepared.', 'error');
    return;
  }

  context.drawImage(video, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, sourceWidth, sourceHeight);
  if (autoCapture) await stopLiveCamera();
  const blob = await new Promise((resolve) => captureCanvas.toBlob(resolve, 'image/png'));
  if (!blob || blob.size === 0) {
    showStatus('The cropped camera image could not be saved. Please capture it again.', 'error');
    return;
  }

  const file = new File([blob], 'live-capture-' + Date.now() + '.png', { type: 'image/png' });
  if (!autoCapture) await stopLiveCamera();
  handleFile(file);
  showToast(autoCapture
    ? 'Plate detected. Reading the original-resolution crop…'
    : 'Green-frame crop captured. Detecting the plate…');

  const fastReaderCrop = autoCapture && canReadDirectPlateCrop(captureCanvas)
    ? captureCanvas
    : null;
  await recognizePlate(fastReaderCrop, captureCanvas);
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


function createRegistryCheck(plate) {
  const section = document.createElement('section');
  section.className = 'registry-check';
  section.setAttribute('aria-label', 'Vehicle database lookup');

  const heading = document.createElement('div');
  heading.className = 'registry-heading';

  const title = document.createElement('span');
  title.className = 'registry-title';
  title.textContent = 'VEHICLE RECORD LOOKUP';

  const status = document.createElement('span');
  status.className = 'registry-status';
  status.textContent = 'CHECKING…';
  status.dataset.state = 'checking';
  heading.append(title, status);

  const fields = document.createElement('div');
  fields.className = 'registry-fields';

  const addField = (labelText, initialValue) => {
    const field = document.createElement('div');
    field.className = 'registry-field';
    const label = document.createElement('span');
    label.className = 'registry-field-label';
    label.textContent = labelText;
    const value = document.createElement('strong');
    value.className = 'registry-field-value';
    value.textContent = initialValue;
    field.append(label, value);
    fields.append(field);
    return value;
  };

  const databaseValue = addField('DATABASE', 'Checking…');
  const registrationValue = addField('REGISTRATION', 'Unverified');
  const makeValue = addField('MAKE', '—');
  const modelValue = addField('MODEL', '—');

  const note = document.createElement('p');
  note.className = 'registry-note';
  note.textContent = 'Automatic official database access is not available in this build. Open the official Excise portal and complete its security check to view the authoritative record.';

  const actions = document.createElement('div');
  actions.className = 'registry-actions';

  const registration = String(plate.text || '').trim();
  const copyButton = document.createElement('button');
  copyButton.className = 'registry-copy';
  copyButton.type = 'button';
  copyButton.textContent = 'Copy plate number';
  copyButton.disabled = !registration;
  copyButton.addEventListener('click', async () => {
    if (!registration) return;
    try {
      await navigator.clipboard.writeText(registration);
      showToast('Plate number copied');
    } catch {
      showToast('Copy is unavailable on this device');
    }
  });
  const officialLookup = document.createElement('a');
  officialLookup.className = 'registry-official-link';
  officialLookup.textContent = 'Open official Excise lookup';
  officialLookup.target = '_blank';
  officialLookup.rel = 'noopener noreferrer';
  officialLookup.href = buildOfficialExciseLookupUrl(registration) || '';
  if (!officialLookup.href) {
    officialLookup.removeAttribute('href');
    officialLookup.setAttribute('aria-disabled', 'true');
  } else {
    officialLookup.setAttribute('aria-label', 'Verify ' + registration + ' on the official Sindh Excise portal');
  }

  actions.append(copyButton, officialLookup);
  section.append(heading, fields, note, actions);

  lookupVehicle(registration).then((result) => {
    const databaseLabel = result.databaseStatus === 'EXISTS'
      ? 'SERVICE MATCH'
      : result.databaseStatus === 'NOT_FOUND'
        ? 'NO MATCH RETURNED'
        : 'NOT CONNECTED';

    databaseValue.textContent = databaseLabel;
    registrationValue.textContent = result.databaseStatus === 'EXISTS'
      ? (result.registrationStatus === 'REGISTERED' ? 'SERVICE SAYS REGISTERED' : 'SERVICE SAYS NOT REGISTERED')
      : 'UNVERIFIED';
    makeValue.textContent = result.databaseStatus === 'EXISTS' ? (result.make || '—') : '—';
    modelValue.textContent = result.databaseStatus === 'EXISTS' ? (result.model || '—') : '—';

    status.textContent = result.cacheHit ? 'SAVED RESULT' : databaseLabel;
    status.dataset.state = result.databaseStatus === 'EXISTS'
      ? 'found'
      : result.databaseStatus === 'NOT_FOUND'
        ? 'not-found'
        : 'unavailable';

    if (result.cacheHit && result.checkedAt) {
      const checkedDate = new Date(result.checkedAt);
      note.textContent = 'Saved lookup-service response · first checked ' + checkedDate.toLocaleString() +
        '. Reused locally; it may be out of date. Use the official Excise link to check the current record.';
    } else if (result.databaseStatus === 'UNAVAILABLE') {
      note.textContent = result.message || 'No automatic official Excise connection is configured. Use the official portal link to verify this plate.';
    } else if (result.databaseStatus === 'NOT_FOUND') {
      note.textContent = 'The connected lookup service returned no matching record. This does not prove the vehicle is unregistered. Check the official Excise portal.';
    } else {
      const checkedDate = result.checkedAt ? new Date(result.checkedAt).toLocaleString() : 'just now';
      note.textContent = 'Connected lookup service returned these details on ' + checkedDate +
        '. Confirm the current registration record on the official Excise portal.';
    }
  }).catch((error) => {
    console.warn('Vehicle database lookup failed:', error);
    databaseValue.textContent = 'DATABASE UNAVAILABLE';
    registrationValue.textContent = 'UNVERIFIED';
    status.textContent = 'DATABASE UNAVAILABLE';
    status.dataset.state = 'unavailable';
    note.textContent = 'The vehicle database could not be reached. No registration result was assumed.';
  });

  return section;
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
  databaseStatus.textContent = databaseStatusLabel(plate.databaseStatus);

  card.append(identity, scorePanel, databaseStatus, createRegistryCheck(plate));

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
      status.textContent = databaseStatusLabel(savedResults[index].databaseStatus);
    }
  });

  await persistCurrentState();

  if (shouldSync && navigator.onLine) {
    requestPlateSynchronization();
  }
}

function requestPlateSynchronization() {
  if (!navigator.onLine) return;

  Promise.resolve(plateDatabaseReady)
    .then(() => syncAllPlates())
    .then((result) => {
      if (result?.synchronized && (result.uploaded > 0 || result.downloaded > 0)) {
        showToast('Shared database synchronized');
      }
    })
    .catch((error) => {
      console.warn('Shared plate synchronization will retry when the app reconnects:', error);
    });
}

async function recognizePlate(preDetectedPlateCrop = null, imageOverride = null) {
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
    const { runBrowserAnpr, readDetectedPlateCrop } = await import('./anpr/browser-engine.js');
    const onRecognitionStatus = (message) => {
      if (runToken !== activeRunToken) return;
      $('processingText').textContent = message;
      showStatus(message);
    };
    const onPlateResult = (plate, completed, total) => {
      if (runToken !== activeRunToken) return;
      appendProgressResult(plate, completed, total);
    };

    let result;
    if (preDetectedPlateCrop && canReadDirectPlateCrop(preDetectedPlateCrop)) {
      try {
        result = await readDetectedPlateCrop(preDetectedPlateCrop, onRecognitionStatus);
      } catch (error) {
        if (!/cropped camera image is too small to recognize/i.test(String(error?.message || ''))) {
          throw error;
        }
        showStatus('Using full plate detection on the captured camera crop…');
        result = await runBrowserAnpr(fileForRun, onRecognitionStatus, imageOverride || previewImage, onPlateResult);
      }
    } else {
      result = await runBrowserAnpr(
        fileForRun,
        onRecognitionStatus,
        imageOverride || previewImage,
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
  if (cameraStream) {
    stopLiveCamera();
    showStatus('Live camera closed.');
  } else {
    openLiveCamera();
  }
});
$('flashBtn').addEventListener('click', toggleCameraLight);
$('captureBtn').addEventListener('click', () => captureLivePhoto(false));
$('rotateBtn').addEventListener('click', toggleCameraOrientation);
$('cameraGuide').addEventListener('pointerdown', beginCameraGuideDrag);
window.addEventListener('pointermove', moveCameraGuideDrag);
window.addEventListener('pointerup', endCameraGuideDrag);
window.addEventListener('pointercancel', endCameraGuideDrag);
screen.orientation?.addEventListener?.('change', updateCameraFrameLayout);

plateDatabaseReady = initializePlateDatabase().catch((error) => {
  console.warn('Local plate database initialization failed:', error);
  return null;
});

window.addEventListener('online', requestPlateSynchronization);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) requestPlateSynchronization();
});

restoreSavedSession();
startModelWarmup();

if (navigator.onLine) requestPlateSynchronization();

window.addEventListener('beforeunload', () => {
  stopLiveCamera();
  if (previewUrl) URL.revokeObjectURL(previewUrl);
});
