"""
Shared pytest fixtures for FastAPI spatial and worker unit tests.

Follows docs/coding-conventions/06-automated-testing-and-ci-cd.md by
exercising FastAPI routes through httpx.AsyncClient + ASGITransport.
"""
from __future__ import annotations

from collections.abc import AsyncIterator
from unittest.mock import AsyncMock, MagicMock

import pytest
from httpx import ASGITransport, AsyncClient

from app.database import get_db
from app.main import app


@pytest.fixture
def mock_db() -> AsyncMock:
    db = AsyncMock()
    result = MagicMock()
    result.mappings.return_value.all.return_value = []
    result.mappings.return_value.first.return_value = {"cnt": 0}
    db.execute.return_value = result
    return db


@pytest.fixture
async def async_client(mock_db: AsyncMock) -> AsyncIterator[AsyncClient]:
    app.dependency_overrides[get_db] = lambda: mock_db
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        yield client
    app.dependency_overrides.pop(get_db, None)
