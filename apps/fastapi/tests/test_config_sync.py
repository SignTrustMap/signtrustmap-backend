"""
tests.test_config_sync — Unit tests for Redis Pub/Sub hot-reload config listener.
"""
from __future__ import annotations

import json
from unittest.mock import AsyncMock, MagicMock

from app.config import settings
from app.tasks import config_sync


async def test_listen_parameter_updates_hot_reloads_known_keys(monkeypatch):
    orig_radius = settings.NAVIGATION_SEARCH_RADIUS_M
    orig_heading = settings.NAVIGATION_HEADING_THRESHOLD_DEG
    orig_retention = settings.RAW_MEDIA_RETENTION_DAYS
    orig_duration = settings.MAX_VIDEO_DURATION_SECONDS

    messages = [
        {"type": "subscribe", "data": 1},
        {"type": "message", "data": json.dumps({"key": "navigation.search_radius_m", "value": "85"})},
        {"type": "message", "data": json.dumps({"key": "navigation.heading_threshold_deg", "value": "22.5"})},
        {"type": "message", "data": json.dumps({"key": "survey.raw_media_retention_days", "value": "14"})},
        {"type": "message", "data": json.dumps({"key": "survey.max_video_duration_seconds", "value": "45"})},
        {"type": "message", "data": "{malformed-json"},
    ]

    async def fake_listen():
        for msg in messages:
            yield msg

    fake_pubsub = MagicMock()
    fake_pubsub.subscribe = AsyncMock()
    fake_pubsub.listen = fake_listen

    fake_redis = MagicMock()
    fake_redis.pubsub.return_value = fake_pubsub
    monkeypatch.setattr(config_sync.aioredis, "from_url", lambda *args, **kwargs: fake_redis)

    try:
        await config_sync.listen_parameter_updates()
        fake_pubsub.subscribe.assert_awaited_once_with("system:parameter:updated")
        assert settings.NAVIGATION_SEARCH_RADIUS_M == 85
        assert settings.NAVIGATION_HEADING_THRESHOLD_DEG == 22.5
        assert settings.RAW_MEDIA_RETENTION_DAYS == 14
        assert settings.MAX_VIDEO_DURATION_SECONDS == 45
    finally:
        settings.NAVIGATION_SEARCH_RADIUS_M = orig_radius
        settings.NAVIGATION_HEADING_THRESHOLD_DEG = orig_heading
        settings.RAW_MEDIA_RETENTION_DAYS = orig_retention
        settings.MAX_VIDEO_DURATION_SECONDS = orig_duration
