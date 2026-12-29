from collections import defaultdict
from re import IGNORECASE, escape, search

from app.modules.knowledge_graph.extract import BUSINESS_CODE

_PRIMARY_RELATIONS = {"ordered_from", "stock_of", "inspection_of", "delivery_for"}
_DOMAIN_TERMS = {
    "procurement": ("采购", "供应商", "purchase", "procurement", "supplier"),
    "inventory": ("库存", "物料", "inventory", "stock", "material"),
    "production": ("生产", "工单", "production", "work order"),
    "quality": ("质量", "质检", "合格", "quality", "inspection"),
    "delivery": ("交付", "发运", "delivery", "shipment"),
    "sales": ("销售", "履约", "sales", "fulfillment"),
}


def explicit_mention(text: str, value: str) -> bool:
    if not value:
        return False
    if value.isascii():
        return bool(
            search(rf"(?<![A-Za-z0-9_-]){escape(value)}(?![A-Za-z0-9_-])", text, IGNORECASE)
        )
    return value in text


def expand_graph(
    nodes: list[dict],
    edges: list[dict],
    *,
    query: str = "",
    domain: str | None = None,
    node_id: str | None = None,
    hops: int = 2,
    limit: int = 40,
    explicit: bool = False,
) -> dict:
    by_id = {node["id"]: node for node in nodes}
    adjacency: dict[str, list[tuple[str, dict]]] = defaultdict(list)
    visible_edges = [edge for edge in edges if {edge["from_id"], edge["to_id"]} <= by_id.keys()]
    for edge in visible_edges:
        start, end = edge["from_id"], edge["to_id"]
        adjacency[start].append((end, edge))
        adjacency[end].append((start, edge))
    for neighbors in adjacency.values():
        neighbors.sort(key=lambda item: (item[1]["relation"] not in _PRIMARY_RELATIONS, item[0]))

    normalized = query.strip().casefold()
    relevant_domains = {
        key
        for key, terms in _DOMAIN_TERMS.items()
        if any(explicit_mention(query, term) for term in terms)
    }

    def match_rank(node: dict) -> int:
        if node_id:
            return 1 if node["id"] == node_id else 0
        if not normalized:
            return 0 if explicit else 1
        code, label = node["code"], node["label"]
        if code.casefold() == normalized or label.casefold() == normalized:
            return 4
        if BUSINESS_CODE.fullmatch(code) and explicit_mention(query, code):
            return 3
        if len(label) >= 3 and explicit_mention(query, label):
            return 2
        if not explicit and (normalized in code.casefold() or normalized in label.casefold()):
            return 1
        return 0

    default_browse = not normalized and not node_id
    ranked = sorted(
        (
            (
                match_rank(node),
                len(adjacency[node["id"]]) if default_browse else 0,
                node["id"],
            )
            for node in nodes
            if not domain or domain in node["domains"]
        ),
        key=lambda item: (-item[0], -item[1], item[2]),
    )
    seed_cap = (min(limit, 4) if len(nodes) > 20 else 1) if default_browse else min(limit, 12)
    seeds = [identifier for rank, _, identifier in ranked if rank > 0][:seed_cap]
    levels = {identifier: 0 for identifier in seeds}
    selected_edges: dict[str, dict] = {}
    paths: list[dict] = []
    path_keys: set[tuple[str, ...]] = set()
    current = [([identifier], []) for identifier in seeds]
    for level in range(1, hops + 1):
        upcoming = []
        for visited, links in current:
            for identifier, relation in adjacency[visited[-1]]:
                if identifier in visited or (identifier not in levels and len(levels) >= limit):
                    continue
                levels.setdefault(identifier, level)
                selected_edges[relation["id"]] = relation
                path_nodes, path_edges = [*visited, identifier], [*links, relation]
                path_key = tuple(sorted(link["id"] for link in path_edges))
                if path_key not in path_keys:
                    paths.append(
                        {"nodes": [by_id[item] for item in path_nodes], "edges": path_edges}
                    )
                    path_keys.add(path_key)
                    upcoming.append((path_nodes, path_edges))
        current = upcoming
    if default_browse:
        for _, _, identifier in ranked:
            if len(levels) == limit:
                break
            levels.setdefault(identifier, 0)
        for edge in visible_edges:
            if edge["from_id"] in levels and edge["to_id"] in levels:
                selected_edges.setdefault(edge["id"], edge)

    def path_rank(path: dict) -> tuple[int, int, int]:
        matched = sum(
            bool(relevant_domains.intersection(node["domains"])) for node in path["nodes"][1:]
        )
        foreign_keys = sum(edge["relation"] in _PRIMARY_RELATIONS for edge in path["edges"])
        return -matched, -len(path["edges"]), -foreign_keys

    return {
        "nodes": [{**by_id[identifier], "depth": level} for identifier, level in levels.items()],
        "edges": list(selected_edges.values()),
        "paths": sorted(paths, key=path_rank),
    }
