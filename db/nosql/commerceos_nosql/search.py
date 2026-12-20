"""OpenSearch projection helpers (Part 08 §8.24.3, §8.24.9): index creation, per-tenant aliases, the
per-source guarded update, storefront queries, and the zero-downtime reindex.

Tenant isolation: every read goes through a tenant's filtered alias, which adds a tenant_id filter and
routes to the tenant's shard. A filtered alias restricts *searches* only; a GET by document ID ignores
the filter. The storefront API therefore never reads by ID: it searches, and IDs are prefixed with the
tenant so they cannot collide.
"""

from __future__ import annotations

import json
from pathlib import Path

DEFS = Path(__file__).resolve().parent.parent / "opensearch"


def definition(kind: str) -> dict:
    body = json.loads((DEFS / f"{kind}.json").read_text())
    body.pop("_comment", None)
    return body


def create_index(client, index: str, kind: str) -> None:
    client.indices.create(index=index, body=definition(kind))


def install_scripts(client) -> None:
    client.put_script(id="product_apply",
                      body={"script": {"lang": "painless", "source": (DEFS / "product_apply.painless").read_text()}})


def tenant_alias(kind: str, tenant: str) -> str:
    return f"{kind}-t-{tenant}"


def add_tenant_alias(client, index: str, kind: str, tenant: str) -> str:
    alias = tenant_alias(kind, tenant)
    client.indices.put_alias(index=index, name=alias,
                             body={"filter": {"term": {"tenant_id": tenant}}, "routing": tenant})
    return alias


def apply(client, index: str, tenant: str, product_id: str, source: str, version: int, fields: dict,
          at: str = "2026-12-20T00:00:00Z", guard: bool = True) -> str:
    """Apply one catalog, pricing or inventory event. Returns 'created', 'updated' or 'noop'."""
    r = client.update(
        index=index, id=f"{tenant}:{product_id}", routing=tenant, retry_on_conflict=100,
        body={"scripted_upsert": True,
              "script": {"id": "product_apply",
                         "params": {"source": source, "version": version, "fields": fields, "at": at,
                                    "guard": guard}},
              "upsert": {"tenant_id": tenant, "product_id": product_id}})
    return r["result"]


def search_products(client, tenant: str, text: str | None = None, *, in_stock: bool | None = None,
                    price_max_minor: int | None = None, category: str | None = None,
                    option: str | None = None, size: int = 20) -> dict:
    """The storefront query: published products only, through the tenant's alias, with facets."""
    filters = [{"term": {"status": "published"}}]
    if in_stock is not None:
        filters.append({"term": {"in_stock": in_stock}})
    if price_max_minor is not None:
        filters.append({"range": {"price_min_minor": {"lte": price_max_minor}}})
    if category:
        filters.append({"prefix": {"categories": category}})
    if option:
        filters.append({"nested": {"path": "variants", "query": {"bool": {"filter": [
            {"term": {"variants.option_values": option}}, {"term": {"variants.in_stock": True}}]}}}})
    must = [{"multi_match": {"query": text, "fields": ["title^3", "description", "brand^2"]}}] if text else []
    return client.search(index=tenant_alias("products", tenant), body={
        "size": size,
        "query": {"bool": {"must": must, "filter": filters}},
        "aggs": {"brands": {"terms": {"field": "brand", "size": 20}},
                 "categories": {"terms": {"field": "categories", "size": 50}},
                 "price": {"range": {"field": "price_min_minor",
                                     "ranges": [{"to": 2000}, {"from": 2000, "to": 5000}, {"from": 5000}]}}},
    })


def reindex_and_swap(client, old: str, new: str, kind: str) -> int:
    """Build a new index from the old one and move every alias across in one atomic call.

    Readers use aliases only, so they see the old index until the swap and the new one after it, never
    an empty or half-built index. _reindex keeps each document's routing and its per-source versions."""
    create_index(client, new, kind)
    r = client.reindex(body={"source": {"index": old}, "dest": {"index": new}}, refresh=True,
                       wait_for_completion=True)
    actions = []
    for alias, spec in client.indices.get_alias(index=old)[old]["aliases"].items():
        actions.append({"remove": {"index": old, "alias": alias}})
        add = {"index": new, "alias": alias}
        if "filter" in spec:
            add["filter"] = spec["filter"]
        if "index_routing" in spec:
            add["routing"] = spec["index_routing"]
        actions.append({"add": add})
    client.indices.update_aliases(body={"actions": actions})
    return r["created"]
