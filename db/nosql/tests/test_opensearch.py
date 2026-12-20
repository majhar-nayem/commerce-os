"""OpenSearch projections (Part 08 §8.24.3 products, §8.24.9 articles)."""

from __future__ import annotations

import os
import random
import uuid

import pytest

from conftest import race

pytestmark = pytest.mark.skipif(not os.environ.get("OPENSEARCH_URL"), reason="OpenSearch is not running")


@pytest.fixture(scope="session")
def os_client():
    from opensearchpy import OpenSearch
    from commerceos_nosql.search import create_index, install_scripts

    client = OpenSearch(hosts=[os.environ["OPENSEARCH_URL"]], timeout=60)
    create_index(client, "products-v1", "products")
    client.indices.put_alias(index="products-v1", name="products")     # the indexer's write alias
    create_index(client, "articles-v1", "articles")
    install_scripts(client)
    return client


@pytest.fixture
def shop(os_client, tenant):
    from commerceos_nosql.search import add_tenant_alias

    add_tenant_alias(os_client, "products-v1", "products", tenant)
    return os_client


def catalog(title, *, status="published", variants=(("v1", ["s"]), ("v2", ["m"])), brand="Acme",
            categories=("apparel", "apparel.shirts"), description=""):
    return {"title": title, "status": status, "brand": brand, "categories": list(categories),
            "description": description, "merchant_id": "m1", "handle": title.lower().replace(" ", "-"),
            "variants": [{"variant_id": v, "sku": f"SKU-{v}", "option_values": o} for v, o in variants]}


def refresh(c):
    c.indices.refresh(index="products")


def ids(result):
    return [h["_source"]["product_id"] for h in result["hits"]["hits"]]


def test_an_unknown_field_is_refused_not_added(shop, tenant):
    from opensearchpy.exceptions import RequestError
    from commerceos_nosql.search import apply

    with pytest.raises(RequestError, match="strict_dynamic_mapping_exception"):
        apply(shop, "products", tenant, "p1", "catalog", 1, catalog("Shirt") | {"card_number": "4242"})
    with pytest.raises(RequestError, match="strict_dynamic_mapping_exception"):
        apply(shop, "products", tenant, "p1", "catalog", 1,
              catalog("Shirt", variants=()) | {"variants": [{"variant_id": "v1", "cvv": "123"}]})


def test_every_document_is_routed(shop, tenant):
    from opensearchpy.exceptions import RequestError

    with pytest.raises(RequestError, match="routing_missing_exception"):
        shop.index(index="products", id=f"{tenant}:p9", body={"tenant_id": tenant, "product_id": "p9"})


def test_a_product_is_not_shown_until_its_catalog_event_arrives(shop, tenant):
    from commerceos_nosql.search import apply, search_products

    apply(shop, "products", tenant, "p1", "pricing", 1, {"currency": "BDT", "prices": {"v1": 2500, "v2": 3000}})
    refresh(shop)
    assert ids(search_products(shop, tenant)) == []
    apply(shop, "products", tenant, "p1", "catalog", 1, catalog("Linen shirt"))
    refresh(shop)
    hit = search_products(shop, tenant)["hits"]["hits"][0]["_source"]
    assert (hit["price_min_minor"], hit["price_max_minor"]) == (2500, 3000)


def test_each_source_is_versioned_on_its_own(shop, tenant):
    from commerceos_nosql.search import apply

    assert apply(shop, "products", tenant, "p1", "catalog", 3, catalog("New title")) == "created"
    assert apply(shop, "products", tenant, "p1", "catalog", 2, catalog("Old title")) == "noop"
    assert apply(shop, "products", tenant, "p1", "catalog", 3, catalog("Redelivered")) == "noop"
    assert apply(shop, "products", tenant, "p1", "pricing", 1, {"currency": "BDT", "prices": {"v1": 900}}) == "updated"
    assert apply(shop, "products", tenant, "p1", "inventory", 7, {"stock": {"v1": True}}) == "updated"
    doc = shop.get(index="products", id=f"{tenant}:p1", routing=tenant)["_source"]
    assert doc["title"] == "New title"
    assert doc["versions"] == {"catalog": 3, "pricing": 1, "inventory": 7}


