from __future__ import annotations

from unittest.mock import MagicMock, patch

import pytest

from app.tasks.daily_tasks import task_daily_task_midnight_rollover


def test_daily_task_midnight_rollover_success() -> None:
    mock_response = MagicMock()
    mock_response.status_code = 200
    mock_response.json.return_value = {
        "success": True,
        "rolloverDate": "2026-09-24",
        "resetTasks": 2,
    }

    with patch("httpx.Client.post", return_value=mock_response) as mock_post:
        result = task_daily_task_midnight_rollover.apply().get()

    assert result["success"] is True
    assert result["resetTasks"] == 2
    mock_post.assert_called_once()
    args, kwargs = mock_post.call_args
    assert args[0].endswith("/api/v1/daily-tasks/internal/rollover")
    assert "X-Internal-Token" in kwargs["headers"]


def test_daily_task_midnight_rollover_retry_on_failure() -> None:
    with patch(
        "httpx.Client.post",
        side_effect=Exception("NestJS internal connection timeout"),
    ):
        with pytest.raises(Exception, match="NestJS internal connection timeout"):
            task_daily_task_midnight_rollover.apply().get()
