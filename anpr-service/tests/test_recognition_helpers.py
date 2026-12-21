import numpy as np
import main

from main import (
    box_iou,
    confidence_value,
    enhance_for_retry,
    match_region_label,
    merge_candidates,
    match_country_label,
    normalize_plate_text,
    normalize_urdu_label,
)


def make_candidate(text, x1, y1, x2, y2, character_score, pass_name):
    return {
        "text": text,
        "raw_text": text,
        "detection_score": 0.9,
        "character_score": character_score,
        "region_hint": None,
        "region_score": None,
        "box": {"x1": x1, "y1": y1, "x2": x2, "y2": y2},
        "recognition_pass": pass_name,
        "alternative_texts": [],
        "human_verification_required": True,
    }


def test_normalize_plate_text_removes_separators_and_keeps_unicode():
    assert normalize_plate_text(" ab-123 cd ") == "AB123CD"
    assert normalize_plate_text("ا ب - ۱۲۳") == "اب۱۲۳"
    assert normalize_plate_text(None) == ""


def test_confidence_value_handles_lists_and_invalid_values():
    assert confidence_value([0.8, 0.6, None]) == 0.7
    assert confidence_value(float("nan")) is None
    assert confidence_value([None, "bad"]) is None


def test_box_iou_calculates_overlap():
    first = {"x1": 0, "y1": 0, "x2": 100, "y2": 100}
    second = {"x1": 50, "y1": 50, "x2": 150, "y2": 150}
    assert round(box_iou(first, second), 4) == 0.1429


def test_merge_candidates_keeps_best_reading_and_records_alternative():
    original = make_candidate("ABC123", 10, 10, 110, 50, 0.55, "original")
    enhanced = make_candidate("ABC128", 11, 10, 111, 50, 0.88, "contrast_enhanced")

    merged = merge_candidates([original, enhanced])

    assert len(merged) == 1
    assert merged[0]["text"] == "ABC128"
    assert merged[0]["alternative_texts"] == ["ABC123"]
    assert merged[0]["recognition_pass"] == "contrast_enhanced"


def test_merge_candidates_keeps_separate_plates():
    first = make_candidate("ABC123", 10, 10, 110, 50, 0.8, "original")
    second = make_candidate("XYZ789", 300, 200, 400, 240, 0.8, "original")

    assert len(merge_candidates([first, second])) == 2


def test_enhancement_preserves_image_shape_and_type():
    frame = np.full((120, 240, 3), 110, dtype=np.uint8)
    enhanced = enhance_for_retry(frame)

    assert enhanced.shape == frame.shape
    assert enhanced.dtype == np.uint8



def test_region_label_is_read_from_explicit_plate_text():
    match = match_region_label(["SHK001", "SINDH"])

    assert match is not None
    assert match["region_hint"] == "Sindh"
    assert match["city_hint"] is None
    assert match["matched_text"] == "SINDH"


def test_peshawar_text_maps_to_khyber_pakhtunkhwa():
    match = match_region_label(["FB1234", "PESHAWAR"])

    assert match is not None
    assert match["region_hint"] == "Khyber Pakhtunkhwa"
    assert match["city_hint"] == "Peshawar"


def test_plate_serial_alone_does_not_guess_a_region():
    assert match_region_label(["FB1234", "SHK001"]) is None


def test_conflicting_region_labels_are_not_guessed():
    assert match_region_label(["SINDH", "PUNJAB"]) is None



def test_ict_marker_maps_to_islamabad_capital_territory():
    match = match_region_label(["ICT", "300-300"])

    assert match is not None
    assert match["region_hint"] == "Islamabad Capital Territory"
    assert match["city_hint"] == "Islamabad"


def test_ict_inside_an_unrelated_word_does_not_create_a_region():
    assert match_region_label(["FICT RG 776"]) is None


def test_country_is_detected_from_pakistan_or_standalone_pk():
    pakistan = match_country_label(["Pakistan", "AB1234"], [])
    country_code = match_country_label(["PK", "AB1234"], [])

    assert pakistan is not None
    assert pakistan["country_hint"] == "Pakistan"
    assert pakistan["language"] == "english"
    assert country_code is not None
    assert country_code["country_hint"] == "Pakistan"


def test_pk_inside_an_unrelated_token_is_not_a_country_label():
    assert match_country_label(["PACK123", "AB1234"], []) is None


def test_urdu_pakistan_label_is_recognized_as_a_country():
    match = match_country_label([], ["پاکستان"])

    assert match is not None
    assert match["country_hint"] == "Pakistan"
    assert match["language"] == "urdu"
    assert normalize_urdu_label(" پَاکِستان ") == "پاکستان"


def test_country_label_does_not_infer_a_province():
    country = match_country_label([], ["پاکستان"])

    assert country is not None
    assert match_region_label(["پاکستان"]) is None

def test_urdu_ocr_uses_required_rapidocr_enum_configuration(monkeypatch):
    expected_engine = object()
    captured = {}

    def fake_rapidocr(*, params):
        captured.update(params)
        return expected_engine

    monkeypatch.setattr(main, "RapidOCR", fake_rapidocr)
    monkeypatch.setattr(main, "_urdu_region_ocr", None)

    engine = main.get_urdu_region_ocr()

    assert engine is expected_engine
    assert captured == {
        "Det.lang_type": main.LangDet.EN,
        "Rec.lang_type": main.LangRec.ARABIC,
        "Rec.model_type": main.ModelType.MOBILE,
        "Rec.ocr_version": main.OCRVersion.PPOCRV5,
    }

def test_urdu_pakistan_ocr_variant_with_arabic_article_is_recognized():
    match = match_country_label([], ["الباكستان"])

    assert match is not None
    assert match["country_hint"] == "Pakistan"
    assert match["matched_text"] == "الباكستان"
    assert match["language"] == "urdu"


def test_urdu_country_alias_requires_a_complete_label():
    assert match_country_label([], ["FالباكستانX"]) is None

