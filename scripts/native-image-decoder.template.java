package com.ahcoder.ocr.offline;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.ImageDecoder;
import android.os.Build;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;

@CapacitorPlugin(name = "NativeImageDecoder")
public class NativeImageDecoderPlugin extends Plugin {
    private static final long MAX_PIXELS = 30_000_000L;

    @PluginMethod
    public void decode(PluginCall call) {
        String encoded = call.getString("base64");
        if (encoded == null || encoded.isEmpty()) {
            call.reject("No image data was provided.");
            return;
        }

        Bitmap bitmap = null;
        try {
            byte[] input = Base64.decode(encoded, Base64.DEFAULT);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                ImageDecoder.Source source = ImageDecoder.createSource(ByteBuffer.wrap(input));
                bitmap = ImageDecoder.decodeBitmap(source, (decoder, info, sourceInfo) -> {
                    decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
                    int width = info.getSize().getWidth();
                    int height = info.getSize().getHeight();
                    long pixels = (long) width * (long) height;
                    if (pixels > MAX_PIXELS) {
                        double scale = Math.sqrt((double) MAX_PIXELS / (double) pixels);
                        decoder.setTargetSize(
                            Math.max(1, (int) Math.round(width * scale)),
                            Math.max(1, (int) Math.round(height * scale))
                        );
                    }
                });
            } else {
                BitmapFactory.Options bounds = new BitmapFactory.Options();
                bounds.inJustDecodeBounds = true;
                BitmapFactory.decodeByteArray(input, 0, input.length, bounds);
                long pixels = (long) bounds.outWidth * (long) bounds.outHeight;
                int sample = 1;
                while (pixels / (long) sample / (long) sample > MAX_PIXELS) sample *= 2;
                BitmapFactory.Options options = new BitmapFactory.Options();
                options.inSampleSize = sample;
                options.inPreferredConfig = Bitmap.Config.ARGB_8888;
                bitmap = BitmapFactory.decodeByteArray(input, 0, input.length, options);
            }

            if (bitmap == null || bitmap.getWidth() < 1 || bitmap.getHeight() < 1) {
                throw new IllegalArgumentException("The Android image decoder returned an empty image.");
            }

            ByteArrayOutputStream output = new ByteArrayOutputStream();
            if (!bitmap.compress(Bitmap.CompressFormat.JPEG, 94, output)) {
                throw new IllegalStateException("The decoded image could not be converted for recognition.");
            }

            JSObject result = new JSObject();
            result.put("base64", Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP));
            result.put("width", bitmap.getWidth());
            result.put("height", bitmap.getHeight());
            result.put("mimeType", "image/jpeg");
            call.resolve(result);
        } catch (Exception error) {
            call.reject("Android could not decode this image format: " + error.getMessage(), error);
        } finally {
            if (bitmap != null && !bitmap.isRecycled()) bitmap.recycle();
        }
    }
}
