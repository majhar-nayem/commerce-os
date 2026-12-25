"""What the integration tests share: the logins, and the parts of the service wired to a real ClickHouse."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from clickhouse_connect.driver.client import Client
from synthetic import Shop

from commerceos_analytics.config import ClickHouse
from commerceos_analytics.projector import Projector
from commerceos_analytics.reports import Reader
from commerceos_analytics.store import Store

PASSWORD = "integration"


def login(user: str) -> ClickHouse:
    return ClickHouse(os.environ["ANALYTICS_TEST_CLICKHOUSE_HOST"], 8123, False, user, PASSWORD, "default")


@dataclass
class Stack:
    admin: Client
    store: Store
    projector: Projector
    reader: Reader
    objects: Path

    def put(self, *shops: Shop) -> None:
        """Stores the shops' facts files as recon does."""
        for shop in shops:
            shop.put_facts(self.objects)
