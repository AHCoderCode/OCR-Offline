import asyncio
import logging
import os
import re
import secrets
import threading
import unicodedata
import warnings
from contextlib import asynccontextmanager
from io import BytesIO
from statistics import fmean
from typing import Any

import cv2
import numpy as np
from fast_alpr import ALPR
from rapidocr import LangDet, LangRec, ModelType, OCRVersion, RapidOCR
from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from PIL import Image, ImageOps, UnidentifiedImageError

MAX_UPLOAD_BYTES = 4 * 1024 * 1024
MAX_IMAGE_PIXELS = 30_000_000
DEFAULT_DETECTOR_MODEL = "yolo-v9-s-608-license-plate-end2end"
DEFAULT_OCR_MODEL = "cct-s-v2-global-model"

Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS

logger = logging.getLogger(__name__)

_engine: ALPR | None = None
_region_ocr: RapidOCR | None = None
_urdu_region_ocr: RapidOCR | None = None
_engine_lock = threading.Lock()
_region_ocr_lock = threading.Lock()
_urdu_region_ocr_lock = threading.Lock()
_inference_lock = threading.Lock()


def env_bool(name: str, default: bool) -> bool:
    value = os.getenv(name)

    if value is None:
        return default

    return value.strip().lower() in {"1", "true", "yes", "on"}


def model_names() -> tuple[str, str]:
    return (
        os.getenv("ANPR_DETECTOR_MODEL", DEFAULT_DETECTOR_MODEL),
        os.getenv("ANPR_OCR_MODEL", DEFAULT_OCR_MODEL),
    )


def get_engine() -> ALPR:
    global _engine

    with _engine_lock:
        if _engine is None:
            detector_model, ocr_model = model_names()
            detector_confidence = float(
                os.getenv("ANPR_DETECTOR_CONFIDENCE", "0.35")
            )

            if not 0 < detector_confidence < 1:
                raise ValueError("ANPR_DETECTOR_CONFIDENCE must be between 0 and 1.")

            _engine = ALPR(
                detector_model=detector_model,
                detector_conf_thresh=detector_confidence,
                ocr_model=ocr_model,
                ocr_device="cpu",
            )

        return _engine


@asynccontextmanager
async def lifespan(_: FastAPI):
    await asyncio.to_thread(get_engine)
    yield


app = FastAPI(
    title="Number Plate Recognition API",
    version="0.2.0",
    lifespan=lifespan,
)


def normalize_plate_text(value: Any) -> str:
    """Remove separators while keeping Unicode letters and digits."""
    return "".join(
        character
        for character in str(value or "").strip().upper()
        if character.isalnum()
    )


REGION_LABELS = (
    ("KHYBERPAKHTUNKHWA", "Khyber Pakhtunkhwa", None),
    ("AZADJAMMUKASHMIR", "Azad Jammu and Kashmir", None),
    ("GILGITBALTISTAN", "Gilgit-Baltistan", None),
    ("BALOCHISTAN", "Balochistan", None),
    ("PESHAWAR", "Khyber Pakhtunkhwa", "Peshawar"),
    ("KARACHI", "Sindh", "Karachi"),
    ("QUETTA", "Balochistan", "Quetta"),
    ("LAHORE", "Punjab", "Lahore"),
    ("MULTAN", "Punjab", "Multan"),
    ("MUZAFFARABAD", "Azad Jammu and Kashmir", "Muzaffarabad"),
    ("ICT", "Islamabad Capital Territory", "Islamabad"),
    ("ISLAMABAD", "Islamabad Capital Territory", "Islamabad"),
    ("SINDH", "Sindh", None),
    ("PUNJAB", "Punjab", None),
    ("GILGIT", "Gilgit-Baltistan", "Gilgit"),
)


def normalize_region_text(value: Any) -> str:
    return re.sub(r"[^A-Z]", "", str(value or "").upper())


