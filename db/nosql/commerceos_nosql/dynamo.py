"""DynamoDB adapters for the edge and cart ports (Part 08 §8.18, §8.24.6).

Every write that depends on what was read is a conditional write on the value that was read
(optimistic concurrency). A failed condition means someone else got there first: the adapter re-reads
and decides again, so concurrent callers never overwrite each other.
"""

from __future__ import annotations

import json
import random
import time
import uuid
from pathlib import Path
from typing import Any

from boto3.dynamodb.types import TypeDeserializer, TypeSerializer
from botocore.exceptions import ClientError

from .ports import (
    ANON_TTL_MS, CUSTOMER_TTL_MS, IDEMPOTENCY_TTL_MS, MAX_LINES, MAX_QTY, WEBHOOK_TTL_MS,
    Cart, CartClosed, CartError, CartFull, CartNotFound, Clock, LockLost, QuantityOutOfRange, Reservation,
    VersionMismatch, system_clock,
)

TABLES_DIR = Path(__file__).resolve().parent.parent / "dynamodb"
_ser, _de = TypeSerializer(), TypeDeserializer()


def _item(d: dict[str, Any]) -> dict[str, Any]:
    return {k: _ser.serialize(v) for k, v in d.items() if v is not None}


def _plain(item: dict[str, Any] | None) -> dict[str, Any] | None:
    return None if item is None else {k: _de.deserialize(v) for k, v in item.items()}


def _vals(d: dict[str, Any]) -> dict[str, Any]:
    return {k: _ser.serialize(v) for k, v in d.items()}


def _code(e: ClientError) -> str:
    return e.response.get("Error", {}).get("Code", "")


def create_tables(client, *, local: bool = False) -> list[str]:
    """Create the tables from their JSON definitions. DynamoDB Local does not support KMS encryption
    settings, so ``local`` drops them; everything else is created as defined."""
    names = []
    for path in sorted(TABLES_DIR.glob("*.json")):
        spec = json.loads(path.read_text())
        table = dict(spec["table"])
        if local:
            table.pop("SSESpecification", None)
        client.create_table(**table)
        client.get_waiter("table_exists").wait(TableName=table["TableName"])
        client.update_time_to_live(
            TableName=table["TableName"],
            TimeToLiveSpecification={"Enabled": True, "AttributeName": spec["ttl_attribute"]})
        names.append(table["TableName"])
    return names


def _backoff(attempt: int) -> None:
    time.sleep(min(0.002 * 2 ** attempt, 0.05) * random.random())


