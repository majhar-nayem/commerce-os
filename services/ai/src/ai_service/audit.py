"""Audit entries (WF-15, INV-A-1..3), the twin of libs/go/outbox/audit.go and event.go.

An entry is asked for by an outbox row in the transaction of the change it records; platform's audit writer chains it.
The writer skips a request that it can never record, so what it would refuse is an error here, and the change fails with it.
"""

from __future__ import annotations

import ipaddress
import json
import re
import secrets
import time
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from commerceos.events.v1.envelope_pb2 import Envelope
from commerceos.platform.v1.events_pb2 import AuditRecorded

from .evidence import UUID_RE

SOURCE = "ai"
TOPIC = "platform.audit.v1"
TYPE = "commerceos.platform.audit.recorded.v1"
MAX_DETAILS = 16 << 10


@dataclass(frozen=True, slots=True)
class Row:
    """One outbox_events row to insert."""

    topic: str
    partition_key: str
    event_type: str
    payload: bytes


def client_ip(value: str) -> str:
    """The address, or nothing for what the audit log could not store (inet has no zones)."""
    try:
        return "" if "%" in value else str(ipaddress.ip_address(value))
    except ValueError:
        return ""


def _uuid7() -> str:
    n = (time.time_ns() // 1_000_000) << 80 | secrets.randbits(80)
    return str(uuid.UUID(int=n & ~(0xF << 76) & ~(0x3 << 62) | 0x7 << 76 | 0x2 << 62))


def row(
    *, tenant_id: str, merchant_id: str, user_id: str, ip: str, correlation_id: str, action: str, subject: str, subject_id: str,
    details: Mapping[str, Any],
) -> Row:  # fmt: skip
    """`details` are identifiers, codes and amounts. Never what a person or the model wrote: an entry can never be erased."""
    action = f"{SOURCE}.{action}"
    text = json.dumps(details, separators=(",", ":"), sort_keys=True, allow_nan=False)
    if not UUID_RE.fullmatch(tenant_id) or (merchant_id and not UUID_RE.fullmatch(merchant_id)) or len(correlation_id) > 200:
        raise ValueError(f"the audit writer would refuse {action}: its tenant, merchant or request is malformed")
    if (
        not re.fullmatch(r"[a-z_]+(\.[a-z_]+)+", action) or len(action) > 120 or not re.fullmatch(r"[a-z_]{1,40}", subject)
        or not 0 < len(user_id) <= 200 or not 0 < len(subject_id) <= 200 or len(text) > MAX_DETAILS
    ):  # fmt: skip
        raise ValueError(f"the audit writer would refuse {action} on {subject}")
    entry = AuditRecorded(
        actor_type="user", actor_id=user_id, action=action, subject_type=subject, subject_id=subject_id,
        request_id=correlation_id, client_ip=client_ip(ip), details_json=text,
    )  # fmt: skip
    env = Envelope(
        id=_uuid7(), type=TYPE, source=SOURCE, tenant_id=tenant_id, merchant_id=merchant_id,
        partition_key=tenant_id,  # a tenant's chain is one sequence
        correlation_id=correlation_id, schema_version=1, data=entry.SerializeToString(),
    )  # fmt: skip
    env.occurred_at.FromDatetime(datetime.now(UTC))
    return Row(TOPIC, tenant_id, TYPE, env.SerializeToString())
