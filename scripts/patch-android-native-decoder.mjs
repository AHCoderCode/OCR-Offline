import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const packageDirectory = resolve('android/app/src/main/java/com/ahcoder/ocr/offline');
const pluginPath = resolve(packageDirectory, 'NativeImageDecoderPlugin.java');
const activityPath = resolve(packageDirectory, 'MainActivity.java');

await mkdir(packageDirectory, { recursive: true });

const plugin = "package com.ahcoder.ocr.offline;\n\nimport android.graphics.Bitmap;\nimport android.graphics.BitmapFactory;\nimport android.graphics.ImageDecoder;\nimport android.os.Build;\nimport android.util.Base64;\n\nimport com.getcapacitor.JSObject;\nimport com.getcapacitor.Plugin;\nimport com.getcapacitor.PluginCall;\nimport com.getcapacitor.PluginMethod;\nimport com.getcapacitor.annotation.CapacitorPlugin;\n\nimport java.io.ByteArrayOutputStream;\nimport java.nio.ByteBuffer;\n\n@CapacitorPlugin(name = \"NativeImageDecoder\")\npublic class NativeImageDecoderPlugin extends Plugin {\n    private static final long MAX_PIXELS = 30_000_000L;\n\n    @PluginMethod\n    public void decode(PluginCall call) {\n        String encoded = call.getString(\"base64\");\n        if (encoded == null || encoded.isEmpty()) {\n            call.reject(\"No image data was provided.\");\n            return;\n        }\n\n        Bitmap bitmap = null;\n        try {\n            byte[] input = Base64.decode(encoded, Base64.DEFAULT);\n            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {\n                ImageDecoder.Source source = ImageDecoder.createSource(ByteBuffer.wrap(input));\n                bitmap = ImageDecoder.decodeBitmap(source, (decoder, info, sourceInfo) -> {\n                    decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);\n                    int width = info.getSize().getWidth();\n                    int height = info.getSize().getHeight();\n                    long pixels = (long) width * (long) height;\n                    if (pixels > MAX_PIXELS) {\n                        double scale = Math.sqrt((double) MAX_PIXELS / (double) pixels);\n                        decoder.setTargetSize(\n                            Math.max(1, (int) Math.round(width * scale)),\n                            Math.max(1, (int) Math.round(height * scale))\n                        );\n                    }\n                });\n            } else {\n                BitmapFactory.Options bounds = new BitmapFactory.Options();\n                bounds.inJustDecodeBounds = true;\n                BitmapFactory.decodeByteArray(input, 0, input.length, bounds);\n                long pixels = (long) bounds.outWidth * (long) bounds.outHeight;\n                int sample = 1;\n                while (pixels / (long) sample / (long) sample > MAX_PIXELS) sample *= 2;\n                BitmapFactory.Options options = new BitmapFactory.Options();\n                options.inSampleSize = sample;\n                options.inPreferredConfig = Bitmap.Config.ARGB_8888;\n                bitmap = BitmapFactory.decodeByteArray(input, 0, input.length, options);\n            }\n\n            if (bitmap == null || bitmap.getWidth() < 1 || bitmap.getHeight() < 1) {\n                throw new IllegalArgumentException(\"The Android image decoder returned an empty image.\");\n            }\n\n            ByteArrayOutputStream output = new ByteArrayOutputStream();\n            if (!bitmap.compress(Bitmap.CompressFormat.JPEG, 94, output)) {\n                throw new IllegalStateException(\"The decoded image could not be converted for recognition.\");\n            }\n\n            JSObject result = new JSObject();\n            result.put(\"base64\", Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP));\n            result.put(\"width\", bitmap.getWidth());\n            result.put(\"height\", bitmap.getHeight());\n            result.put(\"mimeType\", \"image/jpeg\");\n            call.resolve(result);\n        } catch (Exception error) {\n            call.reject(\"Android could not decode this image format: \" + error.getMessage(), error);\n        } finally {\n            if (bitmap != null && !bitmap.isRecycled()) bitmap.recycle();\n        }\n    }\n}\n";
await writeFile(pluginPath, plugin, 'utf8');

let activity = await readFile(activityPath, 'utf8');
if (!activity.includes('NativeImageDecoderPlugin.class')) {
  if (!activity.includes('import android.os.Bundle;')) {
    activity = activity.replace('import com.getcapacitor.BridgeActivity;', 'import android.os.Bundle;\nimport com.getcapacitor.BridgeActivity;');
  }
  activity = activity.replace(
    /public class MainActivity extends BridgeActivity\\s*\\{\\s*\\}/,
    'public class MainActivity extends BridgeActivity {\\n    @Override\\n    public void onCreate(Bundle savedInstanceState) {\\n        registerPlugin(NativeImageDecoderPlugin.class);\\n        super.onCreate(savedInstanceState);\\n    }\\n}'
  );
  if (!activity.includes('NativeImageDecoderPlugin.class')) {
    throw new Error('Could not register NativeImageDecoderPlugin in MainActivity.java');
  }
  await writeFile(activityPath, activity, 'utf8');
}
console.log('Registered the native Android image decoder.');
