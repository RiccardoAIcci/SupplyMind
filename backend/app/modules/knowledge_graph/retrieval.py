from hashlib import sha256

from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.knowledge_graph.extract import TYPE_LABELS
from app.modules.knowledge_graph.service import read_graph


def _proof(graph: dict, path: dict) -> dict:
    return {
        "build_id": graph.get("published_build_id"),
        "source_id": graph["source_id"],
        "source_name": graph["source_name"],
        "nodes": [
            {key: node[key] for key in ("id", "type", "code", "label", "properties", "provenance")}
            for node in path["nodes"]
        ],
        "edges": path["edges"],
    }


def _path_text(path: dict) -> str:
    def describe(node: dict) -> str:
        return node["label"] if node["label"] == node["code"] else f"{node['label']}（{node['code']}）"

    link_descriptions = []
    nodes = path["nodes"]
    for index, edge in enumerate(path["edges"]):
        origin, target = nodes[index], nodes[index + 1]
        left, right = (origin, target) if edge["from_id"] == origin["id"] else (target, origin)
        link_descriptions.append(f"{describe(left)} →{edge['label']}→ {describe(right)}")
    if not link_descriptions:
        node = nodes[0]
        return f"{TYPE_LABELS[node['type']]} {describe(node)}"
    return "；".join(link_descriptions)


async def graph_candidates(
    session: AsyncSession,
    tenant_id: str,
    knowledge_base_id: str,
    query: str,
    source_id: str | None = None,
) -> tuple[list[str], dict[str, dict], dict[str, dict]]:
    graph = await read_graph(
        session,
        tenant_id,
        knowledge_base_id,
        source_id=source_id,
        query=query,
        explicit=True,
        limit=25,
    )
    nodes = {node["id"]: node for node in graph["nodes"]}
    paths = graph["paths"]
    proofs = {}
    for evidence in graph["evidence"]:
        node = nodes[evidence["node_id"]]
        matching = next(
            (path for path in paths if any(item["id"] == node["id"] for item in path["nodes"])),
            {"nodes": [node], "edges": []},
        )
        proof = _proof(graph, matching)
        proof["document_evidence"] = {
            key: value for key, value in evidence.items() if key != "text"
        }
        proofs.setdefault(evidence["chunk_id"], {"graph_proof": proof})
        if len(proofs) == 6:
            break
    structured = {}
    for path in paths[:6]:
        graph_proof = _proof(graph, path)
        path_id = "|".join([graph["source_id"], *(edge["id"] for edge in path["edges"])])
        identifier = f"graph:{sha256(path_id.encode()).hexdigest()[:32]}"
        structured[identifier] = {
            "citation_type": "graph",
            "chunk_id": identifier,
            "document_name": graph["source_name"],
            "score": 0.0,
            "text": _path_text(path),
            "graph_proof": graph_proof,
            "location": {
                "kind": "graph",
                "source_id": graph["source_id"],
                "hops": len(path["edges"]),
            },
        }
    ranked_paths = list(structured)
    return [*ranked_paths[:2], *proofs, *ranked_paths[2:]], proofs, structured
