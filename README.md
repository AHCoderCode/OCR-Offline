# OCR Offline

An installable Android version of the current browser-based number-plate recognition app from [OCR-App](https://github.com/AHCoderCode/OCR-App).

## Download

The Android APK is published automatically after the GitHub Actions build completes:

**[Download OCR-Offline.apk](https://github.com/AHCoderCode/OCR-Offline/releases/latest/download/OCR-Offline.apk)**

Open the release link on an Android phone, download the APK, and install it. Android may ask you to allow installation from the browser or file manager that opened the APK.

## Offline operation

This build packages the exact browser-side recognition models and ONNX Runtime WebAssembly files into the app:

- YOLOv9-t 512 plate detector
- CCT-S v2 global plate-character recognizer and its configuration
- PP-OCRv6 small English recognizer and character dictionary for nearby visible labels
- ONNX Runtime WebAssembly files

The app uses the same browser recognition pipeline as the website: plate detection, character recognition, the enhanced-image retry for uncertain results, and separate nearby-text OCR for visible region/city text. The APK includes those runtime assets, so first launch and image recognition do not need to download models or contact an OCR API.

**Offline boundary:** downloading the APK and installing it requires an internet connection. After installation, turn on airplane mode and test recognition; scanning itself should work without internet. The app does not need OCR.space, a cloud OCR service, an API key, or a running server.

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
