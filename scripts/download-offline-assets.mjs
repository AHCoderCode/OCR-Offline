import { copyFile, mkdir, readdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';

const modelDir = resolve('public/models');
const wasmDir = resolve('public/wasm');
await mkdir(modelDir, { recursive: true });
await mkdir(wasmDir, { recursive: true });

const assets = [
  {
    name: 'yolo-v9-t-512-license-plates-end2end.onnx',
    url: 'https://huggingface.co/wide-video/open-image-models-v0.5.1/resolve/main/yolo-v9-t-512-license-plates-end2end.onnx',
    minBytes: 1000000
  },
  {
    name: 'cct_s_v2_global_v4e3_a70.onnx',
    url: 'https://huggingface.co/bola23/trafficvision-plate-ocr-cct-s/resolve/main/cct_s_v2_global_v4e3_a70.onnx',
    minBytes: 1000000,
    sha256: '106e30ecd48eade3810fd6cee6e0ebd4956ee36b37a227fef6c3a21759f05545'
  },
  {
    name: 'cct_s_v2_global_plate_config.yaml',
    url: 'https://huggingface.co/bola23/trafficvision-plate-ocr-cct-s/resolve/main/cct_s_v2_global_plate_config.yaml',
    minBytes: 100
  },
  {
    name: 'PP-OCRv6_rec_small.onnx',
    url: 'https://huggingface.co/DjB314/RapidOCR/resolve/main/v3.9.2/onnx/PP-OCRv6/rec/PP-OCRv6_rec_small.onnx',
    minBytes: 100000,
    sha256: '6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884'
  },
  {
    name: 'ppocrv6_dict.txt',
    url: 'https://huggingface.co/DjB314/RapidOCR/resolve/main/v3.9.2/paddle/PP-OCRv6/rec/PP-OCRv6_rec_small/ppocrv6_dict.txt',
    minBytes: 1000
  }
];

async function downloadAsset(asset) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(asset.url, {
        headers: { 'User-Agent': 'OCR-Offline-asset-builder/1.0' },
        redirect: 'follow'
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} while downloading ${asset.name}`);
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length < asset.minBytes) {
        throw new Error(`Downloaded ${asset.name} is unexpectedly small (${bytes.length} bytes)`);
      }
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (asset.sha256 && digest !== asset.sha256) {
        throw new Error(`SHA-256 mismatch for ${asset.name}: ${digest}`);
      }
      await writeFile(join(modelDir, asset.name), bytes);
      console.log(`Prepared ${asset.name}: ${bytes.length.toLocaleString()} bytes`);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        console.warn(`Attempt ${attempt} failed for ${asset.name}: ${error.message}`);
      }
    }
  }
  throw lastError;
}

for (const asset of assets) await downloadAsset(asset);

const runtimeDist = resolve('node_modules/onnxruntime-web/dist');
const runtimeFiles = (await readdir(runtimeDist)).filter((name) =>
  name.startsWith('ort-wasm') && /\.(wasm|mjs|js)$/.test(name)
);
if (!runtimeFiles.some((name) => name.endsWith('.wasm'))) {
  throw new Error('ONNX Runtime WebAssembly binaries were not found in node_modules.');
}
for (const name of runtimeFiles) {
  await copyFile(join(runtimeDist, name), join(wasmDir, name));
}
console.log(`Prepared ${runtimeFiles.length} ONNX Runtime WebAssembly files.`);