def test_price_and_stock_are_derived_per_variant(shop, tenant):
    from commerceos_nosql.search import apply, search_products

    apply(shop, "products", tenant, "p1", "catalog", 1, catalog("Tee"))
    apply(shop, "products", tenant, "p1", "pricing", 1, {"currency": "BDT", "prices": {"v1": 2500, "v2": 3000}})
    apply(shop, "products", tenant, "p1", "inventory", 1, {"stock": {"v1": False, "v2": True}})
    refresh(shop)
    src = search_products(shop, tenant)["hits"]["hits"][0]["_source"]
    assert src["in_stock"] is True
    assert [(v["variant_id"], v["price_minor"], v["in_stock"]) for v in src["variants"]] == \
        [("v1", 2500, False), ("v2", 3000, True)]
    assert ids(search_products(shop, tenant, option="S")) == []          # S exists but is out of stock
    assert ids(search_products(shop, tenant, option="m")) == ["p1"]
    apply(shop, "products", tenant, "p1", "inventory", 2, {"stock": {}})
    refresh(shop)
    assert ids(search_products(shop, tenant, in_stock=True)) == []


def test_storefront_search_filters_ranks_and_facets(shop, tenant):
    from commerceos_nosql.search import apply, search_products

    rows = [("p1", "Linen shirt", "Acme", 2500, ("apparel", "apparel.shirts")),
            ("p2", "Cotton shirt", "Acme", 1500, ("apparel", "apparel.shirts")),
            ("p3", "Linen trousers", "Riverside", 6000, ("apparel", "apparel.trousers")),
            ("p4", "Ceramic mug", "Kiln", 900, ("home",))]
    for pid, title, brand, price, cats in rows:
        apply(shop, "products", tenant, pid, "catalog", 1, catalog(title, brand=brand, categories=cats))
        apply(shop, "products", tenant, pid, "pricing", 1, {"currency": "BDT", "prices": {"v1": price, "v2": price}})
        apply(shop, "products", tenant, pid, "inventory", 1, {"stock": {"v1": True}})
    apply(shop, "products", tenant, "p5", "catalog", 1, catalog("Linen shirt draft", status="draft"))
    refresh(shop)
    r = search_products(shop, tenant, "linen shirt")
    assert ids(r)[0] == "p1" and "p5" not in ids(r)                      # drafts are never shown
    assert set(ids(search_products(shop, tenant, price_max_minor=2000))) == {"p2", "p4"}
    assert set(ids(search_products(shop, tenant, category="apparel.shirts"))) == {"p1", "p2"}
    facets = search_products(shop, tenant)["aggregations"]
    assert {b["key"]: b["doc_count"] for b in facets["brands"]["buckets"]} == {"acme": 2, "riverside": 1, "kiln": 1}
    assert [b["doc_count"] for b in facets["price"]["buckets"]] == [2, 1, 1]


def test_a_tenant_alias_searches_only_that_tenant(shop, tenant):
    from commerceos_nosql.search import add_tenant_alias, apply, search_products, tenant_alias

    other = str(uuid.uuid4())
    add_tenant_alias(shop, "products-v1", "products", other)
    apply(shop, "products", tenant, "p1", "catalog", 1, catalog("Shirt"))
    apply(shop, "products", other, "p1", "catalog", 1, catalog("Other shirt"))
    refresh(shop)
    assert [h["_source"]["tenant_id"] for h in search_products(shop, tenant)["hits"]["hits"]] == [tenant]
    assert [h["_source"]["tenant_id"] for h in search_products(shop, other)["hits"]["hits"]] == [other]
    # Routing that contradicts the alias is refused outright.
    from opensearchpy.exceptions import RequestError
    with pytest.raises(RequestError, match="has index routing associated with it"):
        shop.get(index=tenant_alias("products", other), id=f"{tenant}:p1", routing=tenant)


def _shard(c, routing):
    return c.search_shards(index="products-v1", routing=routing)["shards"][0][0]["shard"]


def test_a_get_by_id_ignores_the_alias_filter(shop, tenant):
    """The limit the API has to respect: an alias filter applies to searches, not to GET by ID. A tenant
    whose routing lands on the same shard can read another tenant's document by ID through its own
    alias, so the storefront never reads by ID."""
    from commerceos_nosql.search import add_tenant_alias, apply, tenant_alias

    apply(shop, "products", tenant, "p1", "catalog", 1, catalog("Shirt"))
    other = next(t for t in (str(uuid.uuid4()) for _ in range(200)) if _shard(shop, t) == _shard(shop, tenant))
    add_tenant_alias(shop, "products-v1", "products", other)
    got = shop.get(index=tenant_alias("products", other), id=f"{tenant}:p1")
    assert got["_source"]["tenant_id"] == tenant          # found: the filter did not apply