def match_region_label(texts: list[str]) -> dict[str, Any] | None:
    matches: list[tuple[str, str | None, str, int]] = []

    for index, raw_text in enumerate(texts):
        raw_value = str(raw_text)
        normalized = normalize_region_text(raw_value)
        tokens = re.findall(r"[A-Z0-9]+", raw_value.upper())

        if not normalized and not tokens:
            continue

        for marker, region, city in REGION_LABELS:
            # ICT must be a standalone marker; matching it inside words such as
            # FICT would create a false Islamabad result.
            found = marker in tokens if marker == "ICT" else marker in normalized
            if found:
                matches.append((region, city, raw_value, index))

    regions = {item[0] for item in matches}

    if len(regions) != 1:
        return None

    region = next(iter(regions))
    region_matches = [item for item in matches if item[0] == region]
    city = next((item[1] for item in region_matches if item[1]), None)
    matched = region_matches[0]

    return {
        "region_hint": region,
        "city_hint": city,
        "matched_text": matched[2],
        "match_index": matched[3],
    }


def normalize_urdu_label(value: Any) -> str:
    normalized = unicodedata.normalize("NFKC", str(value or "")).replace("\u0640", "")
    return "".join(
        character
        for character in normalized
        if character.isalnum() and not unicodedata.combining(character)
    )


def match_country_label(
    english_texts: list[str],
    urdu_texts: list[str],
) -> dict[str, Any] | None:
    for index, raw_text in enumerate(english_texts):
        raw_value = str(raw_text)
        tokens = re.findall(r"[A-Z0-9]+", raw_value.upper())
        compact = normalize_region_text(raw_value)

        if "PAKISTAN" in tokens or "PAKISTAN" in compact:
            return {
                "country_hint": "Pakistan",
                "matched_text": raw_value,
                "match_index": index,
                "language": "english",
            }

        # PK is accepted only as a standalone token, never as a substring
        # inside a registration number or unrelated word.
        if "PK" in tokens:
            return {
                "country_hint": "Pakistan",
                "matched_text": raw_value,
                "match_index": index,
                "language": "english",
            }

    for index, raw_text in enumerate(urdu_texts):
        raw_value = str(raw_text)
        normalized = normalize_urdu_label(raw_value)

        # Arabic-script OCR may render the Urdu letter پ as ب and may
        # add the Arabic definite article. Accept only complete normalized
        # label variants observed on Pakistani plates, not substrings.
        if normalized in {"پاکستان", "الباكستان", "باكستان"}:
            return {
                "country_hint": "Pakistan",
                "matched_text": raw_value,
                "match_index": index,
                "language": "urdu",
            }

    return None


def get_region_ocr() -> RapidOCR:
    global _region_ocr

    with _region_ocr_lock:
        if _region_ocr is None:
            _region_ocr = RapidOCR(
                params={
                    "Det.lang_type": "en",
                    "Rec.lang_type": "en",
                }
            )

        return _region_ocr


def get_urdu_region_ocr() -> RapidOCR:
    global _urdu_region_ocr

    with _urdu_region_ocr_lock:
        if _urdu_region_ocr is None:
            _urdu_region_ocr = RapidOCR(
                params={
                    "Det.lang_type": LangDet.EN,
                    "Rec.lang_type": LangRec.ARABIC,
                    "Rec.model_type": ModelType.MOBILE,
                    "Rec.ocr_version": OCRVersion.PPOCRV5,
                }
            )

        return _urdu_region_ocr


