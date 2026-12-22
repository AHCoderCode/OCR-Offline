# Python ANPR service

This folder contains the Python API and the first image-recognition pipeline for the number-plate reader.

## What the first version does

- Detects plate regions with the configured FastALPR detector.
- Reads registration characters with the configured FastALPR plate OCR model.
- Runs a separate English OCR pass over each detected plate crop to read visible jurisdiction words such as `SINDH`, `PESHAWAR`, and `ICT`.
- Runs a separate Urdu-capable PP-OCRv5 Arabic recognition pass to read explicit Urdu country labels such as `پاکستان`.
- Reports `country_hint` separately from `region_hint` and `city_hint`; `PK` or `پاکستان` identifies Pakistan, not a province.
- Runs the original image first.
- If no plate is found or a reading has a missing/low model score, retries once with same-size CLAHE contrast enhancement and mild sharpening.
- Merges overlapping detections from both passes and returns different readings as alternatives instead of silently discarding them.
- Keeps coordinates in the original, EXIF-corrected image coordinate space.
- Returns model scores as diagnostics and always marks results as requiring human verification.

## Important model status

The current version is a self-hosted Python pipeline that integrates pretrained open-source model packages. It is **not yet a model trained by this repository**, and it has not been validated on a representative Pakistani number-plate dataset. The 608 detector and global plate OCR model are starting points, not a promise that every country's plate, camera angle, lighting condition, or plate style will be recognized.

The next model-development stage is to assemble a properly licensed, consented, labeled dataset for the target plate formats, define train/validation/test splits, and evaluate or fine-tune models. Keep test images separate from training images to avoid misleading accuracy results.

## Local setup on Windows

Use Python 3.12.

1. Open PowerShell in the `anpr-service` folder.
2. Create and activate a virtual environment:

   ```powershell
   py -3.12 -m venv .venv
   .\.venv\Scripts\Activate.ps1
   ```

3. Install dependencies and test tools:

   ```powershell
   python -m pip install --upgrade pip
   pip install -r requirements-dev.txt
   ```

4. Run the unit tests. They do not download model weights:

   ```powershell
   pytest -q tests
   ```

5. Set a local-only API key and start the service:

   ```powershell
   $env:ANPR_API_KEY = "local-development-secret"
   python -m uvicorn main:app --host 127.0.0.1 --port 8000
   ```

6. Open `http://127.0.0.1:8000/health` to check service status. The first model initialization downloads model files and therefore needs internet access. Subsequent starts can use the local model cache.

Do not use a real secret in source files, chat messages, screenshots, or commits.

## Configuration

The defaults are in `.env.example`:

- `ANPR_API_KEY`: shared secret required by the API.
- `ANPR_DETECTOR_MODEL`: plate detector model name.
- `ANPR_OCR_MODEL`: plate-character model name.
- `ANPR_DETECTOR_CONFIDENCE`: initial detector threshold.
- `ANPR_ENABLE_ENHANCED_RETRY`: enable/disable the second image pass.
- `ANPR_RETRY_OCR_CONFIDENCE`: retry threshold for character model scores.
- Region text extraction uses RapidOCR's English PP-OCRv6 small model on CPU.
- Urdu-script country-label recognition uses RapidOCR's PP-OCRv5 Arabic mobile recognizer on CPU. The upstream model documentation lists Urdu support; right-to-left processing is enabled with the `rtl` package extra.

The retry threshold is a development control, not a validated confidence threshold. Model scores are not calibrated probabilities that a full plate reading is correct.

## API

- `GET /`: service information.
- `GET /health`: model initialization status and configured model names.
- `POST /recognize` results include `country_hint`, `country_score`, `country_source`, `country_text`, and `urdu_texts` in addition to region and city fields.
- `POST /recognize`: multipart form field `file`, with the secret in the `x-api-key` header.

Accepted image types are JPG, PNG, and WebP. The upload limit is 4 MB and the decoded image limit is 30 megapixels.

## Current limitations

- No custom-trained model weights are included yet.
- The jurisdiction reader uses general English OCR for province/city labels and an Urdu-capable Arabic-script OCR pass for country labels. It has not yet been validated on a representative Pakistani plate dataset. If no explicit province/city label is legible, the region is returned as unknown rather than trusting the FastALPR model's country guess.
- `Pakistan`, `PK`, and `پاکستان` are country labels; they do not determine a province. `ICT` is treated as Islamabad Capital Territory only when it appears as a standalone text token.
- The pipeline does not yet perform true four-corner perspective rectification; the detector returns an axis-aligned plate box.
- A still image is processed independently; there is no multi-frame voting or tracking.
- Very small, obscured, damaged, reflective, blurred, or extreme-angle plates may be missed or misread.
- OCR does not establish plate authenticity, registration, ownership, or permission to enter a site.

Use only images you are authorized to process. Check every reading against the original image and an independent trusted record before taking any consequential action. Do not use a model score alone to approve or deny access.

## Cost and deployment

Local development and inference do not incur a per-image OCR-provider charge. They still use the computer's hardware and electricity; model files must be downloaded initially. A website that processes images while your computer is off needs a running host somewhere. This repository does not currently include a deployed Python service, and no always-on hosting cost or unlimited capacity is promised.

Review the terms for each model weight and training dataset separately before commercial or operational use.
