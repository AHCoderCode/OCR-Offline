import './style.css';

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
  const autoButton = $('autoBtn');
  if (autoButton) {
    autoButton.setAttribute('aria-pressed', 'false');
    autoButton.querySelector('strong').textContent = 'Auto recognition';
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
    $('cameraHint').textContent = capabilities.torch
      ? 'Centre the complete plate in the view. Use the light control when needed.'
      : 'Centre the complete plate in the view. Flashlight control is not available on this camera.';

    $('cameraStage').classList.remove('hidden');
    const live = $('liveBtn');
    live.setAttribute('aria-pressed', 'true');
    live.querySelector('strong').textContent = 'Camera is open';
    live.querySelector('.live-action').textContent = 'CLOSE';
    showStatus('Live camera ready. Capture & detect, or start Auto recognition.', 'success');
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

  const maxSide = 960;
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

        if (candidate.detection_score >= 0.72 || autoPreviousStreak >= 2) {
          showStatus('Number plate detected. Capturing and reading…', 'success');
          await captureLivePhoto(true);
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

async function startAutoRecognition() {
  if (isProcessing) return;
  if (autoRecognitionEnabled) {
    stopAutoRecognition();
    showStatus('Auto recognition stopped.', 'success');
    return;
  }

  if (!cameraStream) {
    const opened = await openLiveCamera();
    if (!opened) return;
  }

  if (!modelsReady) {
    const ready = await startModelWarmup();
    if (!ready || !modelsReady) return;
  }

  autoRecognitionEnabled = true;
  autoPreviousBox = null;
  autoPreviousStreak = 0;
  const button = $('autoBtn');
  button.setAttribute('aria-pressed', 'true');
  button.querySelector('strong').textContent = 'Stop auto recognition';
  showStatus('Auto recognition is running. Hold the complete plate in view.');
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

async function captureLivePhoto(autoCapture = false) {
  const video = $('cameraVideo');
  if (!cameraStream || !video.videoWidth || !video.videoHeight) {
    showStatus('The camera is not ready yet. Try again in a moment.', 'error');
    return;
  }

  const captureCanvas = document.createElement('canvas');
  captureCanvas.width = video.videoWidth;
  captureCanvas.height = video.videoHeight;
  const context = captureCanvas.getContext('2d');
  if (!context) {
    showStatus('The camera photo could not be prepared.', 'error');
    return;
  }

  context.drawImage(video, 0, 0, captureCanvas.width, captureCanvas.height);
  const blob = await new Promise((resolve) => captureCanvas.toBlob(resolve, 'image/jpeg', 0.94));
  if (!blob || blob.size === 0) {
    showStatus('The camera photo could not be saved. Please capture it again.', 'error');
    return;
  }

  const file = new File([blob], 'live-capture-' + Date.now() + '.jpg', { type: 'image/jpeg' });
  await stopLiveCamera();
  handleFile(file);
  showToast(autoCapture ? 'Plate captured. Reading now…' : 'Photo captured. Reading now…');
  await recognizePlate();
}

function modelScorePercent(plate) {
  const value = typeof plate.character_score === 'number' && Number.isFinite(plate.character_score)
    ? plate.character_score
    : null;
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(Math.max(0, Math.min(1, value)) * 100);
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
  card.append(identity, scorePanel);

  const scoreNote = document.createElement('p');
  scoreNote.className = 'score-note';
  scoreNote.textContent = 'Estimated from agreement across image variants; not a verified probability.';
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

function appendProgressResult(plate, total) {
  const index = lastResults.length;
  lastResults.push(plate);
  $('emptyState').classList.add('hidden');
  $('resultNotice').classList.add('hidden');
  plateResults.appendChild(createPlateCard(plate, index));
  setResultSummary(lastResults.length + ' of ' + total + ' plates read');
  $('copyBtn').disabled = !lastResults.some((item) => item.text);
  showStatus('Reading plates… ' + lastResults.length + ' of ' + total);
}

function renderResults(data, options = {}) {
  lastResults = Array.isArray(data.plates) ? data.plates : [];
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

async function recognizePlate() {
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
    const { runBrowserAnpr } = await import('./anpr/browser-engine.js');
    const result = await runBrowserAnpr(
      fileForRun,
      (message) => {
        if (runToken !== activeRunToken) return;
        $('processingText').textContent = message;
        showStatus(message);
      },
      previewImage,
      (plate, completed, total) => {
        if (runToken !== activeRunToken) return;
        appendProgressResult(plate, total);
      }
    );

    if (runToken !== activeRunToken) return;
    renderResults(result);
    if (lastResults.length > 0) showToast('Scan complete');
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
  if (cameraStream) stopLiveCamera();
  else openLiveCamera();
});
$('autoBtn').addEventListener('click', startAutoRecognition);
$('flashBtn').addEventListener('click', toggleCameraLight);
$('captureBtn').addEventListener('click', captureLivePhoto);
$('closeCameraBtn').addEventListener('click', stopLiveCamera);

restoreSavedSession();
startModelWarmup();

window.addEventListener('beforeunload', () => {
  stopLiveCamera();
  if (previewUrl) URL.revokeObjectURL(previewUrl);
});
