import * as ort from 'onnxruntime-web/wasm';
import { Capacitor, registerPlugin } from '@capacitor/core';

const NativeImageDecoder = registerPlugin('NativeImageDecoder');
import { parse as parseYaml } from 'yaml';
import { aggregatePlateReadings, calibrateLiveReadingConsensus, needsPlateRecovery, normalizePlateReading } from './recognition-quality.js';
import { estimateTextSkewDegrees, estimatePlateSurfaceGeometry } from './image-geometry.js';
import { decodePlateCandidates } from './sequence-decoder.js';
import {
  isAlignedPanelDetection,
  overlapsSamePlateRegion,
  shouldScanRegionalRecovery
} from './detection-geometry.js';
import { deduplicatePlateResults } from './result-deduplication.js';
import {
  LIVE_CAMERA_DETECTION_THRESHOLD,
  getLiveDetectionRegion,
  mapLiveDetectionToFrame,
  selectLivePlateReading,
  isVerifiedLivePlateReading
} from './live-capture.js';

const BASE_URL = import.meta.env.BASE_URL || './';
const localAsset = (path) => new URL(BASE_URL + path, window.location.href).toString();

const URLS = {
  detector: localAsset('models/yolo-v9-t-512-license-plates-end2end.onnx'),
  plateModel: localAsset('models/cct_s_v2_global_v4e3_a70.onnx'),
  plateConfigs: [
    localAsset('models/cct_s_v2_global_plate_config.yaml')
  ],
};

const MAX_IMAGE_PIXELS = 6_000_000;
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

function configureRuntime() {
  if (ortReady) return;
  ort.env.logLevel = 'error';
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = true;

  const wasmDirectory = new URL(BASE_URL + 'wasm/', window.location.href);
  ort.env.wasm.wasmPaths = {
    wasm: new URL('ort-wasm-simd-threaded.wasm', wasmDirectory).toString(),
    mjs: new URL('ort-wasm-simd-threaded.mjs', wasmDirectory).toString()
  };
  ortReady = true;
}

function readableRuntimeError(error) {
  if (error instanceof Error && error.message) return error.message;
  if (error && typeof error.message === 'string' && error.message) return error.message;
  if (error && typeof error.type === 'string') return 'Runtime worker error: ' + error.type;
  return String(error || 'Unknown WebAssembly runtime error');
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

    const createOptions = {
      ...options,
      executionProviders: ['wasm']
    };

    try {
      return await ort.InferenceSession.create(new Uint8Array(bytes), createOptions);
    } catch (proxyError) {
      if (!ort.env.wasm.proxy) throw proxyError;
      console.warn('ONNX proxy worker is unavailable; falling back to the direct WASM runtime:', proxyError);
      ort.env.wasm.proxy = false;
      return ort.InferenceSession.create(new Uint8Array(bytes), createOptions);
    }
  })();
  sessions.set(url, pending);
  try {
    return await pending;
  } catch (error) {
    sessions.delete(url);
    const detail = readableRuntimeError(error);
    if (/wasm|backend|runtime|worker/i.test(detail)) {
      throw new Error(
        'The offline ONNX runtime could not start. The APK is missing the matching ONNX Runtime WebAssembly files. ' +
        'Runtime detail: ' + detail
      );
    }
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

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const value = String(reader.result || '');
      const comma = value.indexOf(',');
      if (comma < 0) return reject(new Error('The selected image could not be read.'));
      resolve(value.slice(comma + 1));
    };
    reader.onerror = () => reject(reader.error || new Error('The selected image could not be read.'));
    reader.readAsDataURL(file);
  });
}

function imageMimeType(file) {
  if (file.type && file.type.startsWith('image/')) return file.type;
  const extension = String(file.name || '').split('.').pop().toLowerCase();
  const known = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    gif: 'image/gif',
    bmp: 'image/bmp',
    tif: 'image/tiff',
    tiff: 'image/tiff',
    heic: 'image/heic',
    heif: 'image/heif',
    avif: 'image/avif'
  };
  return known[extension] || 'application/octet-stream';
}

