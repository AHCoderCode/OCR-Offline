import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const packageDirectory = resolve('android/app/src/main/java/com/ahcoder/ocr/offline');
const templatePath = resolve('scripts/native-image-decoder.template.java');
const pluginPath = resolve(packageDirectory, 'NativeImageDecoderPlugin.java');
const activityPath = resolve(packageDirectory, 'MainActivity.java');

await mkdir(packageDirectory, { recursive: true });
const plugin = await readFile(templatePath, 'utf8');
await writeFile(pluginPath, plugin, 'utf8');

const activity = `package com.ahcoder.ocr.offline;

import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(NativeImageDecoderPlugin.class);
        super.onCreate(savedInstanceState);
        getWindow().setBackgroundDrawable(new ColorDrawable(Color.BLACK));
        getWindow().getDecorView().setBackgroundColor(Color.BLACK);
        getWindow().setStatusBarColor(Color.BLACK);
        getWindow().setNavigationBarColor(Color.BLACK);
    }
}
`;
await writeFile(activityPath, activity, 'utf8');

const manifestPath = resolve('android/app/src/main/AndroidManifest.xml');
let manifest = await readFile(manifestPath, 'utf8');
const cameraPermissionPattern = /<uses-permission\b[^>]*\bandroid:name=["']android\.permission\.CAMERA["'][^>]*\/?>/;
if (!cameraPermissionPattern.test(manifest)) {
  const applicationTag = manifest.indexOf('<application');
  if (applicationTag < 0) throw new Error('Android manifest has no application element.');
  manifest = manifest.slice(0, applicationTag) +
    '    <uses-permission android:name="android.permission.CAMERA" />\n' +
    manifest.slice(applicationTag);
}

const cameraFeaturePattern = /<uses-feature\b[^>]*\bandroid:name=["']android\.hardware\.camera["'][^>]*\/?>/;
if (!cameraFeaturePattern.test(manifest)) {
  const applicationTag = manifest.indexOf('<application');
  if (applicationTag < 0) throw new Error('Android manifest has no application element.');
  manifest = manifest.slice(0, applicationTag) +
    '    <uses-feature android:name="android.hardware.camera" android:required="false" />\n' +
    manifest.slice(applicationTag);
}

if (!cameraPermissionPattern.test(manifest)) {
  throw new Error('Android camera permission is missing from the generated manifest.');
}
await writeFile(manifestPath, manifest, 'utf8');
console.log('Installed the native image decoder and verified Android runtime camera permission.');