def read_plate_jurisdiction(
    frame: np.ndarray,
    box: dict[str, int],
) -> dict[str, Any]:
    height, width = frame.shape[:2]
    padding_x = max(2, int((box["x2"] - box["x1"]) * 0.04))
    padding_y = max(2, int((box["y2"] - box["y1"]) * 0.08))
    x1 = max(0, box["x1"] - padding_x)
    y1 = max(0, box["y1"] - padding_y)
    x2 = min(width, box["x2"] + padding_x)
    y2 = min(height, box["y2"] + padding_y)
    crop = frame[y1:y2, x1:x2]

    if crop.size == 0:
        return {
            "region_hint": None,
            "city_hint": None,
            "region_score": None,
            "region_source": "plate_crop_unavailable",
            "region_texts": [],
            "country_hint": None,
            "country_score": None,
            "country_source": "plate_crop_unavailable",
            "country_text": None,
            "urdu_texts": [],
            "urdu_ocr_status": "not_run",
        }

    longest_side = max(crop.shape[:2])
    if longest_side < 640:
        scale = min(3.0, 640 / longest_side)
        crop = cv2.resize(
            crop,
            None,
            fx=scale,
            fy=scale,
            interpolation=cv2.INTER_CUBIC,
        )

    english_result = get_region_ocr()(crop)
    english_texts = [
        str(value) for value in (getattr(english_result, "txts", None) or ())
    ]
    english_scores = list(getattr(english_result, "scores", None) or ())
    region_match = match_region_label(english_texts)

    try:
        urdu_result = get_urdu_region_ocr()(crop)
        urdu_texts = [
            str(value) for value in (getattr(urdu_result, "txts", None) or ())
        ]
        urdu_scores = list(getattr(urdu_result, "scores", None) or ())
        urdu_ocr_status = "ok"
    except Exception:
        logger.exception("Urdu jurisdiction OCR failed.")
        urdu_texts = []
        urdu_scores = []
        urdu_ocr_status = "unavailable"

    country_match = match_country_label(english_texts, urdu_texts)

    region_score = None
    if region_match:
        match_index = region_match["match_index"]
        score = (
            english_scores[match_index]
            if match_index < len(english_scores)
            else None
        )
        region_score = confidence_value(score)

    country_score = None
    country_source = "not_found_in_plate_text"
    country_text = None

    if country_match:
        country_text = country_match["matched_text"]
        match_index = country_match["match_index"]

        if country_match["language"] == "urdu":
            score = urdu_scores[match_index] if match_index < len(urdu_scores) else None
            country_source = "separate_urdu_plate_text_ocr"
        else:
            score = (
                english_scores[match_index]
                if match_index < len(english_scores)
                else None
            )
            country_source = "separate_english_plate_text_ocr"

        country_score = confidence_value(score)
    elif urdu_ocr_status == "unavailable":
        country_source = "urdu_ocr_unavailable"

    return {
        "region_hint": region_match["region_hint"] if region_match else None,
        "city_hint": region_match["city_hint"] if region_match else None,
        "region_score": region_score,
        "region_source": (
            "separate_plate_text_ocr"
            if region_match
            else "not_found_in_plate_text"
        ),
        "region_texts": english_texts[:12],
        "country_hint": country_match["country_hint"] if country_match else None,
        "country_score": country_score,
        "country_source": country_source,
        "country_text": country_text,
        "urdu_texts": urdu_texts[:12],
        "urdu_ocr_status": urdu_ocr_status,
    }


def annotate_region_labels(
    frame: np.ndarray,
    candidates: list[dict[str, Any]],
) -> None:
    for candidate in candidates:
        try:
            candidate.update(read_plate_jurisdiction(frame, candidate["box"]))
        except Exception:
            logger.exception("Plate jurisdiction OCR failed.")
            candidate.update(
                {
                    "region_hint": None,
                    "city_hint": None,
                    "region_score": None,
                    "region_source": "ocr_unavailable",
                    "region_texts": [],
                    "country_hint": None,
                    "country_score": None,
                    "country_source": "ocr_unavailable",
                    "country_text": None,
                    "urdu_texts": [],
                    "urdu_ocr_status": "unavailable",
                }
            )


def decode_image(image_bytes: bytes) -> tuple[np.ndarray, int, int]:
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)

            with Image.open(BytesIO(image_bytes)) as opened:
                image = ImageOps.exif_transpose(opened)

                if image.width < 80 or image.height < 40:
                    raise HTTPException(
                        status_code=422,
                        detail="The image is too small to inspect reliably.",
                    )

                if image.width * image.height > MAX_IMAGE_PIXELS:
                    raise HTTPException(
                        status_code=413,
                        detail="The image dimensions are too large. Please use a smaller image.",
                    )

                width, height = image.size
                rgb = np.asarray(image.convert("RGB"))
    except HTTPException:
        raise
    except (
        UnidentifiedImageError,
        OSError,
        Image.DecompressionBombError,
        Image.DecompressionBombWarning,
    ) as exc:
        raise HTTPException(
            status_code=400,
            detail="The uploaded file is not a readable image.",
        ) from exc

    frame = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    return frame, width, height


