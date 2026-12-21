import * as ort from 'onnxruntime-web';
import { parse as parseYaml } from 'yaml';

const BASE_URL = import.meta.env.BASE_URL || './';
const localAsset = (path) => new URL(BASE_URL + path, window.location.href).toString();

const URLS = {
  detector: localAsset('models/yolo-v9-t-512-license-plates-end2end.onnx'),
  plateModel: localAsset('models/cct_s_v2_global_v4e3_a70.onnx'),
  plateConfigs: [
    localAsset('models/cct_s_v2_global_plate_config.yaml')
  ],
  englishModel: localAsset('models/PP-OCRv6_rec_small.onnx'),
  englishDict: localAsset('models/ppocrv6_dict.txt')
};

const CACHE_DB = 'browser-anpr-model-cache';
const DB_VERSION = 1;
const STORE = 'models';
const STATE_DB = 'browser-anpr-session';
const STATE_VERSION = 1;
const STATE_STORE = 'session';
const sessions = new Map();
const sessionRunQueues = new Map();
let plateConfigPromise;
let ortReady = false;

const REGION_LABELS = [
  ['KHYBERPAKHTUNKHWA', 'Khyber Pakhtunkhwa', null],
  ['AZADJAMMUKASHMIR', 'Azad Jammu and Kashmir', null],
  ['GILGITBALTISTAN', 'Gilgit-Baltistan', null],
  ['BALOCHISTAN', 'Balochistan', null],
  ['PESHAWAR', 'Khyber Pakhtunkhwa', 'Peshawar'],
  ['KARACHI', 'Sindh', 'Karachi'],
  ['QUETTA', 'Balochistan', 'Quetta'],
  ['LAHORE', 'Punjab', 'Lahore'],
  ['MULTAN', 'Punjab', 'Multan'],
  ['MUZAFFARABAD', 'Azad Jammu and Kashmir', 'Muzaffarabad'],
  ['ICT', 'Islamabad Capital Territory', 'Islamabad'],
  ['ISLAMABAD', 'Islamabad Capital Territory', 'Islamabad'],
  ['SINDH', 'Sindh', null],
  ['PUNJAB', 'Punjab', null],
  ['GILGIT', 'Gilgit-Baltistan', 'Gilgit']
];
const URDU_PAKISTAN = ['پاکستان', 'الباكستان', 'باكستان'];

function configureRuntime() {
  if (ortReady) return;
  ort.env.logLevel = 'error';
  const cores = Number(navigator.hardwareConcurrency || 1);
  ort.env.wasm.numThreads = window.crossOriginIsolated
    ? Math.max(1, Math.min(2, cores))
    : 1;
  ort.env.wasm.proxy = false;
  ort.env.wasm.wasmPaths = new URL(BASE_URL + 'wasm/', window.location.href).toString();
  ortReady = true;
}

function openDb() {
  return new Promise((resolve) => {
    if (!('indexedDB' in window)) return resolve(null);
    const request = indexedDB.open(CACHE_DB, DB_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) {
        request.result.createObjectStore(STORE);
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
}

function openStateDb() {
  return new Promise((resolve) => {
    if (!('indexedDB' in window)) return resolve(null);
    const request = indexedDB.open(STATE_DB, STATE_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STATE_STORE)) {
        request.result.createObjectStore(STATE_STORE);
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
}

function toArrayBuffer(value) {
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  }
  return null;
}

async function cacheRead(key) {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    const tx = db.transaction(STORE, 'readonly');
    const request = tx.objectStore(STORE).get(key);
    request.onsuccess = () => resolve(toArrayBuffer(request.result));
    request.onerror = () => resolve(null);
    tx.oncomplete = () => db.close();
    tx.onerror = () => {
      db.close();
      resolve(null);
    };
    tx.onabort = () => {
      db.close();
      resolve(null);
    };
  });
}

async function cacheWrite(key, value) {
  const db = await openDb();
  if (!db) {
    throw new Error('This browser could not open persistent storage for recognition models.');
  }

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => {
      db.close();
      resolve(true);
    };
    tx.onerror = () => {
      const error = tx.error || new Error('The browser could not save a recognition model.');
      db.close();
      reject(error);
    };
    tx.onabort = () => {
      const error = tx.error || new Error('The browser cancelled saving a recognition model.');
      db.close();
      reject(error);
    };
  });
}

