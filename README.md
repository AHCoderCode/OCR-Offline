# OCR Offline

An installable Android version of the current browser-based number-plate recognition app from [OCR-App](https://github.com/AHCoderCode/OCR-App).

## Download

The Android APK is published automatically after the GitHub Actions build completes:

**[Download OCR-Offline.apk](https://github.com/AHCoderCode/OCR-Offline/releases/latest/download/OCR-Offline.apk)**

Open the release link on an Android phone, download the APK, and install it. Android may ask you to allow installation from the browser or file manager that opened the APK.

## Shared offline plate database

The shared plate database integration is documented in [Shared plate database setup](docs/SHARED-PLATE-DATABASE.md). It stores plate text and OCR confidence locally, queues offline records, and synchronizes with a hosted database when the phone is online. The first connection requires the app sync password; never enter or commit the TiDB database password in the APK or repository.

## Offline operation

This build packages the exact browser-side recognition models and ONNX Runtime WebAssembly files into the app:

- YOLOv9-t 512 plate detector
- CCT-S v2 global plate-character recognizer and its configuration
- ONNX Runtime WebAssembly JavaScript and binary files, version-pinned and validated during the APK build
- An Android native image-decoding bridge, with WebView fallback decoding

The app uses the WebAssembly-only ONNX Runtime build with the proxy worker disabled for Android WebView compatibility. It verifies the exact runtime JavaScript and WASM binary assets during the APK build. Browser decoding is attempted first for common photo types such as WebP; the Android native decoder is used as a fallback. The app runs locally on the phone. It performs plate detection with an aligned-panel fallback for grid/contact-sheet images, bounded overlapping-region retries for ordinary photos, per-plate character recognition, and limited local contrast/deskew retries for uncertain readings. Image decoding is downscaled to a 10-megapixel processing ceiling to reduce memory pressure on mobile devices. The app displays completed plate readings progressively while processing continues. The results interface uses a black theme with green diagnostic score bars; copying results copies only the recognized plate text. Results are ordered and clearly numbered (Plate 1, Plate 2, Plate 3, and so on). Android decoding tries the platform image decoder first and a bitmap-decoder fallback, with EXIF orientation correction on the fallback path. The APK bundles its models and runtime files, so recognition does not need an OCR API or network connection.

**Offline boundary:** downloading and installing the APK requires an internet connection. After installation, scanning runs on-device without OCR.space, a cloud OCR service, an API key, or a running server. The app accepts image files up to 30 MB and a decoded size up to 30 megapixels. JPEG, PNG, GIF, BMP and WebP are common device formats; HEIC/HEIF and AVIF support depends on the Android version and device codecs. Non-image documents such as PDF files are not plate-image inputs.

## Official Sindh Excise verification

Each recognized plate card includes **Open official Excise lookup**. It opens the public [Sindh Excise vehicle-verification page](https://www.excise.gos.pk/online-services/vehicle-verification) and passes the recognized registration number in the `regno` query parameter. The portal may still require the user to enter the number again, select the correct vehicle category, and complete its security check.

The public portal does not document an unrestricted machine-to-machine vehicle lookup API. Therefore this app does not scrape the portal, automate its security check, or claim that a plate is registered or unregistered based on a failed or missing lookup. The in-app automatic lookup remains disabled until an authorised live service is configured through `VITE_VEHICLE_LOOKUP_URL`. The local cache only reuses successful responses from that configured service; cached results can become stale. Cached lookups can be fast, but a live network lookup cannot be guaranteed to finish within 750 ms.

## Build locally

Requirements: Node.js 24+, Android Studio/Android SDK, and Java 21.

```powershell
npm install
npm run build:offline
npx cap add android
npx cap sync android
cd android
.\gradlew.bat assembleDebug
```

The APK is written to `android/app/build/outputs/apk/debug/app-debug.apk`.

## GitHub Actions

Pushing to `main` or manually running **Build Android APK** downloads the model assets, builds the Vite app, wraps it with Capacitor, and publishes the installable APK as both a workflow artifact and a GitHub Release asset.

Large model and WebAssembly binaries are downloaded during the build and embedded in the APK; they are intentionally not committed to Git.

## Important model and privacy notes

This is an educational/offline build of the existing recognition pipeline, not a newly trained OCR model. The plate OCR model's published model card limits its use to non-commercial research; review the model card and all upstream terms before any use outside a non-commercial assignment or research demonstration. The detector and nearby-text recognizer have their own notices in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Recognition scores are diagnostic model scores, not proof that a full plate is correct. The model has not been validated against every plate format or camera condition. Verify readings visually and process only images you are authorized to use. Do not use OCR output alone to make consequential access decisions or identify a vehicle owner.