def confidence_value(value: Any) -> float | None:
    if value is None:
        return None

    if isinstance(value, (list, tuple, np.ndarray)):
        values = []

        for item in value:
            try:
                number = float(item)
            except (TypeError, ValueError):
                continue

            if np.isfinite(number):
                values.append(number)

        return round(fmean(values), 4) if values else None

    try:
        number = float(value)
    except (TypeError, ValueError):
        return None

    return round(number, 4) if np.isfinite(number) else None


def enhance_for_retry(frame: np.ndarray) -> np.ndarray:
    """Create a same-size contrast and sharpness variant for a second attempt."""
    lab = cv2.cvtColor(frame, cv2.COLOR_BGR2LAB)
    lightness, channel_a, channel_b = cv2.split(lab)

    clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
    improved_lightness = clahe.apply(lightness)

    enhanced = cv2.cvtColor(
        cv2.merge((improved_lightness, channel_a, channel_b)),
        cv2.COLOR_LAB2BGR,
    )

    blurred = cv2.GaussianBlur(enhanced, (0, 0), sigmaX=1.0)
    sharpened = cv2.addWeighted(enhanced, 1.2, blurred, -0.2, 0)
    return sharpened


def box_to_dict(box: Any, width: int, height: int) -> dict[str, int]:
    x1 = max(0, min(width, int(round(float(box.x1)))))
    y1 = max(0, min(height, int(round(float(box.y1)))))
    x2 = max(0, min(width, int(round(float(box.x2)))))
    y2 = max(0, min(height, int(round(float(box.y2)))))

    return {"x1": x1, "y1": y1, "x2": x2, "y2": y2}


def box_iou(first: dict[str, int], second: dict[str, int]) -> float:
    left = max(first["x1"], second["x1"])
    top = max(first["y1"], second["y1"])
    right = min(first["x2"], second["x2"])
    bottom = min(first["y2"], second["y2"])

    intersection = max(0, right - left) * max(0, bottom - top)
    first_area = max(0, first["x2"] - first["x1"]) * max(
        0, first["y2"] - first["y1"]
    )
    second_area = max(0, second["x2"] - second["x1"]) * max(
        0, second["y2"] - second["y1"]
    )
    union = first_area + second_area - intersection

    return intersection / union if union else 0.0


def candidate_rank(candidate: dict[str, Any]) -> tuple[bool, float, float]:
    character_score = candidate["character_score"]
    detection_score = candidate["detection_score"]

    return (
        bool(candidate["text"]),
        character_score if character_score is not None else -1.0,
        detection_score,
    )


def predictions_to_candidates(
    results: list[Any],
    width: int,
    height: int,
    pass_name: str,
) -> list[dict[str, Any]]:
    candidates: list[dict[str, Any]] = []

    for result in results:
        detection = result.detection
        ocr = result.ocr
        raw_text = str(ocr.text or "").strip() if ocr else ""

        candidates.append(
            {
                "text": normalize_plate_text(raw_text),
                "raw_text": raw_text,
                "detection_score": confidence_value(detection.confidence),
                "character_score": confidence_value(ocr.confidence) if ocr else None,
                "region_hint": None,
                "city_hint": None,
                "region_score": None,
                "region_source": "not_found_in_plate_text",
                "region_texts": [],
                "model_region_hint": ocr.region if ocr else None,
                "model_region_score": confidence_value(ocr.region_confidence) if ocr else None,
                "country_hint": None,
                "country_score": None,
                "country_source": "not_found_in_plate_text",
                "country_text": None,
                "urdu_texts": [],
                "urdu_ocr_status": "not_run",
                "box": box_to_dict(detection.bounding_box, width, height),
                "recognition_pass": pass_name,
                "alternative_texts": [],
                "human_verification_required": True,
            }
        )

    return candidates


def merge_candidates(
    candidates: list[dict[str, Any]],
    iou_threshold: float = 0.45,
) -> list[dict[str, Any]]:
    merged: list[dict[str, Any]] = []

    for candidate in candidates:
        match = None
        best_iou = iou_threshold

        for existing in merged:
            overlap = box_iou(candidate["box"], existing["box"])

            if overlap >= best_iou:
                best_iou = overlap
                match = existing

        if match is None:
            merged.append(candidate)
            continue

        readings = []
        for item in (match, candidate):
            text = item["text"]
            if text and text not in readings:
                readings.append(text)

        previous_rank = candidate_rank(match)
        incoming_rank = candidate_rank(candidate)

        if incoming_rank > previous_rank:
            replacement = dict(candidate)
            replacement["alternative_texts"] = [
                reading for reading in readings if reading != replacement["text"]
            ]
            merged[merged.index(match)] = replacement
        else:
            match["alternative_texts"] = [
                reading for reading in readings if reading != match["text"]
            ]

    return sorted(
        merged,
        key=lambda item: (item["box"]["y1"], item["box"]["x1"]),
    )


