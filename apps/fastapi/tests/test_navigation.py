"""
tests.test_navigation -- Unit tests for Navigation sessions REST endpoints and Schemathesis regression tests.
"""
from __future__ import annotations

from uuid import uuid4


async def test_list_my_sessions_valid(async_client, mock_db):
    driver_id = str(uuid4())
    res = await async_client.get(
        f"/api/v1/spatial/navigation/sessions/me?driver_id={driver_id}&page=1&pageSize=20"
    )
    assert res.status_code == 200
    data = res.json()
    assert data["items"] == []
    assert data["total"] == 0
    assert data["page"] == 1
    assert data["pageSize"] == 20
    assert data["totalPages"] == 0


async def test_list_my_sessions_schemathesis_overflow_repro(async_client):
    """
    Regression test for Schemathesis test case k7iDzv:
    GET /api/v1/spatial/navigation/sessions/me?driver_id=d8f1801a-69a7-23f3-93b4-d21b8e348951&pageSize=-2279&page=41443638922020143497216
    Must return 422 Unprocessable Entity, NEVER 500 Internal Server Error.
    """
    res = await async_client.get(
        "/api/v1/spatial/navigation/sessions/me"
        "?driver_id=d8f1801a-69a7-23f3-93b4-d21b8e348951"
        "&pageSize=-2279"
        "&page=41443638922020143497216"
    )
    assert res.status_code == 422
    errors = res.json()["detail"]
    fields = [err["loc"][-1] for err in errors]
    assert "page" in fields
    assert "pageSize" in fields


async def test_list_my_sessions_negative_page(async_client):
    driver_id = str(uuid4())
    res = await async_client.get(
        f"/api/v1/spatial/navigation/sessions/me?driver_id={driver_id}&page=-5&pageSize=20"
    )
    assert res.status_code == 422


async def test_list_my_sessions_page_size_exceeded(async_client):
    driver_id = str(uuid4())
    res = await async_client.get(
        f"/api/v1/spatial/navigation/sessions/me?driver_id={driver_id}&page=1&pageSize=500"
    )
    assert res.status_code == 422


async def test_list_my_sessions_invalid_driver_uuid(async_client):
    res = await async_client.get(
        "/api/v1/spatial/navigation/sessions/me?driver_id=not-a-uuid&page=1&pageSize=20"
    )
    assert res.status_code == 422


async def test_list_my_sessions_offset_beyond_total(async_client, mock_db):
    """Ensure large page within int32 range does not trigger query when offset >= total."""
    driver_id = str(uuid4())
    res = await async_client.get(
        f"/api/v1/spatial/navigation/sessions/me?driver_id={driver_id}&page=2147483647&pageSize=100"
    )
    assert res.status_code == 200
    data = res.json()
    assert data["items"] == []
    assert data["total"] == 0
    assert data["page"] == 2147483647
    assert data["pageSize"] == 100
    assert data["totalPages"] == 0
