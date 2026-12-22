import * as ort from 'onnxruntime-web';
import { Capacitor, registerPlugin } from '@capacitor/core';

const NativeImageDecoder = registerPlugin('NativeImageDecoder');
import { parse as parseYaml } from 'yaml';

const BASE_URL = import.meta.env.BASE_URL || './';
const localAsset = (path) => new URL(BASE_URL + path, window.location.href).toString();

const URLS = {
  detector: localAsset('models/yolo-v9-t-512-license-plates-end2end.onnx'),
  plateModel: localAsset('models/cct_s_v2_global_v4e3_a70.onnx'),
  plateConfigs: [
    localAsset('models/cct_s_v2_global_plate_config.yaml')
  ],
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

    if (navigator.gpu?.requestAdapter) {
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
      image.onerror = () => reject(new Error('No available image decoder could open this file.'));
      image.src = objectUrl;
    });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function fileToCanvas(file) {
  let source = null;

  if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
    try {
      const decoded = await NativeImageDecoder.decode({
        base64: await readFileAsBase64(file)
      });
      if (decoded?.base64) {
        const binary = atob(decoded.base64);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) {
          bytes[index] = binary.charCodeAt(index);
        }
        source = await loadImageSource(new Blob([bytes], { type: 'image/jpeg' }));
      }
    } catch (error) {
      console.warn('Android native image decoding failed; trying WebView decoders.', error);
    }
  }

  if (!source) {
    try {
      source = await loadImageSource(file);
    } catch (error) {
      throw new Error(
        'This file could not be decoded as an image on this device. Try a supported photo format such as JPG, PNG, GIF, BMP, WebP or HEIC.'
      );
    }
  }

  try {
    const width = source.width || source.naturalWidth;
    const height = source.height || source.naturalHeight;
    if (!width || !height) {
      throw new Error('The selected image has invalid dimensions.');
    }

    const canvas = canvasOf(width, height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('The image could not be prepared for recognition.');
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
    if (accepted.some((other) => iou(other.box, candidate.box) >= 0.5)) continue;
    accepted.push(candidate);
  }
  return accepted.sort((a, b) => a.box.y1 - b.box.y1 || a.box.x1 - b.box.x1);
}

function tileStarts(length, tileLength) {
  const last = Math.max(0, length - tileLength);
  return [...new Set([0, Math.round(last / 2), last])];
}

async function detectPlates(image, onStatus) {
  onStatus?.('Scanning the full image…');
  const full = await detectPlatesSingle(image, onStatus, 0.32);
  const megapixels = (image.width * image.height) / 1_000_000;

  if (megapixels < 0.85 || image.width < 640 || image.height < 420) {
    return suppressDuplicateDetections(full);
  }

  onStatus?.('Scanning nine overlapping high-detail regions…');
  const tileWidth = Math.max(1, Math.ceil(image.width * 0.56));
  const tileHeight = Math.max(1, Math.ceil(image.height * 0.56));
  const lefts = tileStarts(image.width, tileWidth);
  const tops = tileStarts(image.height, tileHeight);
  const combined = [...full];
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

      onStatus?.('Checking high-detail region ' + regionNumber + ' of ' + totalRegions + '…');
      const tile = cropCanvas(image, box);
      if (!tile) continue;

      const regional = await detectPlatesSingle(tile, onStatus, 0.20);
      for (const item of regional) {
        combined.push({
          ...item,
          box: {
            x1: item.box.x1 + left,
            y1: item.box.y1 + top,
            x2: item.box.x2 + left,
            y2: item.box.y2 + top
          }
        });
      }
    }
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

  return {
    text,
    character_score: scores.length ? scores.reduce((sum, value) => sum + value, 0) / scores.length : null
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

async function readPlateRobust(crop, config, onStatus) {
  let best = await readPlate(crop, config, onStatus);
  if (Number.isFinite(best.character_score) && best.character_score >= 0.82) return best;

  const variants = [
    enhancedCanvas(crop),
    deskewLabelCrop(crop, -7),
    deskewLabelCrop(crop, 7)
  ];
  for (const variant of variants) {
    const candidate = await readPlate(variant, config, onStatus);
    if ((candidate.character_score || 0) > (best.character_score || 0)) best = candidate;
    if (best.character_score >= 0.92) break;
  }
  return best;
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

async function runRecognitionPass(image, config, onStatus) {
  const detections = await detectPlates(image, onStatus);
  const results = [];
  for (let index = 0; index < detections.length; index += 1) {
    const detection = detections[index];
    onStatus?.('Reading detected plate ' + (index + 1) + ' of ' + detections.length + '…');
    const crop = cropCanvas(image, expandPlateBox(detection.box, image.width, image.height));
    if (!crop) continue;
    const text = await readPlateRobust(crop, config, onStatus);
    results.push({
      text: text.text,
      detection_score: detection.detection_score,
      character_score: text.character_score,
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
  if (!(file instanceof File)) throw new Error('Choose an image file first.');
  if (file.size > 30 * 1024 * 1024) {
    throw new Error('This image is larger than the 30 MB file-size limit.');
  }

  onStatus('Decoding the selected image…');
  const image = await fileToCanvas(file);
  if (image.width * image.height > 30_000_000) {
    throw new Error('This image is larger than the supported 30-megapixel limit.');
  }

  onStatus('Loading the plate recognition configuration…');
  const config = await loadPlateConfig(onStatus);
  let plates = await runRecognitionPass(image, config, onStatus);

  if (!plates.length || plates.some((plate) => !plate.text || !Number.isFinite(plate.character_score) || plate.character_score < 0.78)) {
    onStatus('Retrying uncertain plates with low-light and contrast enhancement…');
    plates = mergePasses(plates, await runRecognitionPass(enhancedCanvas(image), config, onStatus));
  }

  return {
    engine: 'browser-fast-alpr-onnx-multiscale',
    processing_location: 'device',
    human_verification_required: true,
    plates
  };
}