export async function saveBrowserState(file, plates = []) {
  const db = await openStateDb();
  if (!db) return false;

  try {
    await navigator.storage?.persist?.();
  } catch {
  }

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STATE_STORE, 'readwrite');
    tx.objectStore(STATE_STORE).put({
      file,
      plates,
      updatedAt: Date.now()
    }, 'last-session');
    tx.oncomplete = () => {
      db.close();
      resolve(true);
    };
    tx.onerror = () => {
      const error = tx.error || new Error('The browser could not save this session.');
      db.close();
      reject(error);
    };
    tx.onabort = () => {
      const error = tx.error || new Error('The browser cancelled saving this session.');
      db.close();
      reject(error);
    };
  });
}

export async function restoreBrowserState() {
  const db = await openStateDb();
  if (!db) return null;
  return new Promise((resolve) => {
    const tx = db.transaction(STATE_STORE, 'readonly');
    const request = tx.objectStore(STATE_STORE).get('last-session');
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => resolve(null);
    tx.oncomplete = () => db.close();
    tx.onerror = () => {
      db.close();
      resolve(null);
    };
    tx.onabort = () => {
      db.close();
      resolve(null);
    };
  });
}

export async function clearBrowserState() {
  const db = await openStateDb();
  if (!db) return;
  await new Promise((resolve) => {
    const tx = db.transaction(STATE_STORE, 'readwrite');
    tx.objectStore(STATE_STORE).delete('last-session');
    tx.oncomplete = resolve;
    tx.onerror = resolve;
    tx.onabort = resolve;
  });
  db.close();
}
async function downloadBytes(url, label, onStatus) {
  const cached = await cacheRead(url);
  if (cached) return cached;
  onStatus?.('Downloading ' + label + ' for this browser…');
  let response;
  try {
    response = await fetch(url, { mode: 'cors', credentials: 'omit' });
  } catch (error) {
    throw new Error(label + ' could not be downloaded. The model host or your network blocked the browser request. Please check the connection and retry.');
  }
  if (!response.ok) throw new Error(label + ' download failed (' + response.status + ').');
  const bytes = await response.arrayBuffer();
  if (!bytes.byteLength) throw new Error(label + ' download was empty.');
  await cacheWrite(url, bytes);
  return bytes;
}

async function getSession(url, label, onStatus) {
  if (sessions.has(url)) return sessions.get(url);
  const pending = (async () => {
    configureRuntime();
    const bytes = await downloadBytes(url, label, onStatus);
    const options = {
      graphOptimizationLevel: 'all',
      enableCpuMemArena: true
    };

    // The compact English label recognizer is deliberately WASM-only.
    // Its shared session is invoked several times per image, and WebGPU has
    // produced session-state errors on this browser path. The plate models
    // can still use WebGPU when available.
    if (url !== URLS.englishModel && navigator.gpu?.requestAdapter) {
      try {
        const adapter = await navigator.gpu.requestAdapter();
        if (adapter) {
          try {
            return await ort.InferenceSession.create(new Uint8Array(bytes), {
              ...options,
              executionProviders: ['webgpu', 'wasm']
            });
          } catch (error) {
            console.warn('WebGPU session unavailable; using WebAssembly.', error);
          }
        }
      } catch (error) {
        console.warn('WebGPU adapter unavailable; using WebAssembly.', error);
      }
    }

    return ort.InferenceSession.create(new Uint8Array(bytes), {
      ...options,
      executionProviders: ['wasm']
    });
  })();
  sessions.set(url, pending);
  try {
    return await pending;
  } catch (error) {
    sessions.delete(url);
    throw error;
  }
}

function runWithSessionLock(key, session, feeds) {
  const previous = sessionRunQueues.get(key) || Promise.resolve();
  const run = previous.catch(() => {}).then(() => session.run(feeds));
  let queued;
  queued = run.finally(() => {
    if (sessionRunQueues.get(key) === queued) {
      sessionRunQueues.delete(key);
    }
  });
  sessionRunQueues.set(key, queued);
  return queued;
}