async function loadImageSource(blob) {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(blob);
    } catch {
    }
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    return await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('The browser image decoder could not open this file.'));
      image.src = objectUrl;
    });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function loadNativeImageSource(file) {
  const decoded = await NativeImageDecoder.decode({
    base64: await readFileAsBase64(file)
  });
  if (!decoded?.base64) throw new Error('Android returned an empty decoded image.');

  const binary = atob(decoded.base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return loadImageSource(new Blob([bytes], { type: decoded.mimeType || 'image/jpeg' }));
}

async function fileToCanvas(file) {
  let source = null;
  let browserError = null;
  let nativeError = null;

  const browserBlob = new Blob([file], { type: imageMimeType(file) });
  try {
    source = await loadImageSource(browserBlob);
  } catch (error) {
    browserError = error;
  }

  if (!source && Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
    try {
      source = await loadNativeImageSource(file);
    } catch (error) {
      nativeError = error;
      console.warn('Android native image decoding failed.', error);
    }
  }

  if (!source) {
    const details = [browserError?.message, nativeError?.message].filter(Boolean).join(' ');
    throw new Error(
      'This image could not be decoded. WebP, JPG, PNG, GIF and BMP are tried in the browser first; Android then tries its native decoder for additional formats. ' +
      (details || 'The file may be damaged or use an unsupported image encoding.')
    );
  }

  try {
    const originalWidth = source.width || source.naturalWidth;
    const originalHeight = source.height || source.naturalHeight;
    if (!originalWidth || !originalHeight) {
      throw new Error('The selected image has invalid dimensions.');
    }

    const scale = Math.min(1, Math.sqrt(MAX_IMAGE_PIXELS / (originalWidth * originalHeight)));
    const width = Math.max(1, Math.round(originalWidth * scale));
    const height = Math.max(1, Math.round(originalHeight * scale));
    const canvas = canvasOf(width, height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('The image could not be prepared for recognition.');
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(source, 0, 0, width, height);
    return canvas;
  } finally {
    if (typeof source.close === 'function') source.close();
  }
}

export async function decodeImageFile(file) {
  return fileToCanvas(file);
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
  const pixels = pixelsOf(source).data;
  let brightness = 0;
  let samples = 0;
  const step = Math.max(4, Math.floor(pixels.length / 4000 / 4) * 4);
  for (let index = 0; index < pixels.length; index += step) {
    brightness += pixels[index] * 0.299 + pixels[index + 1] * 0.587 + pixels[index + 2] * 0.114;
    samples += 1;
  }
  const mean = samples ? brightness / samples : 128;
  const lift = mean < 68 ? 1.55 : mean < 95 ? 1.35 : mean > 190 ? 0.96 : 1.12;
  const contrast = mean < 85 ? 1.38 : 1.22;
  const canvas = canvasOf(source.width, source.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.filter = 'brightness(' + lift + ') contrast(' + contrast + ') saturate(0.92)';
  ctx.drawImage(source, 0, 0);
  ctx.filter = 'none';
  return canvas;
}

function sharpenedCanvas(source) {
  const blurred = canvasOf(source.width, source.height);
  const blurContext = blurred.getContext('2d', { willReadFrequently: true });
  blurContext.filter = 'blur(1px)';
  blurContext.drawImage(source, 0, 0);
  blurContext.filter = 'none';

  const original = pixelsOf(source).data;
  const soft = pixelsOf(blurred).data;
  const output = canvasOf(source.width, source.height);
  const outputContext = output.getContext('2d', { willReadFrequently: true });
  const image = outputContext.createImageData(source.width, source.height);

  for (let index = 0; index < original.length; index += 4) {
    for (let channel = 0; channel < 3; channel += 1) {
      image.data[index + channel] = Math.max(0, Math.min(255,
        Math.round(original[index + channel] * 1.45 - soft[index + channel] * 0.45)
      ));
    }
    image.data[index + 3] = original[index + 3];
  }

  outputContext.putImageData(image, 0, 0);
  return output;
}

function adaptiveThresholdCanvas(source) {
  const width = source.width;
  const height = source.height;
  const sourcePixels = pixelsOf(source).data;
  const gray = new Uint8Array(width * height);
  const integral = new Uint32Array((width + 1) * (height + 1));

  for (let y = 0; y < height; y += 1) {
    let rowSum = 0;
    for (let x = 0; x < width; x += 1) {
      const pixel = (y * width + x) * 4;
      const value = Math.round(
        sourcePixels[pixel] * 0.299 +
        sourcePixels[pixel + 1] * 0.587 +
        sourcePixels[pixel + 2] * 0.114
      );
      gray[y * width + x] = value;
      rowSum += value;
      integral[(y + 1) * (width + 1) + x + 1] =
        integral[y * (width + 1) + x + 1] + rowSum;
    }
  }

  const radius = Math.max(5, Math.round(Math.min(width, height) * 0.10));
  const output = canvasOf(width, height);
  const context = output.getContext('2d', { willReadFrequently: true });
  const image = context.createImageData(width, height);

  for (let y = 0; y < height; y += 1) {
    const top = Math.max(0, y - radius);
    const bottom = Math.min(height - 1, y + radius);
    for (let x = 0; x < width; x += 1) {
      const left = Math.max(0, x - radius);
      const right = Math.min(width - 1, x + radius);
      const stride = width + 1;
      const sum =
        integral[(bottom + 1) * stride + right + 1] -
        integral[top * stride + right + 1] -
        integral[(bottom + 1) * stride + left] +
        integral[top * stride + left];
      const area = (right - left + 1) * (bottom - top + 1);
      const threshold = sum / area - 7;
      const value = gray[y * width + x] < threshold ? 0 : 255;
      const offset = (y * width + x) * 4;
      image.data[offset] = value;
      image.data[offset + 1] = value;
      image.data[offset + 2] = value;
      image.data[offset + 3] = 255;
    }
  }

  context.putImageData(image, 0, 0);
  return output;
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

async function detectPlatesSingle(image, onStatus, threshold = 0.42) {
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
    if (!Number.isFinite(score) || score < threshold) continue;

    const box = {
      x1: Math.max(0, Math.min(image.width, Math.round((values[i + 1] - prepared.padX) / prepared.ratio))),
      y1: Math.max(0, Math.min(image.height, Math.round((values[i + 2] - prepared.padY) / prepared.ratio))),
      x2: Math.max(0, Math.min(image.width, Math.round((values[i + 3] - prepared.padX) / prepared.ratio))),
      y2: Math.max(0, Math.min(image.height, Math.round((values[i + 4] - prepared.padY) / prepared.ratio)))
    };
    if (box.x2 - box.x1 >= 8 && box.y2 - box.y1 >= 5) {
      plates.push({ box, detection_score: score });
    }
  }
  return plates;
}

function suppressDuplicateDetections(candidates) {
  const accepted = [];
  const byScore = [...candidates].sort((a, b) => b.detection_score - a.detection_score);
  for (const candidate of byScore) {
    if (accepted.some((other) => overlapsSamePlateRegion(other.box, candidate.box))) continue;
    accepted.push(candidate);
  }
  return accepted.sort((a, b) => a.box.y1 - b.box.y1 || a.box.x1 - b.box.x1);
}

function projectionRuns(values, threshold, mergeGap = 0) {
  const runs = [];
  let start = -1;
  let last = -1;

  for (let index = 0; index < values.length; index += 1) {
    if (values[index] > threshold) {
      if (start < 0) start = index;
      else if (index - last > mergeGap + 1) {
        runs.push([start, last]);
        start = index;
      }
      last = index;
    }
  }

  if (start >= 0) runs.push([start, last]);
  return runs;
}

function detectAlignedPlatePanels(image) {
  const maxSide = 1600;
  const scale = Math.min(1, maxSide / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const analysis = scale < 1 ? resizeCanvas(image, width, height) : image;
  const pixels = pixelsOf(analysis).data;

  const cornerSamples = [];
  const cornerSize = Math.max(4, Math.floor(Math.min(width, height) * 0.012));
  const corners = [
    [0, 0],
    [Math.max(0, width - cornerSize), 0],
    [0, Math.max(0, height - cornerSize)],
    [Math.max(0, width - cornerSize), Math.max(0, height - cornerSize)]
  ];

  for (const [left, top] of corners) {
    let r = 0;
    let g = 0;
    let b = 0;
    let count = 0;
    for (let y = top; y < Math.min(height, top + cornerSize); y += 1) {
      for (let x = left; x < Math.min(width, left + cornerSize); x += 1) {
        const offset = (y * width + x) * 4;
        r += pixels[offset];
        g += pixels[offset + 1];
        b += pixels[offset + 2];
        count += 1;
      }
    }
    cornerSamples.push([r / count, g / count, b / count]);
  }

  const background = [0, 1, 2].map((channel) =>
    cornerSamples.reduce((sum, sample) => sum + sample[channel], 0) / cornerSamples.length
  );
  if (background.some((channel) => channel < 218)) return [];

  const rowCounts = new Uint32Array(height);
  const foreground = new Uint8Array(width * height);
  const threshold = 18;

  for (let y = 0; y < height; y += 1) {
    let count = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      const deviation = Math.max(
        Math.abs(pixels[offset] - background[0]),
        Math.abs(pixels[offset + 1] - background[1]),
        Math.abs(pixels[offset + 2] - background[2])
      );
      if (deviation > threshold) {
        foreground[y * width + x] = 1;
        count += 1;
      }
    }
    rowCounts[y] = count;
  }

  const rowThreshold = Math.max(12, Math.round(width * 0.015));
  const rowBands = projectionRuns(rowCounts, rowThreshold, Math.max(3, Math.round(height * 0.004)));
  const rows = [];

  for (const [top, bottom] of rowBands) {
    const bandHeight = bottom - top + 1;
    if (bandHeight < Math.max(36, height * 0.035)) continue;

    const columnCounts = new Uint32Array(width);
    for (let y = top; y <= bottom; y += 1) {
      const rowOffset = y * width;
      for (let x = 0; x < width; x += 1) {
        if (foreground[rowOffset + x]) columnCounts[x] += 1;
      }
    }

    const columnThreshold = Math.max(3, Math.round(bandHeight * 0.02));
    const columnRuns = projectionRuns(columnCounts, columnThreshold, Math.max(2, Math.round(width * 0.002)));
    const boxes = [];

    for (const [left, right] of columnRuns) {
      const boxWidth = right - left + 1;
      const ratio = boxWidth / bandHeight;
      if (boxWidth < Math.max(100, width * 0.065) || ratio < 1.35 || ratio > 4.5) continue;

      const padX = boxWidth * 0.012;
      const padY = bandHeight * 0.018;
      boxes.push({
        box: {
          x1: Math.max(0, Math.floor((left - padX) / scale)),
          y1: Math.max(0, Math.floor((top - padY) / scale)),
          x2: Math.min(image.width, Math.ceil((right + 1 + padX) / scale)),
          y2: Math.min(image.height, Math.ceil((bottom + 1 + padY) / scale))
        },
        width: boxWidth / scale,
        height: bandHeight / scale
      });
    }

    if (boxes.length >= 2) rows.push(boxes);
  }

  const candidates = rows.flat();
  if (rows.length < 2 || candidates.length < 4) return [];

  const medianWidth = [...candidates].map((item) => item.width).sort((a, b) => a - b)[Math.floor(candidates.length / 2)];
  const medianHeight = [...candidates].map((item) => item.height).sort((a, b) => a - b)[Math.floor(candidates.length / 2)];
  const consistent = candidates.filter((item) =>
    item.width >= medianWidth * 0.55 &&
    item.width <= medianWidth * 1.65 &&
    item.height >= medianHeight * 0.55 &&
    item.height <= medianHeight * 1.65
  );

  if (consistent.length < 4) return [];
  return consistent.map((item) => ({
    box: item.box,
    detection_score: 0.4,
    candidate_source: 'aligned-panel-layout'
  })).sort((a, b) => a.box.y1 - b.box.y1 || a.box.x1 - b.box.x1);
}

function tileStarts(length, tileLength) {
  const last = Math.max(0, length - tileLength);
  return [...new Set([0, last])];
}

async function detectPlates(image, onStatus) {
  onStatus?.('Scanning the full image for plate candidates…');
  const full = await detectPlatesSingle(image, onStatus, 0.32);
  const alignedPanels = detectAlignedPlatePanels(image);
  let combined = full;

  if (alignedPanels.length >= 4 && alignedPanels.length >= full.length) {
    const panelDetections = alignedPanels.map((panel) => {
      const match = full.find((item) => iou(item.box, panel.box) >= 0.25);
      return match
        ? {
            ...panel,
            detection_score: match.detection_score,
            candidate_source: 'aligned-panel-model'
          }
        : panel;
    });
    const detectionsOutsidePanels = full.filter((item) =>
      !alignedPanels.some((panel) => iou(item.box, panel.box) >= 0.25)
    );
    combined = [...panelDetections, ...detectionsOutsidePanels];
    onStatus?.('Detected an aligned multi-plate image. Checking ' + panelDetections.length + ' plate panels…');
  } else if (shouldScanRegionalRecovery(full.length, image.width, image.height)) {
    const tileWidth = Math.max(1, Math.ceil(image.width * 0.68));
    const tileHeight = Math.max(1, Math.ceil(image.height * 0.68));
    const lefts = tileStarts(image.width, tileWidth);
    const tops = tileStarts(image.height, tileHeight);
    const regionalCandidates = [...full];
    const totalRegions = lefts.length * tops.length;
    let regionNumber = 0;

    for (const top of tops) {
      for (const left of lefts) {
        regionNumber += 1;
        const box = {
          x1: left,
          y1: top,
          x2: Math.min(image.width, left + tileWidth),
          y2: Math.min(image.height, top + tileHeight)
        };
        if (box.x2 - box.x1 === image.width && box.y2 - box.y1 === image.height) continue;

        onStatus?.('Checking recovery region ' + regionNumber + ' of ' + totalRegions + '…');
        const tile = cropCanvas(image, box);
        if (!tile) continue;

        const regional = await detectPlatesSingle(tile, onStatus, 0.20);
        for (const item of regional) {
          regionalCandidates.push({
            ...item,
            box: {
              x1: item.box.x1 + left,
              y1: item.box.y1 + top,
              x2: item.box.x2 + left,
              y2: item.box.y2 + top
            },
            candidate_source: 'overlapping-region'
          });
        }
      }
    }

    combined = regionalCandidates;
  }

  const merged = suppressDuplicateDetections(combined);
  onStatus?.('Found ' + merged.length + ' possible plate regions. Reading each plate…');
  return merged;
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
  const data = outputs[plateName].data;
  const alphabet = Array.isArray(config.alphabet) ? config.alphabet : Array.from(String(config.alphabet));
  const slots = Number(config.max_plate_slots);
  const vocab = alphabet.length;
  if (!slots || !vocab || data.length < slots * vocab) {
    throw new Error('Plate OCR returned an unsupported model output.');
  }

  const probabilityRows = [];
  for (let slot = 0; slot < slots; slot += 1) {
    const offset = slot * vocab;
    let maximum = -Infinity;
    let minimum = Infinity;
    let sum = 0;
    const row = new Float64Array(vocab);

    for (let j = 0; j < vocab; j += 1) {
      const value = Number(data[offset + j]);
      row[j] = value;
      maximum = Math.max(maximum, value);
      minimum = Math.min(minimum, value);
      sum += value;
    }

    const looksLikeProbabilities =
      minimum >= 0 && maximum <= 1.001 && sum >= 0.85 && sum <= 1.15;

    if (looksLikeProbabilities) {
      for (let j = 0; j < vocab; j += 1) row[j] = Math.max(1e-8, row[j] / sum);
    } else {
      let denominator = 0;
      for (let j = 0; j < vocab; j += 1) denominator += Math.exp(row[j] - maximum);
      for (let j = 0; j < vocab; j += 1) row[j] = Math.exp(row[j] - maximum) / denominator;
    }
    probabilityRows.push(row);
  }

  const candidates = decodePlateCandidates(
    probabilityRows,
    alphabet,
    String(config.pad_char || ''),
    16
  );
  if (!candidates.length) {
    throw new Error('Plate OCR did not produce a readable character sequence.');
  }

  const selected = candidates[0];
  return {
    text: selected.text,
    character_score: selected.character_score,
    candidate_texts: candidates
  };
}
async function readPlate(crop, config, onStatus) {
  const session = await getSession(URLS.plateModel, 'Plate character recognition', onStatus);
  const tensor = makePlateOcrInput(crop, config);
  const outputs = await session.run({ [session.inputNames[0]]: tensor });
  return decodePlate(outputs, config, session);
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
    const match = merged.find((item) => overlapsSamePlateRegion(item.box, candidate.box));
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

async function readPlateRobust(
  crop,
  config,
  onStatus,
  validateAlignment = false,
  requireLiveAgreement = false
) {
  const readings = [await readPlate(crop, config, onStatus)];
  const first = readings[0];
  const normalized = normalizePlateReading(first.text);
  const initialScore = Number(first.character_score) || 0;

  if (requireLiveAgreement || normalized.length < 6 || initialScore < 0.78) {
    onStatus?.('Checking another camera-image view…');
    const enhancedReading = await readPlate(enhancedCanvas(crop), config, onStatus);
    readings.push(enhancedReading);

    const viewsDisagree =
      normalizePlateReading(enhancedReading.text) !== normalizePlateReading(first.text);
    if (
      (validateAlignment && initialScore < 0.68) ||
      (requireLiveAgreement && viewsDisagree)
    ) {
      readings.push(await readPlate(sharpenedCanvas(crop), config, onStatus));
    }
  }

  let provisional = aggregatePlateReadings(readings);
  const provisionalText = normalizePlateReading(provisional.text);
  if (
    provisionalText.length < 5 ||
    provisionalText.length > 7 && provisional.character_score < 0.78 ||
    provisional.character_score !== null && provisional.character_score < 0.68
  ) {
    onStatus?.('Checking a locally balanced plate image…');
    readings.push(await readPlate(adaptiveThresholdCanvas(crop), config, onStatus));
    provisional = aggregatePlateReadings(readings);
  }

  if (needsPlateRecovery(provisional)) {
    const skewDegrees = estimateTextSkewDegrees(pixelsOf(crop).data, crop.width, crop.height);
    if (Math.abs(skewDegrees) >= 3.5) {
      onStatus?.('Trying alignment recovery for an uncertain plate…');
      readings.push(await readPlate(deskewLabelCrop(crop, -skewDegrees), config, onStatus));
    }
  }

  const candidateReadings = readings.flatMap((reading) =>
    Array.isArray(reading.candidate_texts) && reading.candidate_texts.length
      ? reading.candidate_texts.slice(0, 10)
      : [reading]
  );
  const aggregate = aggregatePlateReadings(candidateReadings);
  const calibrated = requireLiveAgreement
    ? calibrateLiveReadingConsensus(readings, aggregate)
    : aggregate;

  return {
    ...calibrated,
    candidate_texts: candidateReadings,
    ...(requireLiveAgreement ? {
      live_view_candidates: readings.map((reading) => {
        const candidates = Array.isArray(reading.candidate_texts) && reading.candidate_texts.length
          ? reading.candidate_texts.slice(0, 16)
          : [reading];
        return candidates.map((candidate) => ({
          text: candidate.text,
          character_score: candidate.character_score
        }));
      })
    } : {})
  };
}

function expandPlateBox(box, imageWidth, imageHeight) {
  const width = Math.max(1, box.x2 - box.x1);
  const height = Math.max(1, box.y2 - box.y1);
  const horizontalPadding = Math.max(2, width * 0.07);
  const verticalPadding = Math.max(2, height * 0.15);
  return {
    x1: Math.max(0, Math.floor(box.x1 - horizontalPadding)),
    y1: Math.max(0, Math.floor(box.y1 - verticalPadding)),
    x2: Math.min(imageWidth, Math.ceil(box.x2 + horizontalPadding)),
    y2: Math.min(imageHeight, Math.ceil(box.y2 + verticalPadding))
  };
}

function expandPartialPlateBox(box, imageWidth, imageHeight) {
  const width = Math.max(1, box.x2 - box.x1);
  const height = Math.max(1, box.y2 - box.y1);
  const horizontalPadding = Math.max(width * 1.15, height * 1.55);
  const verticalPadding = Math.max(height * 0.85, width * 0.24);
  return {
    x1: Math.max(0, Math.floor(box.x1 - horizontalPadding)),
    y1: Math.max(0, Math.floor(box.y1 - verticalPadding)),
    x2: Math.min(imageWidth, Math.ceil(box.x2 + horizontalPadding)),
    y2: Math.min(imageHeight, Math.ceil(box.y2 + verticalPadding))
  };
}

async function runRecognitionPass(image, config, onStatus, onPlateResult = () => {}) {
  const detections = await detectPlates(image, onStatus);
  const results = [];
  const imagePixels = detections.some((item) => !String(item.candidate_source || '').startsWith('aligned-panel'))
    ? pixelsOf(image).data
    : null;

  for (let index = 0; index < detections.length; index += 1) {
    const detection = detections[index];
    onStatus?.('Aligning and reading plate ' + (index + 1) + ' of ' + detections.length + '…');
    const expandedBox = expandPlateBox(detection.box, image.width, image.height);
    const originalCrop = cropCanvas(image, expandedBox);
    if (!originalCrop) continue;

    let alignedCrop = null;
    let surfaceGeometry = null;
    if (imagePixels && !String(detection.candidate_source || '').startsWith('aligned-panel')) {
      surfaceGeometry = estimatePlateSurfaceGeometry(imagePixels, image.width, image.height, detection.box);
      if (surfaceGeometry) {
        alignedCrop = cropAffine(
          image,
          surfaceGeometry.topLeft,
          surfaceGeometry.topRight,
          surfaceGeometry.bottomLeft,
          Math.max(320, Math.min(1400, surfaceGeometry.width)),
          Math.max(64, Math.min(420, surfaceGeometry.height))
        );
      }
    }

    const readings = [];
    const panelDetection = isAlignedPanelDetection(detection);
    let fallbackBox = expandedBox;
    let primaryReading;

    if (alignedCrop) {
      onStatus?.('Straightening the full plate surface before recognition…');
      primaryReading = await readPlateRobust(alignedCrop, config, onStatus, true);
    } else {
      primaryReading = await readPlateRobust(originalCrop, config, onStatus);
    }
    readings.push(primaryReading);

    const primaryCandidates = Array.isArray(primaryReading.candidate_texts) && primaryReading.candidate_texts.length
      ? primaryReading.candidate_texts.slice(0, 10)
      : [primaryReading];
    const primarySummary = aggregatePlateReadings(primaryCandidates);

    if (alignedCrop && needsPlateRecovery(primarySummary)) {
      readings.push(await readPlateRobust(originalCrop, config, onStatus));
    } else if (
      !panelDetection &&
      !alignedCrop &&
      needsPlateRecovery(primarySummary) &&
      detection.box.x2 - detection.box.x1 < image.width * 0.58
    ) {
      const recoveryBox = expandPartialPlateBox(detection.box, image.width, image.height);
      const recoveryCrop = cropCanvas(image, recoveryBox);
      if (recoveryCrop) {
        onStatus?.('Checking a wider crop because the first reading was incomplete…');
        readings.push(await readPlateRobust(recoveryCrop, config, onStatus));
        fallbackBox = recoveryBox;
      }
    }

    const candidateReadings = readings.flatMap((reading) =>
      Array.isArray(reading.candidate_texts) && reading.candidate_texts.length
        ? reading.candidate_texts.slice(0, 10)
        : [reading]
    );
    const text = aggregatePlateReadings(candidateReadings);
    const plate = {
      text: text.text,
      detection_score: detection.detection_score,
      character_score: text.character_score,
      alternative_texts: text.alternative_texts || [],
      box: surfaceGeometry?.box || fallbackBox,
      candidate_source: surfaceGeometry ? 'surface-aligned-recovery' : (detection.candidate_source || 'model'),
      alignment_angle: surfaceGeometry?.angleDegrees ?? null,
      human_verification_required: true
    };
    results.push(plate);
    onPlateResult(plate, results.length, detections.length);
  }
  return results;
}

export async function prepareLiveDetectionFrame(image) {
  if (!image || !Number.isFinite(image.width) || !Number.isFinite(image.height) ||
      image.width < 64 || image.height < 32) {
    return image;
  }
  return enhancedCanvas(image);
}

export async function detectBrowserPlateCandidates(image, onStatus = () => {}, threshold = 0.42) {
  if (!image || !Number.isFinite(image.width) || !Number.isFinite(image.height) ||
      image.width < 64 || image.height < 32) {
    return [];
  }
  const safeThreshold = Math.max(0.25, Math.min(0.85, Number(threshold) || 0.42));
  const detections = await detectPlatesSingle(image, onStatus, safeThreshold);
  return suppressDuplicateDetections(detections);
}

export async function detectLiveBrowserPlateCandidates(
  image,
  recoveryIndex = 0,
  onStatus = () => {},
  recoveryOnly = false
) {
  if (!image || !Number.isFinite(image.width) || !Number.isFinite(image.height) ||
      image.width < 64 || image.height < 32) {
    return [];
  }

  const fullFrame = recoveryOnly
    ? []
    : await detectPlatesSingle(
        image,
        onStatus,
        LIVE_CAMERA_DETECTION_THRESHOLD
      );
  const region = getLiveDetectionRegion(image.width, image.height, recoveryIndex);
  if (!region) return suppressDuplicateDetections(fullFrame);

  const tile = cropCanvas(image, region);
  if (!tile) return suppressDuplicateDetections(fullFrame);

  let tileDetections = await detectPlatesSingle(tile, onStatus, 0.20);
  if (!tileDetections.length) {
    const enhancedTile = enhancedCanvas(tile);
    tileDetections = await detectPlatesSingle(enhancedTile, onStatus, 0.20);
  }

  const mappedTileDetections = tileDetections
    .map((candidate) => {
      const mapped = mapLiveDetectionToFrame(candidate, region);
      return mapped ? { ...mapped, recovery_region_index: recoveryIndex } : null;
    })
    .filter(Boolean);

  const combined = [...fullFrame, ...mappedTileDetections];
  if (!combined.length && !recoveryOnly) {
    const enhancedFrame = enhancedCanvas(image);
    const enhancedDetections = await detectPlatesSingle(enhancedFrame, onStatus, 0.22);
    combined.push(...enhancedDetections.map((candidate) => ({
      ...candidate,
      candidate_source: 'live-enhanced-frame'
    })));
  }

  return suppressDuplicateDetections(combined);
}

function extractDominantLiveTextBand(source) {
  if (!source?.width || !source?.height || source.width < 96 || source.height < 32) return null;

  const pixels = pixelsOf(source).data;
  const width = source.width;
  const height = source.height;
  const rowCounts = new Uint32Array(height);
  const rowLeft = new Int32Array(height).fill(width);
  const rowRight = new Int32Array(height).fill(-1);
  const xStart = Math.floor(width * 0.02);
  const xEnd = Math.ceil(width * 0.98);
  const yStart = Math.floor(height * 0.07);
  const yEnd = Math.ceil(height * 0.94);
  const threshold = 112;

  for (let y = yStart; y < yEnd; y += 1) {
    let count = 0;
    let left = width;
    let right = -1;

    for (let x = xStart; x < xEnd; x += 1) {
      const offset = (y * width + x) * 4;
      const red = pixels[offset];
      const green = pixels[offset + 1];
      const blue = pixels[offset + 2];
      const luminance = red * 0.299 + green * 0.587 + blue * 0.114;
      if (luminance < threshold) {
        count += 1;
        left = Math.min(left, x);
        right = Math.max(right, x);
      }
    }

    rowCounts[y] = count;
    rowLeft[y] = left;
    rowRight[y] = right;
  }

  const activeThreshold = Math.max(2, Math.round(width * 0.006));
  const mergeGap = Math.max(2, Math.round(height * 0.025));
  const runs = [];
  let start = -1;
  let lastActive = -1;

  for (let y = yStart; y < yEnd; y += 1) {
    if (rowCounts[y] >= activeThreshold) {
      if (start < 0) start = y;
      lastActive = y;
    } else if (start >= 0 && y - lastActive > mergeGap) {
      runs.push({ top: start, bottom: lastActive });
      start = -1;
      lastActive = -1;
    }
  }
  if (start >= 0) runs.push({ top: start, bottom: lastActive });

  const ranked = runs
    .map((run) => {
      let total = 0;
      let left = width;
      let right = -1;
      for (let y = run.top; y <= run.bottom; y += 1) {
        total += rowCounts[y];
        if (rowCounts[y] >= activeThreshold) {
          left = Math.min(left, rowLeft[y]);
          right = Math.max(right, rowRight[y]);
        }
      }
      const bandHeight = run.bottom - run.top + 1;
      const span = right >= left ? right - left + 1 : 0;
      return {
        ...run,
        bandHeight,
        total,
        span,
        score: span * Math.sqrt(Math.max(1, total))
      };
    })
    .filter((run) =>
      run.bandHeight >= Math.max(5, Math.round(height * 0.045)) &&
      run.bandHeight <= height * 0.58 &&
      run.span >= width * 0.14
    )
    .sort((a, b) => b.score - a.score);

  const selected = ranked[0];
  if (!selected || selected.bandHeight >= height * 0.72) return null;

  const verticalPadding = Math.max(
    8,
    Math.ceil(selected.bandHeight * 0.58),
    Math.ceil(height * 0.12)
  );
  const top = Math.max(0, selected.top - verticalPadding);
  const bottom = Math.min(height, selected.bottom + verticalPadding + 1);
  if (bottom - top < 32 || bottom - top >= height * 0.92) return null;

  return cropCanvas(source, {
    x1: 0,
    y1: top,
    x2: width,
    y2: bottom
  });
}

export async function recognizeLivePlateCandidate(image, detection, onStatus = () => {}) {
  if (!image || !Number.isFinite(image.width) || !Number.isFinite(image.height) ||
      image.width < 96 || image.height < 32 || !detection?.box) {
    return {
      text: '',
      character_score: null,
      live_read_consensus: 0,
      verified: false
    };
  }

  if (image.width * image.height > MAX_IMAGE_PIXELS) {
    throw new Error('The live camera frame exceeds the safe processing size.');
  }

  const expandedBox = expandPlateBox(detection.box, image.width, image.height);
  const originalCrop = cropCanvas(image, expandedBox);
  if (!originalCrop) {
    return {
      text: '',
      character_score: null,
      live_read_consensus: 0,
      verified: false
    };
  }

  onStatus?.('Reading the plate inside the green frame…');
  const config = await loadPlateConfig(onStatus);
  let surfaceGeometry = null;
  let alignedCrop = null;

  try {
    surfaceGeometry = estimatePlateSurfaceGeometry(
      pixelsOf(image).data,
      image.width,
      image.height,
      detection.box
    );
    if (surfaceGeometry) {
      alignedCrop = cropAffine(
        image,
        surfaceGeometry.topLeft,
        surfaceGeometry.topRight,
        surfaceGeometry.bottomLeft,
        Math.max(320, Math.min(1400, surfaceGeometry.width)),
        Math.max(64, Math.min(420, surfaceGeometry.height))
      );
    }
  } catch (error) {
    console.warn('Live plate surface alignment was unavailable:', error);
  }

  const primaryCrop = alignedCrop || originalCrop;
  const attempts = [];

  async function evaluateCrop(crop, validateAlignment = false, statusMessage = null) {
    if (!crop) return null;
    if (statusMessage) onStatus?.(statusMessage);
    const reading = await readPlateRobust(
      crop,
      config,
      onStatus,
      validateAlignment,
      true
    );
    const selected = selectLivePlateReading([reading]);
    return { reading, selected, crop };
  }

  let best = await evaluateCrop(primaryCrop, Boolean(alignedCrop));

  if (!best?.selected?.verified || Number(best.selected.character_score) < 0.28) {
    const textBand = extractDominantLiveTextBand(primaryCrop);
    if (textBand && textBand.height < primaryCrop.height * 0.86) {
      const bandResult = await evaluateCrop(
        textBand,
        false,
        'Separating the main plate characters from secondary plate text…'
      );
      if (bandResult) {
        attempts.push(bandResult);
        const currentVerified = Boolean(best?.selected?.verified);
        const nextVerified = Boolean(bandResult.selected?.verified);
        const currentScore = Number(best?.selected?.character_score) || 0;
        const nextScore = Number(bandResult.selected?.character_score) || 0;
        if (
          nextVerified && !currentVerified ||
          nextVerified === currentVerified && nextScore > currentScore
        ) {
          best = bandResult;
        }
      }
    }
  }

  if (!best?.selected?.verified || Number(best.selected.character_score) < 0.28) {
    const recoveryBox = alignedCrop
      ? expandedBox
      : expandPartialPlateBox(detection.box, image.width, image.height);
    const recoveryCrop = alignedCrop ? originalCrop : cropCanvas(image, recoveryBox);
    if (recoveryCrop &&
        (recoveryCrop.width !== primaryCrop.width || recoveryCrop.height !== primaryCrop.height)) {
      const recoveryResult = await evaluateCrop(
        recoveryCrop,
        false,
        'Checking a wider live plate crop…'
      );
      if (recoveryResult) {
        attempts.push(recoveryResult);
        const currentVerified = Boolean(best?.selected?.verified);
        const nextVerified = Boolean(recoveryResult.selected?.verified);
        const currentScore = Number(best?.selected?.character_score) || 0;
        const nextScore = Number(recoveryResult.selected?.character_score) || 0;
        if (
          nextVerified && !currentVerified ||
          nextVerified === currentVerified && nextScore > currentScore
        ) {
          best = recoveryResult;
        }
      }
    }
  }

  const selected = best?.selected || selectLivePlateReading([]);
  const chosenReading = best?.reading;
  return {
    ...selected,
    box: surfaceGeometry?.box || expandedBox,
    detection_score: Number(detection.detection_score) || 0,
    candidate_source: 'live-camera-verified',
    alignment_angle: surfaceGeometry?.angleDegrees ?? null,
    candidate_texts: chosenReading?.candidate_texts || [],
    verified: isVerifiedLivePlateReading(selected),
    human_verification_required: true
  };
}

export async function readDetectedPlateCrop(image, onStatus = () => {}) {
  if (!image || !Number.isFinite(image.width) || !Number.isFinite(image.height) ||
      image.width < 64 || image.height < 24) {
    throw new Error('The cropped camera image is too small to recognize.');
  }
  if (image.width * image.height > MAX_IMAGE_PIXELS) {
    throw new Error('The cropped camera image exceeds the safe processing size.');
  }

  onStatus('Reading the detected plate crop…');
  const config = await loadPlateConfig(onStatus);
  const reading = await readPlateRobust(image, config, onStatus, false, true);
  const normalized = String(reading.text || '').replace(/[^A-Z0-9]/gi, '');
  const plates = normalized.length >= 4
    ? [{
        text: normalized,
        character_score: reading.character_score,
        alternative_texts: reading.alternative_texts || [],
        box: { x1: 0, y1: 0, x2: image.width, y2: image.height },
        candidate_source: 'live-camera-detection',
        human_verification_required: true
      }]
    : [];

  return {
    engine: 'browser-fast-alpr-live-crop',
    processing_location: 'device',
    human_verification_required: true,
    plates
  };
}

function isLikelyLowLight(image) {
  const scale = Math.min(1, 128 / Math.max(image.width, image.height));
  const sample = resizeCanvas(
    image,
    Math.max(1, Math.round(image.width * scale)),
    Math.max(1, Math.round(image.height * scale))
  );
  const data = pixelsOf(sample).data;
  let total = 0;
  let count = 0;
  for (let index = 0; index < data.length; index += 16) {
    total += data[index] * 0.2126 + data[index + 1] * 0.7152 + data[index + 2] * 0.0722;
    count += 1;
  }
  return count > 0 && total / count < 92;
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
export async function runBrowserAnpr(file, onStatus = () => {}, preDecodedImage = null, onPlateResult = () => {}) {
  if (!(file instanceof File)) throw new Error('Choose an image file first.');
  if (file.size > 30 * 1024 * 1024) {
    throw new Error('This image is larger than the 30 MB file-size limit.');
  }

  onStatus('Preparing the image for recognition…');
  const image = preDecodedImage && Number.isFinite(preDecodedImage.width) && Number.isFinite(preDecodedImage.height)
    ? preDecodedImage
    : await fileToCanvas(file);

  if (image.width * image.height > MAX_IMAGE_PIXELS) {
    throw new Error('This image exceeds the safe on-device processing size.');
  }

  onStatus('Loading the plate recognition configuration…');
  const config = await loadPlateConfig(onStatus);
  let plates = await runRecognitionPass(image, config, onStatus, onPlateResult);

  if (!plates.length && isLikelyLowLight(image)) {
    onStatus('No plate found in the first pass. Trying a low-light recovery pass…');
    plates = await runRecognitionPass(enhancedCanvas(image), config, onStatus, onPlateResult);
  }

  plates = deduplicatePlateResults(plates);

  return {
    engine: 'browser-fast-alpr-grid-aware',
    processing_location: 'device',
    human_verification_required: true,
    plates
  };
}
