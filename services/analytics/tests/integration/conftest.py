"""A real ClickHouse with the real DDL (db/nosql/clickhouse) and the two logins a deployment creates. Tests share
the database and use a tenant of their own; the ones that empty it build their data themselves."""

from __future__ import annotations

import os
from collections.abc import Iterator
from datetime import timedelta
from pathlib import Path

import pytest
from stack import PASSWORD, Stack, login

from commerceos_analytics.facts import FactsStore
from commerceos_analytics.projector import Projector
from commerceos_analytics.reports import Reader
from commerceos_analytics.store import Store, connect

DDL = Path(os.environ.get("ANALYTICS_TEST_DDL", Path(__file__).parents[4] / "db/nosql/clickhouse"))


@pytest.fixture(scope="session")
def stack(tmp_path_factory: pytest.TempPathFactory) -> Iterator[Stack]:
    admin = connect(login("integration"))
    for path in sorted(DDL.glob("*.sql")):
        for statement in path.read_text().split(";\n"):
            if any(line.strip() and not line.strip().startswith("--") for line in statement.splitlines()):
                admin.command(statement)
    for user, role in (("api", "analytics_api"), ("projector", "analytics_projector")):
        admin.command(f"CREATE USER {user} IDENTIFIED BY '{PASSWORD}' DEFAULT ROLE {role}")
        admin.command(f"GRANT {role} TO {user}")
    store = Store(connect(login("projector")))
    objects = tmp_path_factory.mktemp("objects")
    reader = Reader(connect(login("api")), timedelta(minutes=10))
    yield Stack(admin, store, Projector(store, FactsStore(objects)), reader, objects)
    admin.close()