def test_reindex_swaps_every_alias_at_once_and_keeps_versions(os_client):
    from commerceos_nosql.search import add_tenant_alias, apply, reindex_and_swap, search_products

    t = str(uuid.uuid4())
    from commerceos_nosql.search import create_index
    create_index(os_client, "products-swap-v1", "products")
    os_client.indices.put_alias(index="products-swap-v1", name="products-swap")
    add_tenant_alias(os_client, "products-swap-v1", "products", t)
    for i in range(5):
        apply(os_client, "products-swap", t, f"p{i}", "catalog", 4, catalog(f"Item {i}"))
    os_client.indices.refresh(index="products-swap")
    assert reindex_and_swap(os_client, "products-swap-v1", "products-swap-v2", "products") == 5
    aliases = os_client.indices.get_alias(index="products-swap-v1,products-swap-v2")
    assert aliases["products-swap-v1"]["aliases"] == {}
    assert set(aliases["products-swap-v2"]["aliases"]) == {"products-swap", f"products-t-{t}"}
    assert len(search_products(os_client, t)["hits"]["hits"]) == 5
    assert apply(os_client, "products-swap", t, "p0", "catalog", 3, catalog("Stale")) == "noop"


def _unit(rng, n=1024):
    v = [rng.gauss(0, 1) for _ in range(n)]
    norm = sum(x * x for x in v) ** 0.5
    return [x / norm for x in v]


def test_semantic_article_search_stays_inside_tenant_model_and_published(os_client, tenant):
    rng = random.Random(7)
    other = str(uuid.uuid4())
    target = _unit(rng)
    docs = [  # (id, tenant, model, status, vector)
        ("a-target", tenant, "embed-v1", "published", target),
        ("a-other-1", tenant, "embed-v1", "published", _unit(rng)),
        ("a-other-2", tenant, "embed-v1", "published", _unit(rng)),
        ("a-draft", tenant, "embed-v1", "draft", target),            # identical vector, but not published
        ("a-model2", tenant, "embed-v2", "published", target),        # identical vector, other model
        ("a-tenantb", other, "embed-v1", "published", target),       # identical vector, other tenant
    ]
    for aid, t, model, status, vec in docs:
        os_client.index(index="articles-v1", id=f"{t}:{aid}", routing=t, body={
            "tenant_id": t, "article_id": aid, "version": 1, "locale": "en", "slug": aid, "category": "shipping",
            "status": status, "title": aid, "body": "…", "embedding_model": model, "embedding": vec})
    os_client.indices.refresh(index="articles-v1")
    query = [x + rng.gauss(0, 0.002) for x in target]
    r = os_client.search(index="articles-v1", routing=tenant, body={"size": 3, "query": {"knn": {"embedding": {
        "vector": query, "k": 3,
        "filter": {"bool": {"filter": [{"term": {"tenant_id": tenant}}, {"term": {"embedding_model": "embed-v1"}},
                                       {"term": {"status": "published"}}]}}}}}})
    got = [h["_source"]["article_id"] for h in r["hits"]["hits"]]
    assert got[0] == "a-target"
    assert not {"a-draft", "a-model2", "a-tenantb"} & set(got)


def test_an_embedding_of_the_wrong_size_is_refused(os_client, tenant):
    from opensearchpy.exceptions import RequestError

    with pytest.raises(RequestError):
        os_client.index(index="articles-v1", id=f"{tenant}:bad", routing=tenant, body={
            "tenant_id": tenant, "article_id": "bad", "embedding_model": "embed-v1", "embedding": [0.1] * 768})


@pytest.mark.race
def test_race_out_of_order_catalog_events_settle_on_the_newest(shop, tenant):
    from commerceos_nosql.search import apply

    versions = list(range(1, 41))
    random.Random(1).shuffle(versions)
    out = race(lambda i: apply(shop, "products", tenant, "hot", "catalog", versions[i % 40], catalog(f"t{versions[i % 40]}")))
    assert not [e for e in out if isinstance(e, Exception)], out
    doc = shop.get(index="products", id=f"{tenant}:hot", routing=tenant)["_source"]
    assert (doc["title"], doc["versions"]["catalog"]) == ("t40", 40)


@pytest.mark.race
def test_race_negative_control_without_the_guard_an_older_event_can_win(shop, tenant):
    from commerceos_nosql.search import apply

    wrong = False
    for attempt in range(5):           # likely, not certain, in a single run
        pid = f"neg{attempt}"
        versions = list(range(1, 41))
        random.Random(attempt).shuffle(versions)
        race(lambda i: apply(shop, "products", tenant, pid, "catalog", versions[i % 40],
                             catalog(f"t{versions[i % 40]}"), guard=False))
        doc = shop.get(index="products", id=f"{tenant}:{pid}", routing=tenant)["_source"]
        if doc["title"] != "t40":
            wrong = True
            break
    assert wrong