async function loadPlateConfig(onStatus) {
  if (!plateConfigPromise) {
    plateConfigPromise = (async () => {
      let lastError;
      for (const url of URLS.plateConfigs) {
        try {
          const cacheKey = 'config:' + url;
          const cached = await cacheRead(cacheKey);
          let configText;
          if (cached) {
            configText = new TextDecoder().decode(cached);
          } else {
            let response;
            try {
              response = await fetch(url, { mode: 'cors', credentials: 'omit' });
            } catch (error) {
              throw new Error('Plate OCR configuration could not be downloaded. The model host or your network blocked the browser request.');
            }
            if (!response.ok) throw new Error('Plate OCR configuration download failed (' + response.status + ').');
            configText = await response.text();
            await cacheWrite(cacheKey, new TextEncoder().encode(configText).buffer);
          }
          const config = parseYaml(configText);
          if (!config?.alphabet || !config?.img_height || !config?.img_width || !config?.max_plate_slots) {
            throw new Error('Plate OCR configuration is incomplete.');
          }
          return config;
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError || new Error('Plate OCR configuration is unavailable.');
    })();
  }
  onStatus?.('Preparing the plate recognition model…');
  try {
    return await plateConfigPromise;
  } catch (error) {
    plateConfigPromise = null;
    throw error;
  }
}

function canvasOf(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

async function fileToCanvas(file) {
  let source = null;
  let objectUrl = null;

  if (typeof createImageBitmap === 'function') {
    try {
      source = await createImageBitmap(file);
    } catch (error) {
      console.warn('Native image bitmap decoding failed; trying the WebView image decoder.', error);
    }
  }

  if (!source) {
    objectUrl = URL.createObjectURL(file);
    source = await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error(
        'Android could not decode this image. Please choose a standard JPG or PNG photo from your gallery.'
      ));
      image.src = objectUrl;
    });
  }

  try {
    const width = source.width || source.naturalWidth;
    const height = source.height || source.naturalHeight;
    if (!width || !height) {
      throw new Error('The selected image has invalid dimensions. Please choose another JPG or PNG photo.');
    }

    const canvas = canvasOf(width, height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) {
      throw new Error('Android could not prepare the image for recognition.');
    }
    context.drawImage(source, 0, 0, width, height);
    return canvas;
  } finally {
    if (typeof source.close === 'function') source.close();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

function pixelsOf(canvas) {
  return canvas.getContext('2d', { willReadFrequently: true })
    .getImageData(0, 0, canvas.width, canvas.height);
}

function resizeCanvas(source, width, height) {
  const canvas = canvasOf(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, width, height);
  return canvas;
}

function enhancedCanvas(source) {
  const canvas = canvasOf(source.width, source.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.filter = 'contrast(1.22) saturate(1.08)';
  ctx.drawImage(source, 0, 0);
  ctx.filter = 'none';
  return canvas;
}

function makePlateDetectorInput(image) {
  const size = 512;
  const ratio = Math.min(size / image.height, size / image.width);
  const resizedWidth = Math.max(1, Math.round(image.width * ratio));
  const resizedHeight = Math.max(1, Math.round(image.height * ratio));
  const padX = (size - resizedWidth) / 2;
  const padY = (size - resizedHeight) / 2;
  const letterbox = canvasOf(size, size);
  const ctx = letterbox.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = 'rgb(114,114,114)';
  ctx.fillRect(0, 0, size, size);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, Math.round(padX), Math.round(padY), resizedWidth, resizedHeight);

  const data = pixelsOf(letterbox).data;
  const plane = size * size;
  const tensorData = new Float32Array(plane * 3);
  for (let i = 0; i < plane; i += 1) {
    const p = i * 4;
    tensorData[i] = data[p] / 255;
    tensorData[plane + i] = data[p + 1] / 255;
    tensorData[plane * 2 + i] = data[p + 2] / 255;
  }
  return {
    tensor: new ort.Tensor('float32', tensorData, [1, 3, size, size]),
    ratio, padX, padY
  };
}

async function detectPlates(image, onStatus) {
  onStatus?.('Loading the vehicle plate detector…');
  const session = await getSession(URLS.detector, 'Plate detector', onStatus);
  const prepared = makePlateDetectorInput(image);
  const outputMap = await session.run({
    [session.inputNames[0]]: prepared.tensor
  });
  const output = outputMap[session.outputNames[0]];
  const values = output.data;
  const plates = [];

  for (let i = 0; i + 6 < values.length; i += 7) {
    if (output.dims.length === 3 && output.dims[0] > 1 && Number(values[i]) !== 0) continue;
    const score = Number(values[i + 6]);
    if (!Number.isFinite(score) || score < 0.55) continue;

    const box = {
      x1: Math.max(0, Math.round((values[i + 1] - prepared.padX) / prepared.ratio)),
      y1: Math.max(0, Math.round((values[i + 2] - prepared.padY) / prepared.ratio)),
      x2: Math.min(image.width, Math.round((values[i + 3] - prepared.padX) / prepared.ratio)),
      y2: Math.min(image.height, Math.round((values[i + 4] - prepared.padY) / prepared.ratio))
    };
    if (box.x2 - box.x1 >= 8 && box.y2 - box.y1 >= 5) {
      plates.push({ box, detection_score: score });
    }
  }
  const ordered = plates.sort((a, b) => a.box.y1 - b.box.y1 || a.box.x1 - b.box.x1);
  return ordered.filter((candidate) => {
    const candidateArea = Math.max(1,
      (candidate.box.x2 - candidate.box.x1) * (candidate.box.y2 - candidate.box.y1)
    );
    return !ordered.some((other) => {
      if (other === candidate) return false;
      const otherArea = Math.max(1,
        (other.box.x2 - other.box.x1) * (other.box.y2 - other.box.y1)
      );
      if (otherArea <= candidateArea * 2.5 || candidateArea / otherArea > 0.25) {
        return false;
      }
      const ix1 = Math.max(candidate.box.x1, other.box.x1);
      const iy1 = Math.max(candidate.box.y1, other.box.y1);
      const ix2 = Math.min(candidate.box.x2, other.box.x2);
      const iy2 = Math.min(candidate.box.y2, other.box.y2);
      const intersection = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
      return intersection / candidateArea >= 0.72;
    });
  });
}

function cropCanvas(source, box) {
  const x = Math.max(0, Math.floor(box.x1));
  const y = Math.max(0, Math.floor(box.y1));
  const width = Math.min(source.width - x, Math.ceil(box.x2 - box.x1));
  const height = Math.min(source.height - y, Math.ceil(box.y2 - box.y1));
  if (width < 1 || height < 1) return null;
  const canvas = canvasOf(width, height);
  canvas.getContext('2d', { willReadFrequently: true })
    .drawImage(source, x, y, width, height, 0, 0, width, height);
  return canvas;
}

function cropAffine(source, topLeft, topRight, bottomLeft, outputWidth = 360, outputHeight = 72) {
  const dx2 = topRight.x - topLeft.x;
  const dy2 = topRight.y - topLeft.y;
  const dx3 = bottomLeft.x - topLeft.x;
  const dy3 = bottomLeft.y - topLeft.y;
  const determinant = dx2 * dy3 - dx3 * dy2;
  if (Math.abs(determinant) < 0.001) return null;

  const a = outputWidth * dy3 / determinant;
  const c = -outputWidth * dx3 / determinant;
  const b = -outputHeight * dy2 / determinant;
  const d = outputHeight * dx2 / determinant;
  const e = -(a * topLeft.x + c * topLeft.y);
  const f = -(b * topLeft.x + d * topLeft.y);

  const canvas = canvasOf(outputWidth, outputHeight);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.setTransform(a, b, c, d, e, f);
  context.drawImage(source, 0, 0);
  return canvas;
}

function deskewLabelCrop(source, degrees = 8) {
  const radians = degrees * Math.PI / 180;
  const width = Math.ceil(
    Math.abs(source.width * Math.cos(radians)) +
    Math.abs(source.height * Math.sin(radians))
  );
  const height = Math.ceil(
    Math.abs(source.width * Math.sin(radians)) +
    Math.abs(source.height * Math.cos(radians))
  );
  const canvas = canvasOf(width, height);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.translate(width / 2, height / 2);
  context.rotate(radians);
  context.drawImage(source, -source.width / 2, -source.height / 2);
  return canvas;
}

function makePlateOcrInput(crop, config) {
  const width = Number(config.img_width);
  const height = Number(config.img_height);
  const channels = String(config.image_color_mode || 'grayscale').toLowerCase() === 'rgb' ? 3 : 1;
  const resized = config.keep_aspect_ratio
    ? (() => {
        const ratio = Math.min(width / crop.width, height / crop.height);
        const rw = Math.max(1, Math.round(crop.width * ratio));
        const rh = Math.max(1, Math.round(crop.height * ratio));
        return { canvas: resizeCanvas(crop, rw, rh), width: rw, height: rh };
      })()
    : { canvas: resizeCanvas(crop, width, height), width, height };

  const source = pixelsOf(resized.canvas).data;
  const tensorData = new Uint8Array(width * height * channels);
  const padding = config.padding_color;
  const paddingValues = Array.isArray(padding) ? padding : [padding ?? 114];
  const pad = Number(paddingValues[0]);
  const safePad = Number.isFinite(pad) ? Math.max(0, Math.min(255, pad)) : 114;
  if (channels === 1) {
    tensorData.fill(safePad);
  } else {
    const padG = Number.isFinite(Number(paddingValues[1])) ? Number(paddingValues[1]) : safePad;
    const padB = Number.isFinite(Number(paddingValues[2])) ? Number(paddingValues[2]) : safePad;
    for (let i = 0; i < tensorData.length; i += 3) {
      tensorData[i] = safePad;
      tensorData[i + 1] = padG;
      tensorData[i + 2] = padB;
    }
  }

  const offsetX = config.keep_aspect_ratio ? Math.floor((width - resized.width) / 2) : 0;
  const offsetY = config.keep_aspect_ratio ? Math.floor((height - resized.height) / 2) : 0;
  for (let y = 0; y < resized.height; y += 1) {
    for (let x = 0; x < resized.width; x += 1) {
      const src = (y * resized.width + x) * 4;
      const dst = ((y + offsetY) * width + x + offsetX) * channels;
      if (channels === 1) {
        tensorData[dst] = Math.round(source[src] * 0.299 + source[src + 1] * 0.587 + source[src + 2] * 0.114);
      } else {
        tensorData[dst] = source[src];
        tensorData[dst + 1] = source[src + 1];
        tensorData[dst + 2] = source[src + 2];
      }
    }
  }

  return new ort.Tensor('uint8', tensorData, [1, height, width, channels]);
}

function decodePlate(outputs, config, session) {
  const plateName = session.outputNames.find((name) => name.toLowerCase() === 'plate') || session.outputNames[0];
  const regionName = session.outputNames.find((name) => name.toLowerCase() === 'region');
  const data = outputs[plateName].data;
  const alphabet = Array.isArray(config.alphabet) ? config.alphabet : Array.from(String(config.alphabet));
  const slots = Number(config.max_plate_slots);
  const vocab = alphabet.length;
  if (!slots || !vocab || data.length < slots * vocab) {
    throw new Error('Plate OCR returned an unsupported model output.');
  }

  const chars = [];
  const scores = [];
  for (let slot = 0; slot < slots; slot += 1) {
    let bestIndex = 0;
    let best = -Infinity;
    for (let j = 0; j < vocab; j += 1) {
      const value = Number(data[slot * vocab + j]);
      if (value > best) {
        best = value;
        bestIndex = j;
      }
    }
    chars.push(alphabet[bestIndex]);
    scores.push(Math.max(0, Math.min(1, best)));
  }

  let text = chars.join('');
  const padChar = String(config.pad_char || '');
  if (padChar) {
    while (text.endsWith(padChar)) text = text.slice(0, -padChar.length);
  }

  let modelRegion = null;
  let modelRegionScore = null;
  if (regionName && Array.isArray(config.plate_regions) && config.plate_regions.length) {
    const regionData = outputs[regionName].data;
    let bestIndex = 0;
    let best = -Infinity;
    for (let i = 0; i < regionData.length; i += 1) {
      if (Number(regionData[i]) > best) {
        best = Number(regionData[i]);
        bestIndex = i;
      }
    }
    modelRegion = config.plate_regions[bestIndex] || null;
    modelRegionScore = Math.max(0, Math.min(1, best));
  }

  return {
    text,
    character_score: scores.length ? scores.reduce((sum, value) => sum + value, 0) / scores.length : null,
    model_region_hint: modelRegion,
    model_region_score: modelRegionScore
  };
}

async function readPlate(crop, config, onStatus) {
  const session = await getSession(URLS.plateModel, 'Plate character recognition', onStatus);
  const tensor = makePlateOcrInput(crop, config);
  const outputs = await session.run({ [session.inputNames[0]]: tensor });
  return decodePlate(outputs, config, session);
}

async function getDictionary(url, key, onStatus) {
  const cached = await cacheRead(key);
  if (cached) return new TextDecoder().decode(cached);
  onStatus?.('Loading the ' + key.split(':').pop() + ' OCR dictionary…');
  const response = await fetch(url, { mode: 'cors', credentials: 'omit' });
  if (!response.ok) throw new Error('OCR character dictionary download failed.');
  const text = await response.text();
  await cacheWrite(key, new TextEncoder().encode(text).buffer);
  return text;
}

async function recognizeLabelLine(crop, lang, onStatus) {
  const arabic = lang === 'arabic';
  const modelUrl = arabic ? URLS.urduModel : URLS.englishModel;
  const dictUrl = arabic ? URLS.urduDict : URLS.englishDict;
  const dictionary = await getDictionary(dictUrl, 'dictionary:' + lang, onStatus);
  const chars = dictionary.replace(/\r/g, '').split('\n').filter(Boolean);
  chars.push(' ');
  chars.unshift('');

  const session = await getSession(modelUrl, arabic ? 'Urdu label recognizer' : 'English label recognizer', onStatus);
  const h = 48;
  const maxW = 320;
  const ratio = crop.width / Math.max(1, crop.height);
  const resizedW = Math.max(1, Math.min(maxW, Math.ceil(h * ratio)));
  const data = pixelsOf(resizeCanvas(crop, resizedW, h)).data;
  const tensorData = new Float32Array(3 * h * maxW);

  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < resizedW; x += 1) {
      const src = (y * resizedW + x) * 4;
      const dst = y * maxW + x;
      tensorData[dst] = data[src + 2] / 127.5 - 1;
      tensorData[h * maxW + dst] = data[src + 1] / 127.5 - 1;
      tensorData[h * maxW * 2 + dst] = data[src] / 127.5 - 1;
    }
  }

  const tensor = new ort.Tensor('float32', tensorData, [1, 3, h, maxW]);
  const outputMap = await runWithSessionLock(modelUrl, session, { [session.inputNames[0]]: tensor });
  const output = outputMap[session.outputNames[0]];
  const dims = output.dims;
  const timeSteps = Number(dims[dims.length - 2]);
  const vocab = Number(dims[dims.length - 1]);
  if (!timeSteps || !vocab || output.data.length < timeSteps * vocab) {
    throw new Error('Label OCR returned an unsupported output shape.');
  }
  if (chars.length !== vocab) {
    throw new Error('Label OCR dictionary mismatch: the model outputs ' + vocab +
      ' character classes but the dictionary contains ' + chars.length + '.');
  }

  let previous = -1;
  let text = '';
  const confidence = [];
  for (let step = 0; step < timeSteps; step += 1) {
    let bestIndex = 0;
    let best = -Infinity;
    for (let j = 0; j < vocab; j += 1) {
      const value = Number(output.data[step * vocab + j]);
      if (value > best) {
        best = value;
        bestIndex = j;
      }
    }
    if (bestIndex !== 0 && bestIndex !== previous && chars[bestIndex]) {
      text += chars[bestIndex];
      confidence.push(Math.max(0, Math.min(1, best)));
    }
    previous = bestIndex;
  }

  return {
    text: text.trim(),
    score: confidence.length ? confidence.reduce((a, b) => a + b, 0) / confidence.length : 0,
    language: lang
  };
}