def should_retry(candidates: list[dict[str, Any]]) -> bool:
    if not candidates:
        return True

    retry_threshold = float(os.getenv("ANPR_RETRY_OCR_CONFIDENCE", "0.60"))

    if not 0 <= retry_threshold <= 1:
        raise ValueError("ANPR_RETRY_OCR_CONFIDENCE must be between 0 and 1.")

    return any(
        not item["text"]
        or item["character_score"] is None
        or item["character_score"] < retry_threshold
        for item in candidates
    )


def run_recognition(
    frame: np.ndarray,
) -> tuple[list[dict[str, Any]], list[str]]:
    height, width = frame.shape[:2]

    with _inference_lock:
        engine = get_engine()
        original_results = engine.predict(frame)
        candidates = predictions_to_candidates(
            original_results,
            width,
            height,
            "original",
        )
        passes = ["original"]

        if env_bool("ANPR_ENABLE_ENHANCED_RETRY", True) and should_retry(candidates):
            enhanced_frame = enhance_for_retry(frame)
            enhanced_results = engine.predict(enhanced_frame)
            candidates.extend(
                predictions_to_candidates(
                    enhanced_results,
                    width,
                    height,
                    "contrast_enhanced",
                )
            )
            passes.append("contrast_enhanced")

        merged = merge_candidates(candidates)
        annotate_region_labels(frame, merged)

    return merged, passes


@app.get("/")
async def root() -> dict[str, str]:
    return {
        "service": "Number Plate Recognition API",
        "status": "online",
        "health": "/health",
    }


@app.get("/health")
async def health() -> dict[str, Any]:
    detector_model, ocr_model = model_names()

    return {
        "ok": True,
        "model_loaded": _engine is not None,
        "detector_model": detector_model,
        "ocr_model": ocr_model,
        "region_ocr_model": "RapidOCR English PP-OCRv6 small",
        "urdu_ocr_model": "RapidOCR PP-OCRv5 Arabic mobile (Urdu-supported)",
        "enhanced_retry_enabled": env_bool("ANPR_ENABLE_ENHANCED_RETRY", True),
    }


@app.post("/recognize")
async def recognize(
    file: UploadFile = File(...),
    x_api_key: str | None = Header(default=None),
) -> dict[str, Any]:
    expected_key = os.getenv("ANPR_API_KEY", "")

    if not expected_key:
        raise HTTPException(
            status_code=503,
            detail="The recognition service is not configured.",
        )

    if not x_api_key or not secrets.compare_digest(x_api_key, expected_key):
        raise HTTPException(status_code=401, detail="Unauthorized.")

    allowed_types = {"image/jpeg", "image/png", "image/webp"}

    if file.content_type not in allowed_types:
        raise HTTPException(
            status_code=415,
            detail="Please upload a JPG, PNG, or WebP image.",
        )

    image_bytes = await file.read(MAX_UPLOAD_BYTES + 1)

    if not image_bytes:
        raise HTTPException(status_code=400, detail="The uploaded image is empty.")

    if len(image_bytes) > MAX_UPLOAD_BYTES:
        raise HTTPException(
            status_code=413,
            detail="The image must be 4 MB or smaller.",
        )

    frame, width, height = decode_image(image_bytes)

    try:
        plates, passes = await asyncio.to_thread(run_recognition, frame)
    except Exception as exc:
        raise HTTPException(
            status_code=503,
            detail="The recognition model could not process this image. Please try again.",
        ) from exc

    return {
        "engine": "self-hosted-fast-alpr",
        "image": {"width": width, "height": height},
        "plate_count": len(plates),
        "inference_passes": passes,
        "plates": plates,
        "decision": "human_review_required",
    }
