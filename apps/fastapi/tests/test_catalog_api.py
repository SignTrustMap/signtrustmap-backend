"""
tests.test_catalog_api — Unit tests for /api/v1/catalog/sync and /api/v1/catalog/labels.
"""
from __future__ import annotations

import json
from unittest.mock import MagicMock

from app.api.v1 import catalog as catalog_api
from app.config import settings


async def test_catalog_sync_requires_valid_internal_token(async_client, monkeypatch):
    monkeypatch.setattr(settings, "INTERNAL_API_TOKEN", "secret-token")

    res_missing = await async_client.post("/api/v1/catalog/sync")
    assert res_missing.status_code == 401

    res_wrong = await async_client.post(
        "/api/v1/catalog/sync",
        headers={"X-Internal-Token": "wrong-token"},
    )
    assert res_wrong.status_code == 401


async def test_catalog_sync_dispatches_celery_task(async_client, monkeypatch):
    monkeypatch.setattr(settings, "INTERNAL_API_TOKEN", "secret-token")
    fake_result = MagicMock(id="celery-task-123")
    send_task = MagicMock(return_value=fake_result)
    monkeypatch.setattr(catalog_api.celery_app, "send_task", send_task)

    res = await async_client.post(
        "/api/v1/catalog/sync",
        headers={"X-Internal-Token": "secret-token"},
    )
    assert res.status_code == 200
    assert res.json() == {"synced": True, "task_id": "celery-task-123"}
    send_task.assert_called_once_with(
        "app.tasks.catalog_sync.task_sync_catalog_labels",
        kwargs={"trigger": "catalog_mutation"},
    )


async def test_catalog_labels_reads_redis_cache_then_falls_back_to_db(
    async_client, monkeypatch
):
    monkeypatch.setattr(settings, "INTERNAL_API_TOKEN", "")
    cached_payload = {"version": 7, "label_count": 1, "labels": [{"sign_code": "P.102"}]}

    fake_redis = MagicMock()
    fake_redis.get.return_value = json.dumps(cached_payload).encode("utf-8")
    monkeypatch.setattr("redis.Redis.from_url", lambda _url: fake_redis)

    res_cached = await async_client.get("/api/v1/catalog/labels")
    assert res_cached.status_code == 200
    assert res_cached.json() == cached_payload
    fake_redis.close.assert_called_once()

    # Fallback to DB when cache is empty
    fake_redis_miss = MagicMock()
    fake_redis_miss.get.return_value = None
    monkeypatch.setattr("redis.Redis.from_url", lambda _url: fake_redis_miss)
    db_payload = {"version": 8, "label_count": 0, "labels": []}
    monkeypatch.setattr(catalog_api, "load_catalog_labels", lambda: db_payload)

    res_db = await async_client.get("/api/v1/catalog/labels")
    assert res_db.status_code == 200
    assert res_db.json() == db_payload

