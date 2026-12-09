"""
tests.test_spatial — Regression tests for GET /api/v1/spatial/signs.

Covers Schemathesis ST101 reproduction (all-zero / zero-area bbox -> must be
422, never 500) and related bounding-box / filter edge cases via AsyncClient.
"""
from __future__ import annotations

from datetime import datetime, timezone
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from pydantic import ValidationError

from app.schemas.spatial import BoundingBoxParams


def _signs_url(**params: object) -> str:
    query = "&".join(f"{key}={value}" for key, value in params.items())
    return f"/api/v1/spatial/signs?{query}"


async def test_valid_bounding_box_returns_empty_feature_collection(async_client, mock_db):
    res = await async_client.get(
        _signs_url(min_lat=10.75, min_lon=106.65, max_lat=10.82, max_lon=106.75)
    )
    assert res.status_code == 200
    body = res.json()
    assert body["type"] == "FeatureCollection"
    assert body["features"] == []
    assert body["total"] == 0
    mock_db.execute.assert_awaited()


async def test_bbox_touching_latitude_zero_allowed(async_client, mock_db):
    """0° latitude is geographically valid when the box still has area."""
    res = await async_client.get(
        _signs_url(min_lat=-0.5, min_lon=106.65, max_lat=0.5, max_lon=106.75)
    )
    assert res.status_code == 200
    assert res.json()["total"] == 0


async def test_bbox_touching_longitude_zero_allowed(async_client, mock_db):
    """0° longitude is geographically valid when the box still has area."""
    res = await async_client.get(
        _signs_url(min_lat=10.75, min_lon=-0.5, max_lat=10.82, max_lon=0.5)
    )
    assert res.status_code == 200
    assert res.json()["total"] == 0


async def test_zero_area_bbox_all_zeros_returns_422_not_500(async_client, mock_db):
    """
    Schemathesis reproduction:
    GET .../signs?max_lat=0.0&max_lon=0.0&min_lat=0.0&min_lon=0.0&sign_type_id=1
    Must never become an unhandled HTTP 500.
    """
    res = await async_client.get(
        _signs_url(
            min_lat=0.0,
            min_lon=0.0,
            max_lat=0.0,
            max_lon=0.0,
            sign_type_id=1,
            **{"x-schemathesis-unknown-property": 42},
        )
    )
    assert res.status_code == 422
    mock_db.execute.assert_not_awaited()
    detail = res.json()["detail"]
    assert isinstance(detail, list)
    fields = {err["loc"][-1] for err in detail}
    assert "min_lat" in fields
    assert "min_lon" in fields


async def test_zero_area_latitude_only_returns_422(async_client, mock_db):
    res = await async_client.get(
        _signs_url(min_lat=10.8, min_lon=106.65, max_lat=10.8, max_lon=106.75)
    )
    assert res.status_code == 422
    mock_db.execute.assert_not_awaited()


async def test_min_lat_greater_than_max_lat_returns_422(async_client, mock_db):
    res = await async_client.get(
        _signs_url(min_lat=10.9, min_lon=106.65, max_lat=10.7, max_lon=106.75)
    )
    assert res.status_code == 422
    mock_db.execute.assert_not_awaited()


async def test_min_lon_greater_than_max_lon_returns_422(async_client, mock_db):
    res = await async_client.get(
        _signs_url(min_lat=10.75, min_lon=106.8, max_lat=10.82, max_lon=106.65)
    )
    assert res.status_code == 422
    mock_db.execute.assert_not_awaited()


async def test_out_of_range_latitude_returns_422(async_client):
    res = await async_client.get(
        _signs_url(min_lat=-91, min_lon=106.65, max_lat=10.82, max_lon=106.75)
    )
    assert res.status_code == 422


async def test_out_of_range_longitude_returns_422(async_client):
    res = await async_client.get(
        _signs_url(min_lat=10.75, min_lon=-181, max_lat=10.82, max_lon=106.75)
    )
    assert res.status_code == 422


async def test_missing_required_parameters_returns_422(async_client):
    res = await async_client.get("/api/v1/spatial/signs?min_lat=10.75&min_lon=106.65")
    assert res.status_code == 422


