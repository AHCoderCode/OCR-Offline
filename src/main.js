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

const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const ALLOWED_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp'
]);

let selectedFile = null;
let previewUrl = null;
let isProcessing = false;
let isWarming = false;
let modelsReady = false;
let warmupPromise = null;
let lastResults = [];
let activeRunToken = 0;
let previewVersion = 0;
let toastTimer = null;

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
  $('resultSummary').textContent = message;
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
  $('emptyState').querySelector('strong').textContent = 'No recognition yet';
  $('emptyState').querySelector('span').textContent =
    'Choose a vehicle image, then run plate detection.';
  $('resultCount').textContent = '0 plates';
  setResultSummary('Waiting for an image');
  $('copyBtn').disabled = true;
  $('downloadBtn').disabled = true;
}

function releasePreview() {
  previewVersion += 1;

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

function drawPreview(plates = []) {
  if (!previewUrl) return;

  const version = previewVersion;
  const image = new Image();

  image.onload = () => {
    if (version !== previewVersion) return;

    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;

    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);

    context.lineWidth = Math.max(3, Math.round(image.naturalWidth / 650));
    context.font = 'bold ' + Math.max(18, Math.round(image.naturalWidth / 55)) + 'px Arial';

    for (const plate of plates) {
      if (!plate.box) continue;

      const x1 = Number(plate.box.x1);
      const y1 = Number(plate.box.y1);
      const x2 = Number(plate.box.x2);
      const y2 = Number(plate.box.y2);

      if (![x1, y1, x2, y2].every(Number.isFinite)) continue;

      context.strokeStyle = '#a99aff';
      context.strokeRect(x1, y1, x2 - x1, y2 - y1);

      const label = plate.text || 'UNREADABLE';
      const labelWidth = context.measureText(label).width + 18;
      const labelHeight = Math.max(28, Math.round(image.naturalWidth / 35));
      const labelY = Math.max(labelHeight, y1);

      context.fillStyle = '#7664dc';
      context.fillRect(x1, labelY - labelHeight, labelWidth, labelHeight);
      context.fillStyle = '#ffffff';
      context.fillText(label, x1 + 9, labelY - Math.round(labelHeight * 0.27));
    }

    $('imageDimensions').textContent =
      image.naturalWidth + ' × ' + image.naturalHeight;
    previewStage.classList.remove('hidden');
  };

  image.onerror = () => {
    if (version === previewVersion) {
      showStatus('The browser could not preview this image.', 'error');
    }
  };

  image.src = previewUrl;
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

  if (!ALLOWED_TYPES.has(file.type)) {
    showStatus('Please choose a JPG, PNG or WebP image.', 'error');
    return;
  }

  if (file.size > MAX_UPLOAD_BYTES) {
    showStatus('This image is larger than 4 MB. Choose a smaller image.', 'error');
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

function confidenceLabel(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 'Not available';
  }

  return Math.round(Math.max(0, Math.min(1, value)) * 100) + '% model score';
}

function createScore(label, value) {
  const wrapper = document.createElement('div');
  wrapper.className = 'score-item';

  const name = document.createElement('span');
  name.className = 'score-label';
  name.textContent = label;

  const score = document.createElement('strong');
  score.className = 'score-value';
  score.textContent = confidenceLabel(value);

  wrapper.append(name, score);
  return wrapper;
}

function createPlateCard(plate, index) {
  const card = document.createElement('article');
  card.className = 'plate-card';

  const top = document.createElement('div');
  top.className = 'plate-card-top';

  const number = document.createElement('span');
  number.className = 'plate-index';
  number.textContent = 'PLATE ' + String(index + 1).padStart(2, '0');

  const review = document.createElement('span');
  review.className = 'review-pill';
  review.textContent = 'Verify visually';

  top.append(number, review);

  const text = document.createElement('div');
  text.className = 'plate-number';
  text.textContent = plate.text || 'Characters unreadable';

  const scores = document.createElement('div');
  scores.className = 'score-grid';
  scores.append(
    createScore('Plate detection', plate.detection_score),
    createScore('Character recognition', plate.character_score)
  );

  const country = document.createElement('div');
  country.className = 'plate-location';

  if (plate.country_hint) {
    country.textContent = 'Visible country: ' + plate.country_hint +
      (plate.country_text ? ' · Label: ' + plate.country_text : '') +
      (typeof plate.country_score === 'number'
        ? ' · ' + confidenceLabel(plate.country_score)
        : '');
  } else {
    country.textContent = 'Visible country: not read from plate text';
  }

  const region = document.createElement('div');
  region.className = 'plate-location';
  if (plate.region_hint) {
    region.textContent = 'Visible region: ' + plate.region_hint +
      (plate.city_hint ? ' · ' + plate.city_hint : '') +
      (typeof plate.region_score === 'number'
        ? ' · ' + confidenceLabel(plate.region_score)
        : '');
  } else {
    region.textContent = 'Visible region: not read from plate text';
  }

  const visibleText = document.createElement('div');
  visibleText.className = 'plate-location';
  const visibleLines = Array.isArray(plate.visible_texts)
    ? plate.visible_texts
        .map((item) => String(item.text || '').trim())
        .filter(Boolean)
    : [];
  visibleText.textContent = visibleLines.length
    ? 'Visible text near plate: ' + visibleLines.join(' · ')
    : plate.label_ocr_error
      ? 'Nearby text OCR error: ' + plate.label_ocr_error
      : 'Visible text near plate: not read';

  const location = document.createElement('div');
  location.className = 'plate-location';

  if (plate.box) {
    location.textContent =
      'Image area: x ' + plate.box.x1 + '–' + plate.box.x2 +
      ', y ' + plate.box.y1 + '–' + plate.box.y2;
  } else {
    location.textContent = 'Image location unavailable';
  }

  const alternatives = Array.isArray(plate.alternative_texts)
    ? plate.alternative_texts.filter((value) => value && value !== plate.text)
    : [];

  if (alternatives.length > 0) {
    const alternativeLine = document.createElement('div');
    alternativeLine.className = 'plate-alternatives';

    const alternativeLabel = document.createElement('span');
    alternativeLabel.textContent = 'Other model readings: ';

    const alternativeValues = document.createElement('strong');
    alternativeValues.textContent = alternatives.join(' · ');

    alternativeLine.append(alternativeLabel, alternativeValues);
    card.append(top, text, scores, country, region, visibleText, alternativeLine, location);
  } else {
    card.append(top, text, scores, country, region, visibleText, location);
  }
  return card;
}

function renderResults(data) {
  lastResults = Array.isArray(data.plates) ? data.plates : [];
  plateResults.replaceChildren();

  const count = lastResults.length;
  $('resultCount').textContent = count + (count === 1 ? ' plate' : ' plates');

  if (count === 0) {
    $('emptyState').classList.remove('hidden');
    $('emptyState').querySelector('strong').textContent = 'No plate detected';
    $('emptyState').querySelector('span').textContent =
      'Try a sharper, closer image with the plate fully visible.';
    setResultSummary('No plate region found');
    showStatus('No number plate was detected in this image.', 'error');
    drawPreview([]);
    persistCurrentState();
    return;
  }

  $('emptyState').classList.add('hidden');
  setResultSummary(count + (count === 1 ? ' possible plate found' : ' possible plates found'));

  lastResults.forEach((plate, index) => {
    plateResults.appendChild(createPlateCard(plate, index));
  });

  $('copyBtn').disabled = !lastResults.some((plate) => plate.text);
  $('downloadBtn').disabled = lastResults.length === 0;

  showStatus(
    'Recognition finished. Check every character against the highlighted image.',
    'success'
  );

  drawPreview(lastResults);
  persistCurrentState();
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
  setResultSummary('Analyzing vehicle image…');
  showStatus('Detecting and reading the number plate…');

  try {
    const { runBrowserAnpr } = await import('./anpr/browser-engine.js');
    const result = await runBrowserAnpr(fileForRun, (message) => {
      if (runToken !== activeRunToken) return;
      $('processingText').textContent = message;
      showStatus(message);
    });

    if (runToken !== activeRunToken) return;
    renderResults(result);

    if (lastResults.length > 0) {
      showToast('Plate recognition complete. Nearby text is being checked separately.');

      import('./anpr/browser-engine.js')
        .then(({ enrichBrowserAnprLabels }) => enrichBrowserAnprLabels(
          fileForRun,
          result.plates,
          (message) => {
            if (runToken === activeRunToken) {
              showStatus('Nearby text: ' + message);
            }
          }
        ))
        .then((plates) => {
          if (runToken !== activeRunToken) return;
          renderResults({ plates });
          showStatus('Plate and nearby-text recognition finished. Verify the readings visually.', 'success');
        })
        .catch((error) => {
          if (runToken !== activeRunToken) return;
          console.warn('Nearby-text recognition unavailable:', error);
          showStatus('The plate was read. Nearby text could not be completed: ' +
            (error.message || 'recognition unavailable.'), 'error');
        });
    }
  } catch (error) {
    if (runToken !== activeRunToken) return;
    console.error('Number-plate recognition error:', error);
    setResultSummary('Recognition unavailable');
    showStatus(error.message || 'The recognition request failed.', 'error');
    showToast('Could not recognize this image.');
  } finally {
    if (runToken === activeRunToken) setBusy(false);
  }
}

function resultText() {
  return lastResults.map((plate, index) => {
    const text = plate.text || 'Unreadable';
    return 'Plate ' + (index + 1) +
      ': ' + text +
      '\nDetection score: ' + confidenceLabel(plate.detection_score) +
      '\nCharacter score: ' + confidenceLabel(plate.character_score) +
      '\nCountry: ' + (plate.country_hint || 'Not read from visible plate text') +
      (plate.country_text ? ' (' + plate.country_text + ')' : '') +
      '\nRegion: ' + (plate.region_hint || 'Not read from visible plate text') +
      (plate.city_hint ? ' (' + plate.city_hint + ')' : '') +
      '\nVisible text near plate: ' +
      (Array.isArray(plate.visible_texts)
        ? plate.visible_texts.map((item) => item.text).filter(Boolean).join(' · ')
        : 'Not read') +
      '\nHuman verification required';
  }).join('\n\n');
}

async function copyResults() {
  const text = resultText();

  if (!text.trim()) return;

  try {
    await navigator.clipboard.writeText(text);
    showToast('Recognition results copied.');
  } catch {
    showToast('Clipboard access is unavailable in this browser.');
  }
}

function downloadResults() {
  const text = resultText();

  if (!text.trim()) return;

  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');

  link.href = url;
  link.download = 'number-plate-recognition.txt';
  document.body.appendChild(link);
  link.click();
  link.remove();

  URL.revokeObjectURL(url);
  showToast('Results downloaded.');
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
$('downloadBtn').addEventListener('click', downloadResults);

restoreSavedSession();
startModelWarmup();

window.addEventListener('beforeunload', () => {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
});
