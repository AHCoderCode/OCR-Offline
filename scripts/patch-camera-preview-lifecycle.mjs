import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const pluginFile = resolve(
  'node_modules/@capacitor-community/camera-preview/android/src/main/java/com/ahm/capacitor/camera/preview/CameraPreview.java'
);

let source;
try {
  source = await readFile(pluginFile, 'utf8');
} catch (error) {
  throw new Error('Could not locate the installed CameraPreview Android source.', { cause: error });
}

const signature = 'public void stop(final PluginCall call)';
const start = source.indexOf(signature);
if (start < 0) throw new Error('CameraPreview.stop() was not found; refusing to create an unverified APK.');

const end = source.indexOf('\n    @PluginMethod', start);
if (end < 0) throw new Error('Could not determine the end of CameraPreview.stop().');

let stopBlock = source.slice(start, end);
const oldBackground = 'getBridge().getWebView().setBackgroundColor(Color.WHITE);';
if (stopBlock.includes(oldBackground)) {
  stopBlock = stopBlock.replace(oldBackground, 'getBridge().getWebView().setBackgroundColor(Color.BLACK);');
}

const oldRemove = '                            ((ViewGroup) getBridge().getWebView().getParent()).removeView(containerView);\n';
if (stopBlock.includes(oldRemove)) {
  stopBlock = stopBlock.replace(oldRemove, '');
}

const commitLine = '                            fragmentTransaction.commitAllowingStateLoss();';
if (stopBlock.includes(commitLine) && !stopBlock.includes('fragmentManager.executePendingTransactions();')) {
  stopBlock = stopBlock.replace(
    commitLine,
    commitLine + '\n                            fragmentManager.executePendingTransactions();'
  );
}

const fragmentNull = '                            fragment = null;';
if (stopBlock.includes(fragmentNull) && !stopBlock.includes('setBackgroundColor(Color.BLACK);')) {
  stopBlock = stopBlock.replace(
    fragmentNull,
    fragmentNull +
      '\n\n                            ((ViewGroup) getBridge().getWebView().getParent()).removeView(containerView);' +
      '\n                            getBridge().getWebView().setBackgroundColor(Color.BLACK);'
  );
}

if (
  stopBlock.includes(oldBackground) ||
  stopBlock.includes(oldRemove) ||
  !stopBlock.includes('fragmentManager.executePendingTransactions();') ||
  !stopBlock.includes('setBackgroundColor(Color.BLACK);')
) {
  throw new Error('CameraPreview.stop() could not be patched safely; refusing to build a broken camera lifecycle.');
}

const updated = source.slice(0, start) + stopBlock + source.slice(end);
if (updated !== source) {
  await writeFile(pluginFile, updated, 'utf8');
  console.log('Patched CameraPreview.stop(): synchronous fragment cleanup and black WebView background.');
} else {
  console.log('CameraPreview.stop() already has the required lifecycle fixes.');
}