async def test_non_numeric_parameter_returns_422(async_client):
    res = await async_client.get(
        _signs_url(min_lat="abc", min_lon=106.65, max_lat=10.82, max_lon=106.75)
    )
    assert res.status_code == 422


async def test_unknown_query_parameter_is_ignored(async_client, mock_db):
    res = await async_client.get(
        _signs_url(
            min_lat=10.75,
            min_lon=106.65,
            max_lat=10.82,
            max_lon=106.75,
            **{"x-schemathesis-unknown-property": 42},
        )
    )
    assert res.status_code == 200
    mock_db.execute.assert_awaited()


async def test_existing_sign_type_id_filter_accepted(async_client, mock_db):
    res = await async_client.get(
        _signs_url(
            min_lat=10.75,
            min_lon=106.65,
            max_lat=10.82,
            max_lon=106.75,
            sign_type_id=1,
        )
    )
    assert res.status_code == 200


async def test_nonexistent_sign_type_id_returns_empty_not_error(async_client, mock_db):
    """Unknown sign_type_id is a filter, not a 404 — empty FeatureCollection."""
    res = await async_client.get(
        _signs_url(
            min_lat=10.75,
            min_lon=106.65,
            max_lat=10.82,
            max_lon=106.75,
            sign_type_id=2147483647,
        )
    )
    assert res.status_code == 200
    assert res.json()["features"] == []
    assert res.json()["total"] == 0


async def test_empty_query_result_serializes_features(async_client, mock_db):
    sign_id = uuid4()
    now = datetime.now(timezone.utc)
    result = MagicMock()
    result.mappings.return_value.all.return_value = [
        {
            "id": sign_id,
            "sign_type_id": 1,
            "category_id": 2,
            "sign_code": "P.101",
            "name_vi": "Cấm đi",
            "name_en": "No entry",
            "longitude": 106.7,
            "latitude": 10.78,
            "traffic_direction": 90.0,
            "sign_crop_url": "https://example.com/crop.jpg",
            "best_frame_url": None,
            "status": "ACTIVE",
            "freshness_score": None,
            "last_verified_at": now,
            "created_at": now,
        }
    ]
    mock_db.execute.return_value = result

    res = await async_client.get(
        _signs_url(min_lat=10.75, min_lon=106.65, max_lat=10.82, max_lon=106.75)
    )
    assert res.status_code == 200
    body = res.json()
    assert body["total"] == 1
    assert body["features"][0]["properties"]["freshnessScore"] == 0.0
    assert body["features"][0]["properties"]["id"] == str(sign_id)


def test_bounding_box_params_model_rejects_zero_area():
    with pytest.raises(ValidationError):
        BoundingBoxParams(min_lat=0.0, min_lon=0.0, max_lat=0.0, max_lon=0.0)


def test_bounding_box_params_model_accepts_box_crossing_zero():
    bbox = BoundingBoxParams(min_lat=-1.0, min_lon=-1.0, max_lat=1.0, max_lon=1.0)
    assert bbox.min_lat == -1.0
    assert bbox.max_lon == 1.0


async def test_database_error_handling_returns_500(async_client, mock_db):
    """Database query failure must return structured 500 error instead of unhandled crash."""
    mock_db.execute.side_effect = RuntimeError("PostGIS connection failed")
    res = await async_client.get(
        _signs_url(min_lat=10.75, min_lon=106.65, max_lat=10.82, max_lon=106.75)
    )
    assert res.status_code == 500
    assert "Database error occurred" in res.json()["detail"]


async def test_sign_detail_database_error_returns_500(async_client, mock_db):
    mock_db.execute.side_effect = RuntimeError("PostgreSQL socket closed")
    res = await async_client.get(f"/api/v1/spatial/signs/{uuid4()}")
    assert res.status_code == 500
    assert "Database error occurred" in res.json()["detail"]


async def test_sign_detail_not_found_returns_404(async_client, mock_db):
    result = MagicMock()
    result.mappings.return_value.first.return_value = None
    mock_db.execute.return_value = result
    res = await async_client.get(f"/api/v1/spatial/signs/{uuid4()}")
    assert res.status_code == 404