function reverseString(text) {
  return Array.from(text || '').reverse().join('');
}

function normalizeLatin(text) {
  return String(text || '').normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function locateRegion(texts) {
  const matches = [];

  for (const rawText of texts) {
    const rawValue = String(rawText || '');
    const normalized = normalizeLatin(rawValue);
    const tokens = rawValue.toUpperCase().match(/[A-Z0-9]+/g) || [];

    for (const [marker, region, city] of REGION_LABELS) {
      const found = marker === 'ICT'
        ? tokens.includes('ICT')
        : normalized.includes(marker);

      if (found) matches.push({ region, city, rawText: rawValue });
    }
  }

  const regions = [...new Set(matches.map((item) => item.region))];
  if (regions.length !== 1) return null;

  const region = regions[0];
  const matched = matches.find((item) => item.region === region);

  return {
    region_hint: region,
    city_hint: matched?.city || null,
    matched_text: matched?.rawText || ''
  };
}

function isPakistanText(text) {
  const value = String(text || '').replace(/\s/g, '');
  const reversed = reverseString(value);
  return URDU_PAKISTAN.some((word) => value.includes(word) || reversed.includes(word)) ||
    /PAKISTAN/i.test(value);
}

async function addLabelHints(plate, sourceImage, onStatus) {
  const width = plate.box.x2 - plate.box.x1;
  const height = plate.box.y2 - plate.box.y1;
  if (width < 20 || height < 12) return plate;

  // Rectify the slanted regional line into a single horizontal text strip.
  const left = plate.box.x1 + width * 0.28;
  const right = plate.box.x2 - width * 0.015;
  const regionCrop = cropAffine(
    sourceImage,
    { x: left, y: plate.box.y1 + height * 0.64 },
    { x: right, y: plate.box.y1 + height * 0.46 },
    { x: left, y: plate.box.y1 + height * 0.85 },
    360,
    72
  );

  // This crop excludes the registration number and reads the separate badge.
  const badgeLeft = plate.box.x1 + width * 0.39;
  const badgeRight = plate.box.x1 + width * 0.83;
  const badgeCrop = cropAffine(
    sourceImage,
    { x: badgeLeft, y: plate.box.y1 + height * 0.86 },
    { x: badgeRight, y: plate.box.y1 + height * 0.77 },
    { x: badgeLeft, y: Math.min(sourceImage.height, plate.box.y1 + height * 1.02) },
    240,
    72
  );

  const countryCrop = cropCanvas(sourceImage, {
    x1: plate.box.x1 + width * 0.02,
    y1: plate.box.y1 + height * 0.78,
    x2: plate.box.x1 + width * 0.27,
    y2: Math.min(sourceImage.height, plate.box.y1 + height * 1.01)
  });

  const runLabelOcr = async (crop, label, deskew = false) => {
    if (!crop) return { value: null, error: null };
    try {
      const input = deskew ? deskewLabelCrop(crop, 8) : crop;
      return {
        value: await recognizeLabelLine(input, 'english', onStatus),
        error: null
      };
    } catch (error) {
      console.warn(label + ' OCR failed:', error);
      return {
        value: null,
        error: label + ': ' + (error.message || 'recognition failed')
      };
    }
  };

  onStatus?.('Reading the regional line and nearby vehicle text…');

  // ONNX Runtime Web can reject overlapping run() calls on the same
  // InferenceSession. All three label crops share the English recognizer,
  // so execute them sequentially while retaining parallel model loading
  // elsewhere in the application.
  const regionState = await runLabelOcr(regionCrop, 'Regional line');
  const badgeState = await runLabelOcr(badgeCrop, 'Vehicle badge');
  const countryState = await runLabelOcr(countryCrop, 'Country label');

  const regionResult = regionState.value;
  const badgeResult = badgeState.value;
  const countryResult = countryState.value;
  const candidates = [regionResult, badgeResult, countryResult].filter(
    (item) => item && item.text && normalizeLatin(item.text)
  );
  const plateKey = normalizeLatin(plate.text);
  const visible = [];
  const seen = new Set();

  for (const item of candidates) {
    const text = String(item.text || '').trim();
    const key = normalizeLatin(text);
    if (!key || (plateKey && (key === plateKey || plateKey.includes(key)))) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    visible.push({
      text,
      language: 'english',
      score: item.score
    });
  }

  if (countryResult && isPakistanText(countryResult.text)) {
    plate.country_hint = 'Pakistan';
    plate.country_text = countryResult.text;
    plate.country_score = countryResult.score;
  }

  const regionMatch = locateRegion([regionResult?.text, badgeResult?.text, countryResult?.text].filter(Boolean));
  if (regionMatch) {
    const matched = [regionResult, badgeResult].find(
      (item) => item?.text === regionMatch.matched_text
    );
    plate.region_hint = regionMatch.region_hint;
    plate.city_hint = regionMatch.city_hint;
    plate.region_text = regionMatch.matched_text;
    plate.region_score = matched?.score ?? null;
  }

  plate.visible_texts = visible;
  plate.label_ocr_texts = visible;

  const errors = [regionState.error, badgeState.error, countryState.error].filter(Boolean);
  if (errors.length) plate.label_ocr_error = errors.join(' | ');
  else delete plate.label_ocr_error;

  return plate;
}
function iou(a, b) {
  const x1 = Math.max(a.x1, b.x1);
  const y1 = Math.max(a.y1, b.y1);
  const x2 = Math.min(a.x2, b.x2);
  const y2 = Math.min(a.y2, b.y2);
  const intersection = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = (a.x2 - a.x1) * (a.y2 - a.y1) + (b.x2 - b.x1) * (b.y2 - b.y1) - intersection;
  return union > 0 ? intersection / union : 0;
}

function mergePasses(first, second) {
  const merged = [...first];
  for (const candidate of second) {
    const match = merged.find((item) => iou(item.box, candidate.box) > 0.45);
    if (!match) {
      merged.push(candidate);
    } else if ((candidate.character_score || 0) > (match.character_score || 0)) {
      const alternatives = [match.text, ...(match.alternative_texts || [])].filter(Boolean);
      Object.assign(match, candidate, { alternative_texts: alternatives });
    } else if (candidate.text && candidate.text !== match.text) {
      match.alternative_texts = [...new Set([...(match.alternative_texts || []), candidate.text])];
    }
  }
  return merged.sort((a, b) => a.box.y1 - b.box.y1 || a.box.x1 - b.box.x1);
}

async function runRecognitionPass(image, config, onStatus) {
  const detections = await detectPlates(image, onStatus);
  const results = [];
  for (const detection of detections) {
    const crop = cropCanvas(image, detection.box);
    if (!crop) continue;
    const text = await readPlate(crop, config, onStatus);
    results.push({
      text: text.text,
      detection_score: detection.detection_score,
      character_score: text.character_score,
      region_hint: text.model_region_hint,
      region_score: text.model_region_score,
      country_hint: null,
      country_text: null,
      country_score: null,
      city_hint: null,
      alternative_texts: [],
      box: detection.box,
      human_verification_required: true
    });
  }
  return results;
}

export async function preloadBrowserAnpr(onStatus = () => {}) {
  onStatus('Preparing the plate detector and plate reader…');
  await Promise.all([
    getSession(URLS.detector, 'Plate detector', onStatus),
    getSession(URLS.plateModel, 'Plate character recognition', onStatus),
    loadPlateConfig(onStatus)
  ]);
  onStatus('Plate models are ready and saved in this browser.');
  return true;
}
export async function runBrowserAnpr(file, onStatus = () => {}) {
  if (!(file instanceof File)) throw new Error('Choose an image first.');
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
    throw new Error('Please choose a JPG, PNG or WebP image.');
  }
  if (file.size > 4 * 1024 * 1024) {
    throw new Error('This image is larger than 4 MB. Choose a smaller image.');
  }

  onStatus('Preparing the image in this browser…');
  const image = await fileToCanvas(file);
  if (image.width * image.height > 30_000_000) {
    throw new Error('This image is larger than the supported 30-megapixel limit.');
  }

  onStatus('Loading the plate recognition configuration…');
  const config = await loadPlateConfig(onStatus);
  let plates = await runRecognitionPass(image, config, onStatus);

  if (!plates.length || plates.some((plate) => !plate.text || !Number.isFinite(plate.character_score) || plate.character_score < 0.6)) {
    onStatus('Checking uncertain readings with image enhancement…');
    plates = mergePasses(plates, await runRecognitionPass(enhancedCanvas(image), config, onStatus));
  }

  return {
    engine: 'browser-fast-alpr-onnx',
    processing_location: 'browser',
    human_verification_required: true,
    plates
  };
}

export async function enrichBrowserAnprLabels(file, plates, onStatus = () => {}) {
  if (!(file instanceof File)) throw new Error('Choose an image first.');
  if (!Array.isArray(plates) || plates.length === 0) return plates || [];
  const image = await fileToCanvas(file);
  for (const plate of plates) {
    await addLabelHints(plate, image, onStatus);
  }
  return plates;
}
