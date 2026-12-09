from __future__ import annotations

from unittest.mock import MagicMock, patch

import pytest

from app.tasks.leaderboard import task_refresh_community_leaderboard


def test_refresh_community_leaderboard_success() -> None:
    mock_conn = MagicMock()
    with patch("app.tasks.leaderboard.sync_engine.connect") as mock_connect:
        mock_connect.return_value.execution_options.return_value.__enter__.return_value = mock_conn
        result = task_refresh_community_leaderboard.apply().get()

    assert "refreshed_at" in result
    assert "elapsed_ms" in result
    mock_conn.execute.assert_called_once()
    sql_arg = str(mock_conn.execute.call_args[0][0])
    assert "REFRESH MATERIALIZED VIEW CONCURRENTLY mv_community_leaderboard" in sql_arg


def test_refresh_community_leaderboard_retry_on_failure() -> None:
    with patch(
        "app.tasks.leaderboard.sync_engine.connect",
        side_effect=Exception("Database lock contention"),
    ):
        with pytest.raises(Exception, match="Database lock contention"):
            task_refresh_community_leaderboard.apply().get()
