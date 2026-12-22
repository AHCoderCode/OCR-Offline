package com.ahcoder.ocr.offline;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.ImageDecoder;
import android.graphics.Matrix;
import android.media.ExifInterface;
import android.os.Build;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;

@CapacitorPlugin(name = "NativeImageDecoder")
public class NativeImageDecoderPlugin extends Plugin {
    private static final long MAX_PIXELS = 24_000_000L;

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
            if (input.length == 0) {
                throw new IllegalArgumentException("The selected file is empty.");
            }

            Exception imageDecoderError = null;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                try {
                    bitmap = decodeWithImageDecoder(input);
                } catch (Exception error) {
                    imageDecoderError = error;
                }
            }

            if (bitmap == null) {
                try {
                    bitmap = decodeWithBitmapFactory(input);
                } catch (Exception fallbackError) {
                    if (imageDecoderError != null) {
                        fallbackError.addSuppressed(imageDecoderError);
                    }
                    throw fallbackError;
                }
            }

            if (bitmap == null || bitmap.getWidth() < 1 || bitmap.getHeight() < 1) {
                throw new IllegalArgumentException("Android could not decode this image.");
            }

            ByteArrayOutputStream output = new ByteArrayOutputStream();
            if (!bitmap.compress(Bitmap.CompressFormat.JPEG, 95, output)) {
                throw new IllegalStateException("The decoded image could not be converted for recognition.");
            }

            JSObject result = new JSObject();
            result.put("base64", Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP));
            result.put("width", bitmap.getWidth());
            result.put("height", bitmap.getHeight());
            result.put("mimeType", "image/jpeg");
            call.resolve(result);
        } catch (Exception error) {
            call.reject(
                "This image format is not supported by the available Android decoders, or the file is damaged. " +
                "Try a photo format supported by your phone, such as JPEG, PNG, WebP, HEIC/HEIF or AVIF where available. " +
                "Details: " + error.getMessage(),
                error
            );
        } finally {
            if (bitmap != null && !bitmap.isRecycled()) bitmap.recycle();
        }
    }

    private Bitmap decodeWithImageDecoder(byte[] input) throws IOException {
        ImageDecoder.Source source = ImageDecoder.createSource(ByteBuffer.wrap(input));
        return ImageDecoder.decodeBitmap(source, (decoder, info, sourceInfo) -> {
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
    }

    private Bitmap decodeWithBitmapFactory(byte[] input) throws IOException {
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(input, 0, input.length, bounds);

        if (bounds.outWidth < 1 || bounds.outHeight < 1) {
            throw new IllegalArgumentException("The file is not a supported raster image.");
        }

        long pixels = (long) bounds.outWidth * (long) bounds.outHeight;
        int sample = 1;
        while (pixels / ((long) sample * (long) sample) > MAX_PIXELS && sample < 1024) {
            sample *= 2;
        }

        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inSampleSize = sample;
        options.inPreferredConfig = Bitmap.Config.ARGB_8888;
        Bitmap bitmap = BitmapFactory.decodeByteArray(input, 0, input.length, options);
        if (bitmap == null) {
            throw new IllegalArgumentException("The Android bitmap decoder returned no image.");
        }

        return applyExifOrientation(bitmap, input);
    }

    private Bitmap applyExifOrientation(Bitmap bitmap, byte[] input) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return bitmap;

        try {
            ExifInterface exif = new ExifInterface(new ByteArrayInputStream(input));
            int orientation = exif.getAttributeInt(
                ExifInterface.TAG_ORIENTATION,
                ExifInterface.ORIENTATION_NORMAL
            );

            Matrix matrix = new Matrix();
            switch (orientation) {
                case ExifInterface.ORIENTATION_FLIP_HORIZONTAL:
                    matrix.setScale(-1f, 1f);
                    break;
                case ExifInterface.ORIENTATION_ROTATE_180:
                    matrix.setRotate(180f);
                    break;
                case ExifInterface.ORIENTATION_FLIP_VERTICAL:
                    matrix.setScale(1f, -1f);
                    break;
                case ExifInterface.ORIENTATION_TRANSPOSE:
                    matrix.setRotate(90f);
                    matrix.postScale(-1f, 1f);
                    break;
                case ExifInterface.ORIENTATION_ROTATE_90:
                    matrix.setRotate(90f);
                    break;
                case ExifInterface.ORIENTATION_TRANSVERSE:
                    matrix.setRotate(270f);
                    matrix.postScale(-1f, 1f);
                    break;
                case ExifInterface.ORIENTATION_ROTATE_270:
                    matrix.setRotate(270f);
                    break;
                default:
                    return bitmap;
            }

            Bitmap oriented = Bitmap.createBitmap(
                bitmap,
                0,
                0,
                bitmap.getWidth(),
                bitmap.getHeight(),
                matrix,
                true
            );
            if (oriented != bitmap) bitmap.recycle();
            return oriented;
        } catch (Exception ignored) {
            return bitmap;
        }
    }
}
