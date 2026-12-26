"""An entry is what platform's audit writer accepts: the same rules as libs/go/outbox/audit_test.go."""

from __future__ import annotations

import uuid
from typing import Any

import pytest
from commerceos.events.v1.envelope_pb2 import Envelope
from commerceos.platform.v1.events_pb2 import AuditRecorded

from ai_service import audit

TENANT, MERCHANT = "0190a1b2-0000-7000-8000-000000000001", "0190a1b2-0000-7000-8000-000000000002"
OK: dict[str, Any] = {
    "tenant_id": TENANT, "merchant_id": MERCHANT, "user_id": "u1", "ip": "203.0.113.9", "correlation_id": "c1",
    "action": "investigation.requested", "subject": "investigation", "subject_id": "i1", "details": {},
}  # fmt: skip


def test_an_entry_is_what_the_writer_accepts() -> None:
    row = audit.row(**OK)
    assert (row.topic, row.partition_key, row.event_type) == ("platform.audit.v1", TENANT, "commerceos.platform.audit.recorded.v1")
    env, rec = Envelope.FromString(row.payload), AuditRecorded()
    rec.ParseFromString(env.data)
    assert uuid.UUID(env.id).version == 7
    assert uuid.UUID(env.id).variant == uuid.RFC_4122
    assert (env.type, env.source, env.tenant_id, env.merchant_id, env.partition_key) == (row.event_type, "ai", TENANT, MERCHANT, TENANT)
    assert (env.correlation_id, env.causation_id, env.schema_version) == ("c1", "", 1)
    assert env.occurred_at.seconds > 1_700_000_000
    assert (rec.actor_type, rec.actor_id, rec.action) == ("user", "u1", "ai.investigation.requested")
    assert (rec.subject_type, rec.subject_id, rec.request_id) == ("investigation", "i1", "c1")
    assert (rec.client_ip, rec.details_json) == ("203.0.113.9", "{}")


@pytest.mark.parametrize(
    "bad",
    [
        {"action": "Investigation Requested"}, {"action": "a." + "x" * 120}, {"subject": "an investigation"}, {"user_id": ""},
        {"user_id": "x" * 201}, {"subject_id": ""}, {"subject_id": "x" * 201}, {"details": {"x": "a" * (16 << 10)}},
        {"details": {"x": float("nan")}}, {"tenant_id": TENANT.upper()}, {"merchant_id": "m1"}, {"correlation_id": "x" * 201},
    ],
)  # fmt: skip
def test_what_the_writer_would_skip_is_an_error(bad: dict[str, Any]) -> None:
    with pytest.raises(ValueError):  # noqa: PT011
        audit.row(**OK | bad)


def test_only_an_address_the_log_can_store() -> None:
    assert [audit.client_ip(x) for x in ("2001:db8::1", "fe80::1%en0", "unknown", "")] == ["2001:db8::1", "", "", ""]