# ---------------------------------------------------------------------------
# Edge idempotency and webhook de-duplication (§8.18)
# ---------------------------------------------------------------------------
class DynamoEdge:
    def __init__(self, client, table: str = "commerceos-edge", clock: Clock = system_clock):
        self.c, self.table, self.clock = client, table, clock

    # The condition under which a reservation may write the key. Overridable only so the race tests can
    # run a negative control without it.
    RESERVE_CONDITION = ("attribute_not_exists(PK) OR expires_at < :now_s "
                         "OR (#s = :ip AND lock_expires_at < :now AND request_hash = :h)")
    # The classic bug: taking over an in-progress key without checking that its lock has expired.
    UNSAFE_RESERVE_CONDITION = ("attribute_not_exists(PK) OR expires_at < :now_s "
                                "OR (#s = :ip AND request_hash = :h) OR lock_expires_at < :now")

    def reserve(self, tenant, scope, key, request_hash, lock_ms):
        pk = f"T#{tenant}#IDEM#{scope}#{key}"
        for attempt in range(20):
            now, token = self.clock(), uuid.uuid4().hex
            try:
                self.c.put_item(
                    TableName=self.table,
                    Item=_item({"PK": pk, "SK": "IDEM", "status": "IN_PROGRESS", "request_hash": request_hash,
                                "token": token, "lock_expires_at": now + lock_ms,
                                "expires_at": (now + IDEMPOTENCY_TTL_MS) // 1000}),
                    ConditionExpression=self.RESERVE_CONDITION,
                    ExpressionAttributeNames={"#s": "status"},
                    ExpressionAttributeValues=_vals({":now_s": now // 1000, ":ip": "IN_PROGRESS", ":now": now,
                                                     ":h": request_hash}),
                    ReturnValuesOnConditionCheckFailure="ALL_OLD")
                return Reservation("reserved", token=token)
            except ClientError as e:
                if _code(e) != "ConditionalCheckFailedException":
                    raise
                old = _plain(e.response.get("Item"))
            if old is None:            # deleted between our write and the error: decide again
                continue
            if old["request_hash"] != request_hash:
                return Reservation("conflict")
            if old["status"] == "COMPLETED":
                return Reservation("replay", response_status=int(old["response_status"]),
                                   response_body=bytes(old["response_body"]))
            return Reservation("in_progress")
        raise RuntimeError("idempotency reservation did not settle")

    def complete(self, tenant, scope, key, token, status, body):
        try:
            self.c.update_item(
                TableName=self.table, Key=_item({"PK": f"T#{tenant}#IDEM#{scope}#{key}", "SK": "IDEM"}),
                UpdateExpression="SET #s = :done, response_status = :st, response_body = :b REMOVE lock_expires_at",
                ConditionExpression="#s = :ip AND #t = :tok",
                ExpressionAttributeNames={"#s": "status", "#t": "token"},
                ExpressionAttributeValues=_vals({":done": "COMPLETED", ":st": status, ":b": body,
                                                 ":ip": "IN_PROGRESS", ":tok": token}))
        except ClientError as e:
            if _code(e) == "ConditionalCheckFailedException":
                raise LockLost(key) from e
            raise

    def first_seen_webhook(self, tenant, provider, event_id):
        now = self.clock()
        try:
            self.c.put_item(
                TableName=self.table,
                Item=_item({"PK": f"T#{tenant}#WH#{provider}#{event_id}", "SK": "WH", "received_at": now,
                            "expires_at": (now + WEBHOOK_TTL_MS) // 1000}),
                ConditionExpression="attribute_not_exists(PK) OR expires_at < :now_s",
                ExpressionAttributeValues=_vals({":now_s": now // 1000}))
            return True
        except ClientError as e:
            if _code(e) == "ConditionalCheckFailedException":
                return False
            raise


# ---------------------------------------------------------------------------
# Carts (§8.24.6)
# ---------------------------------------------------------------------------
class DynamoCarts:
    def __init__(self, client, table: str = "commerceos-carts", clock: Clock = system_clock):
        self.c, self.table, self.clock = client, table, clock

    # Whether writes are guarded by the version that was read. Only the race tests' negative control
    # turns it off.
    GUARDED = True

    @staticmethod
    def _pk(tenant, cart_id):
        return f"T#{tenant}#CART#{cart_id}"

    def _ttl(self, now, customer_id):
        return (now + (CUSTOMER_TTL_MS if customer_id else ANON_TTL_MS)) // 1000

    def create(self, tenant, cart_id, customer_id=None):
        now = self.clock()
        meta = {"PK": self._pk(tenant, cart_id), "SK": "META", "version": 0, "line_count": 0,
                "customer_id": customer_id, "updated_at": now, "expires_at": self._ttl(now, customer_id)}
        if customer_id:
            meta |= {"GSI1PK": f"T#{tenant}#CUST#{customer_id}", "GSI1SK": f"CART#{now:015d}#{cart_id}"}
        try:
            self.c.put_item(TableName=self.table, Item=_item(meta), ConditionExpression="attribute_not_exists(PK)")
        except ClientError as e:
            if _code(e) == "ConditionalCheckFailedException":
                raise CartError(f"cart {cart_id} already exists") from e
            raise
        return Cart(cart_id, 0, customer_id)

    def _load(self, tenant, cart_id) -> tuple[dict | None, dict[str, int]]:
        items, kwargs = [], {}
        while True:
            r = self.c.query(TableName=self.table, ConsistentRead=True, KeyConditionExpression="PK = :pk",
                             ExpressionAttributeValues=_vals({":pk": self._pk(tenant, cart_id)}), **kwargs)
            items += [_plain(i) for i in r["Items"]]
            if "LastEvaluatedKey" not in r:
                break
            kwargs = {"ExclusiveStartKey": r["LastEvaluatedKey"]}
        meta = next((i for i in items if i["SK"] == "META"), None)
        lines = {i["SK"][5:]: int(i["qty"]) for i in items if i["SK"].startswith("LINE#")}
        return meta, lines

    def read(self, tenant, cart_id):
        meta, lines = self._load(tenant, cart_id)
        if meta is None:
            return None
        if meta.get("merged_into"):          # its lines are left to expire; the cart reads as empty
            lines = {}
        return Cart(cart_id, int(meta["version"]), meta.get("customer_id"), lines, meta.get("merged_into"))

    def _meta_update(self, tenant, cart_id, meta, now, *, line_count, extra_set="", extra_vals=None):
        """The META half of every cart write: bump the version, conditional on the version that was read."""
        sets = "version = :nv, line_count = :lc, updated_at = :now, expires_at = :exp"
        vals = {":nv": int(meta["version"]) + 1, ":lc": line_count, ":now": now,
                ":exp": self._ttl(now, meta.get("customer_id")), ":v": int(meta["version"])}
        if meta.get("customer_id"):
            sets += ", GSI1SK = :g"
            vals[":g"] = f"CART#{now:015d}#{cart_id}"
        if extra_set:
            sets += ", " + extra_set
            vals |= extra_vals or {}
        cond = "version = :v AND attribute_not_exists(merged_into)" if self.GUARDED else "attribute_exists(PK)"
        if not self.GUARDED:
            vals.pop(":v")
        return {"Update": {"TableName": self.table, "Key": _item({"PK": self._pk(tenant, cart_id), "SK": "META"}),
                           "UpdateExpression": "SET " + sets, "ConditionExpression": cond,
                           "ExpressionAttributeValues": _vals(vals)}}

    def _line_write(self, tenant, cart_id, variant_id, seen: int | None, new: int):
        key = {"PK": self._pk(tenant, cart_id), "SK": f"LINE#{variant_id}"}
        guard = self.GUARDED
        if new == 0:
            w = {"Delete": {"TableName": self.table, "Key": _item(key)}}
        else:
            w = {"Put": {"TableName": self.table, "Item": _item(key | {"qty": new})}}
        op = next(iter(w.values()))
        if guard and seen is None:
            op["ConditionExpression"] = "attribute_not_exists(PK)"
        elif guard:
            op["ConditionExpression"] = "qty = :seen"
            op["ExpressionAttributeValues"] = _vals({":seen": seen})
        return w

    def _transact(self, items) -> bool:
        try:
            self.c.transact_write_items(TransactItems=items)
            return True
        except ClientError as e:
            if _code(e) in ("TransactionCanceledException", "TransactionConflictException"):
                return False
            raise

    def add(self, tenant, cart_id, variant_id, delta, expected_version=None):
        if delta == 0 or abs(delta) > MAX_QTY:
            raise QuantityOutOfRange(delta)
        for attempt in range(200):
            meta, lines = self._load(tenant, cart_id)
            if meta is None:
                raise CartNotFound(cart_id)
            if meta.get("merged_into"):
                raise CartClosed(cart_id)
            if expected_version is not None and int(meta["version"]) != expected_version:
                raise VersionMismatch(f"cart {cart_id} is at version {meta['version']}, not {expected_version}")
            seen = lines.get(variant_id)
            new = (seen or 0) + delta
            if not 0 <= new <= MAX_QTY or (seen is None and new == 0):
                raise QuantityOutOfRange(f"{variant_id}: {seen or 0} {delta:+d} is outside 1..{MAX_QTY}")
            count = len(lines) + (seen is None) - (new == 0)
            if count > MAX_LINES:
                raise CartFull(f"cart {cart_id} has {len(lines)} lines; the limit is {MAX_LINES}")
            now = self.clock()
            if self._transact([self._line_write(tenant, cart_id, variant_id, seen, new),
                               self._meta_update(tenant, cart_id, meta, now, line_count=count)]):
                return int(meta["version"]) + 1
            _backoff(attempt)
        raise RuntimeError("cart write did not settle")

    def current_cart(self, tenant, customer_id):
        r = self.c.query(TableName=self.table, IndexName="GSI1", KeyConditionExpression="GSI1PK = :p",
                         ExpressionAttributeValues=_vals({":p": f"T#{tenant}#CUST#{customer_id}"}),
                         ScanIndexForward=False, Limit=1)
        if not r["Items"]:
            return None
        return _plain(r["Items"][0])["PK"].split("#CART#", 1)[1]

    def merge(self, tenant, anon_cart_id, customer_cart_id):
        if anon_cart_id == customer_cart_id:
            raise ValueError("a cart is not merged into itself")
        for attempt in range(200):
            anon, anon_lines = self._load(tenant, anon_cart_id)
            cust, cust_lines = self._load(tenant, customer_cart_id)
            if anon is None or cust is None:
                raise CartNotFound(anon_cart_id if anon is None else customer_cart_id)
            if anon.get("merged_into") or cust.get("merged_into"):
                raise CartClosed(anon_cart_id if anon.get("merged_into") else customer_cart_id)
            merged = dict(cust_lines)
            for v, q in anon_lines.items():
                merged[v] = min(MAX_QTY, merged.get(v, 0) + q)       # quantities add, capped
            if len(merged) > MAX_LINES:
                raise CartFull(f"merging would give {len(merged)} lines; the limit is {MAX_LINES}")
            now = self.clock()
            items = [self._line_write(tenant, customer_cart_id, v, cust_lines.get(v), merged[v])
                     for v in anon_lines if merged[v] != cust_lines.get(v)]
            items.append(self._meta_update(tenant, customer_cart_id, cust, now, line_count=len(merged)))
            items.append(self._meta_update(tenant, anon_cart_id, anon, now, line_count=len(anon_lines),
                                           extra_set="merged_into = :into",
                                           extra_vals={":into": customer_cart_id}))
            assert len(items) <= 100, "a merge must fit one transaction"
            if self._transact(items):
                return int(cust["version"]) + 1
            _backoff(attempt)
        raise RuntimeError("cart merge did not settle")
