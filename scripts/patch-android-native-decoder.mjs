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

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(NativeImageDecoderPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
`;
await writeFile(activityPath, activity, 'utf8');
console.log('Installed and registered the native Android image decoder.');
