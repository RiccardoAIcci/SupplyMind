import asyncio
import json
import operator
import re
from collections import defaultdict
from collections.abc import Iterable
from decimal import Decimal
from urllib.parse import quote

from fastapi import HTTPException
from sqlalchemy import func, select
from sqlalchemy.exc import SQLAlchemyError

from app.core.config import get_settings
from app.core.sql_guard import SQLGuardError
from app.models import DataSource, KnowledgeBase
from app.modules.knowledge_graph.models import GraphBuild, GraphRecord
from app.modules.knowledge_graph.service import read_graph
from app.modules.ontology.schema import (
    ACTIONS,
    CLASSES,
    PREFIXES,
    PROPERTIES,
    SHACL_SHAPES,
    SHAPES,
    SOURCE_MAPPINGS,
    ShapeQuery,
    export_turtle,
    literal,
    schema_triples,
)
from app.services.audit import audit
from app.services.datasource import DataSourceError, execute_guarded_query, synchronize_schema


async def get_ontology_overview(session, tenant_id):
    return {
        "domain": "供应链",
        "classes": [
            {**cls, "properties": [p["id"] for p in PROPERTIES if p["domain"] == cls["id"]]}
            for cls in CLASSES
        ],
        "properties": PROPERTIES,
        "source_mappings": SOURCE_MAPPINGS,
        "object_properties": [p for p in PROPERTIES if p["type"] == "owl:ObjectProperty"],
        "data_properties": [
            {**p, "datatype": p["range"]} for p in PROPERTIES if p["type"] == "owl:DatatypeProperty"
        ],
        "shacl_shapes": SHACL_SHAPES,
        "actions": [
            {
                "id": action_id,
                **action,
                "risk_level": "low",
                "description": SHAPES[action["shape"]].message,
            }
            for action_id, action in ACTIONS.items()
        ],
        "turtle": export_turtle(),
    }


async def _source(session, tenant_id, source_id):
    source = await session.scalar(
        select(DataSource).where(
            DataSource.id == source_id,
            DataSource.tenant_id == tenant_id,
            DataSource.status == "active",
        )
    )
    if source is None:
        raise HTTPException(404, "找不到可用的数据源。请确认数据源已启用。")
    return source


_NODE_TYPES = {
    "supplier": "Supplier",
    "purchase_order": "PurchaseOrder",
    "material": "Material",
    "work_order": "ProductionWorkOrder",
    "inspection": "QualityInspection",
    "inventory_balance": "InventoryBalance",
    "sales_order": "SalesOrder",
    "delivery_plan": "DeliveryPlan",
    "factory": "Factory",
    "customer": "Customer",
}
_RELATIONS = {
    "ordered_from": ("suppliesOrder", True),
    "stock_of": ("holdsInventory", True),
    "inspection_of": ("inspectsBatch", False),
    "delivery_for": ("fulfillsOrder", False),
    "at_factory": ("atFactory", False),
    "sold_to": ("soldTo", False),
    "ordered_material": ("orderedMaterial", False),
}


def _camel(name):
    first, *rest = name.split("_")
    return first + "".join(word.title() for word in rest)


def _entity_triples(graph, kb_id):
    def iri(node_id):
        return "sm:entity." + ".".join(
            quote(value, safe="") for value in (kb_id, graph["source_id"], node_id)
        )

    for node in graph["nodes"]:
        subject = iri(node["id"])
        yield (
            subject,
            "rdf:type",
            "sm:" + _NODE_TYPES.get(node["type"], _camel(node["type"]).capitalize()),
        )
        yield subject, "rdfs:label", literal(node["label"])
        yield subject, "sm:code", literal(node["code"])
        if node["type"] == "supplier":
            yield subject, "sm:supplierCode", literal(node["code"])
        for key, value in node.get("properties", {}).items():
            if value is not None:
                obj = literal(value)
                if key in {
                    "safety_stock",
                    "quantity",
                    "passed_quantity",
                    "inspected_quantity",
                    "unit_price",
                }:
                    obj += "^^xsd:decimal"
                elif key in {"planned_date", "delivered_date", "snapshot_date"}:
                    obj += "^^xsd:date"
                yield subject, "sm:" + _camel(key), obj
    for edge in graph["edges"]:
        prop, reverse = _RELATIONS.get(edge["relation"], (_camel(edge["relation"]), False))
        start, end = iri(edge["from_id"]), iri(edge["to_id"])
        yield start, "sm:" + edge["relation"], end
        yield (end, "sm:" + prop, start) if reverse else (start, "sm:" + prop, end)


# Full-input, positive grammar. No updates, remote graphs, paths or expression evaluation.
_VAR = r"\?[A-Za-z_][A-Za-z_0-9]*"
_IRI = r"(?:(?:[A-Za-z][\w-]*)?:[\w%~-]+(?:\.[\w%~-]+)*|<https?://[^<>\s]+>)"
_LITERAL = r'"(?:[^"\\\r\n]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*"'
_TERM = rf"(?:{_VAR}|{_IRI}|{_LITERAL}|-?\d+(?:\.\d+)?)"
_QUERY = re.compile(
    rf"SELECT\s+(\*|{_VAR}(?:\s+{_VAR})*)\s+WHERE\s*\{{(.*)\}}\s*(?:LIMIT\s+(\d+))?", re.I | re.S
)
_PATTERN = re.compile(rf"({_VAR}|{_IRI})\s+({_VAR}|{_IRI}|a)\s+({_TERM})")
_FILTER = re.compile(rf"FILTER\s*\(\s*({_VAR})\s*(=|!=|<=|>=|<|>)\s*({_TERM})\s*\)", re.I)
_CONTAINS = re.compile(
    rf"FILTER\s*\(\s*CONTAINS\s*\(\s*STR\s*\(\s*({_VAR})\s*\)\s*,\s*({_LITERAL})\s*\)\s*\)", re.I
)
_OPS = {
    "=": operator.eq,
    "!=": operator.ne,
    "<": operator.lt,
    ">": operator.gt,
    "<=": operator.le,
    ">=": operator.ge,

}


def _invalid(message="Unsupported or malformed SPARQL SELECT"):
    return HTTPException(422, message)


def _parse(query, limit):
    if not 1 <= limit <= 500 or len(query) > 8000:
        raise _invalid("Query exceeds configured limits")
    rest = query.strip()
    prefixes = {"": PREFIXES["sm"], **PREFIXES}
    while prefix := re.match(r"PREFIX\s+([A-Za-z][\w-]*|):\s*<(https?://[^<>\s]+)>\s*", rest, re.I):
        prefixes[prefix[1]] = prefix[2]
        rest = rest[prefix.end() :]
    statement = _QUERY.fullmatch(rest)
    if not statement or statement[3] and len(statement[3]) > 6:
        raise _invalid()

    def normalize(value):
        if value == "a":
            return "rdf:type"
        if value.startswith('"'):
            return literal(json.loads(value))
        if value.startswith("<"):
            uri = value[1:-1]
        elif ":" in value:
            key, local = value.split(":", 1)
            if key not in prefixes:
                raise _invalid("Unknown namespace")
            uri = prefixes[key] + local
        else:
            return value
        return next(
            (
                key + ":" + uri[len(base) :]
                for key, base in PREFIXES.items()
                if uri.startswith(base)
            ),
            "<" + uri + ">",
        )

    body = statement[2].strip()
    patterns, filters, variables = [], [], []

    def add_pattern(terms, optional=False):
        pattern = tuple(normalize(item) for item in terms)
        patterns.append((pattern, optional))
        for term in pattern:
            if term.startswith("?") and term not in variables:
                variables.append(term)

    while body:
        if expr := _FILTER.match(body):
            filters.append((expr[1], expr[2], normalize(expr[3])))
        elif expr := _CONTAINS.match(body):
            filters.append((expr[1], "contains", normalize(expr[2])))
        elif expr := _PATTERN.match(body):
            add_pattern(expr.groups())
            tail = body[expr.end() :].lstrip()
            while tail.startswith(";"):
                another = re.match(rf";\s*({_VAR}|{_IRI}|a)\s+({_TERM})", tail)
                if not another:
                    raise _invalid()
                add_pattern((expr[1], *another.groups()))
                tail = tail[another.end() :].lstrip()
            if (
                tail
                and not tail.startswith(".")
                and not re.match(r"(?:FILTER|OPTIONAL)\b", tail, re.I)
            ):
                raise _invalid("Triple patterns must be separated by a period")
            body = tail.removeprefix(".").strip()
            continue
        elif expr := re.match(
            r"OPTIONAL\s*\{\s*(" + _PATTERN.pattern + r")\s*\.?\s*\}", body, re.I
        ):
            add_pattern(expr.groups()[1:], optional=True)
        else:
            raise _invalid()
        body = body[expr.end() :].strip()
        if body.startswith("."):
            body = body[1:].strip()

    projection = variables if statement[1] == "*" else statement[1].split()
    required = set(projection) | {t for a, _, b in filters for t in (a, b) if t.startswith("?")}
    if (
        len(set(projection)) != len(projection)
        or not 1 <= len(patterns) <= 6
        or len(filters) > 8
        or not required <= set(variables)
    ):
        raise _invalid("Invalid variables or pattern count")
    return patterns, filters, projection, min(limit, int(statement[3]) if statement[3] else limit)


def _select(triples, parsed):
    patterns, filters, projection, limit = parsed
    indices = [defaultdict(list) for _ in range(3)]
    for row in triples:
        for pos, term in enumerate(row):
            indices[pos][term].append(row)
    budget = 150_000
    rows = []

    def matches(bindings, a, op, b):
        if a not in bindings or b.startswith("?") and b not in bindings:
            return False
        lhs, rhs = bindings[a], bindings.get(b, b)
        if op == "contains":
            return json.loads(rhs) in _display(lhs)
        if re.fullmatch(r"-?\d+(\.\d+)?", rhs):
            try:
                return _OPS[op](Decimal(_display(lhs)), Decimal(rhs))
            except ArithmeticError:
                return False
        if lhs.endswith("^^xsd:decimal") and rhs.endswith("^^xsd:decimal"):
            return _OPS[op](Decimal(_display(lhs)), Decimal(_display(rhs)))
        return _OPS[op](lhs, rhs)

    def visit(i, bindings):
        nonlocal budget
        if len(rows) >= limit:
            return
        if i == len(patterns):
            if all(matches(bindings, *expr) for expr in filters):
                rows.append({v[1:]: _display(bindings[v]) for v in projection if v in bindings})
            return
        pattern, optional = patterns[i]
        matched = False
        resolved = [bindings.get(t, t) for t in pattern]
        options = [
            indices[pos].get(t, ()) for pos, t in enumerate(resolved) if not t.startswith("?")
        ]
        for row in min(options, key=len) if options else triples:
            budget -= 1
            if budget < 0:
                raise _invalid("Join exceeds work limit; narrow the graph or add a constant")
            values = bindings.copy()
            if all(
                (values.setdefault(t, value) if t.startswith("?") else t) == value
                for t, value in zip(pattern, row, strict=True)
            ):
                matched = True
                visit(i + 1, values)
                if len(rows) >= limit:
                    break
        if optional and not matched:
            visit(i + 1, bindings)

    visit(0, {})
    columns = [v[1:] for v in projection]
    return {
        "variables": columns,
        "columns": columns,
        "source": "领域本体与可见知识图谱",
        "rows": rows,
        "count": len(rows),
    }


def _display(term):
    return json.JSONDecoder().raw_decode(term)[0] if term.startswith('"') else term


async def execute_sparql(
    session, tenant_id, query, knowledge_base_id=None, source_id=None, limit=50
):
    parsed = _parse(query, limit)
    scopes = (
        select(GraphBuild.knowledge_base_id, GraphBuild.source_id)
        .join(KnowledgeBase, KnowledgeBase.id == GraphBuild.knowledge_base_id)
        .join(DataSource, DataSource.id == GraphBuild.source_id)
        .where(
            GraphBuild.tenant_id == tenant_id,
            GraphBuild.status == "completed",
            KnowledgeBase.tenant_id == tenant_id,
            KnowledgeBase.is_archived.is_(False),
            DataSource.tenant_id == tenant_id,
            DataSource.status == "active",
        )
    )
    if knowledge_base_id:
        if not await session.scalar(
            select(KnowledgeBase.id).where(
                KnowledgeBase.tenant_id == tenant_id,
                KnowledgeBase.id == knowledge_base_id,
                KnowledgeBase.is_archived.is_(False),
            )
        ):
            raise HTTPException(404, "Knowledge base not found")
        scopes = scopes.where(GraphBuild.knowledge_base_id == knowledge_base_id)
    if source_id:
        await _source(session, tenant_id, source_id)
        scopes = scopes.where(GraphBuild.source_id == source_id)
    pairs = (await session.execute(scopes.distinct().limit(21))).all()
    if len(pairs) > 20:
        raise _invalid("Select a specific knowledge base or data source")
    triples = set(schema_triples())
    for kb, source in pairs:
        records = (
            select(GraphRecord.id)
            .join(GraphBuild, GraphBuild.id == GraphRecord.build_id)
            .where(
                GraphBuild.tenant_id == tenant_id,
                GraphRecord.tenant_id == tenant_id,
                GraphBuild.status == "completed",
                GraphBuild.knowledge_base_id == kb,
                GraphBuild.source_id == source,
            )
            .limit(30001)
            .subquery()
        )
        if await session.scalar(select(func.count()).select_from(records)) > 30000:
            raise _invalid("Graph exceeds ontology query capacity")
        graph = await read_graph(session, tenant_id, kb, source_id=source, hops=0, limit=10001)
        if len(graph["nodes"]) > 10000:
            raise _invalid("Graph exceeds ontology query capacity")
        triples.update(_entity_triples(graph, kb))
        if len(triples) > 100000:
            raise _invalid("Select a smaller graph")
    return _select(sorted(triples), parsed)


async def _available_queries(source: DataSource, shape_ids: Iterable[str]) -> dict[str, ShapeQuery]:
    allowed = set(source.allowed_tables or ())
    candidates = {
        name: [query for query in SHAPES[name].queries if query.columns.keys() <= allowed]
        for name in shape_ids
    }
    if not any(candidates.values()):
        return {}
    try:
        async with asyncio.timeout(get_settings().sql_timeout_seconds):
            schema = await synchronize_schema(source)
    except (SQLAlchemyError, DataSourceError, OSError, TimeoutError) as exc:
        raise HTTPException(503, "无法检查当前数据源的表结构。请确认连接后重试。") from exc
    columns = {
        table["name"]: {column["name"] for column in table["columns"]}
        for table in schema.tables
    }
    available = {}
    for name, queries in candidates.items():
        for query in queries:
            if all(columns.get(table, set()).issuperset(needed) for table, needed in query.columns.items()):
                available[name] = query
                break
    return available


def _unavailable_reason(shape_id: str) -> str:
    return (
        f"当前数据源缺少已授权且结构匹配的{SHAPES[shape_id].required_data}。"
        "请切换数据源，或请管理员核对表授权和字段。"
    )


async def get_action_availability(session, tenant_id, source_id):
    source = await _source(session, tenant_id, source_id)
    queries = await _available_queries(source, {action["shape"] for action in ACTIONS.values()})
    return {
        "source_id": source.id,
        "actions": {
            action_id: {
                "available": action["shape"] in queries,
                "reason": None if action["shape"] in queries else _unavailable_reason(action["shape"]),
            }
            for action_id, action in ACTIONS.items()
        },
    }


async def _validate(source: DataSource, queries: dict[str, ShapeQuery]):
    results = []
    for name, query in queries.items():
        shape = SHAPES[name]
        try:
            async with asyncio.timeout(get_settings().sql_timeout_seconds):
                _, rows = await execute_guarded_query(
                    source,
                    "SELECT COUNT(*) AS violations " + query.clause,
                    postgres_read_only=source.engine == "postgresql",
                )
        except (SQLAlchemyError, SQLGuardError, DataSourceError, OSError, TimeoutError) as exc:
            raise HTTPException(503, "本体规则查询失败。请检查当前数据源后重试。") from exc
        count = int(rows[0]["violations"])
        results.append(
            {
                "shape_id": name,
                "target_class": "sm:" + shape.target,
                "severity": "Violation",
                "conforms": count == 0,
                "violation_count": count,
                "message": shape.message,
            }
        )
    count = sum(row["violation_count"] for row in results)
    return {
        "conforms": count == 0,
        "source_id": source.id,
        "source_name": source.name,
        "checked_shapes": len(results),
        "violation_count": count,
        "results": results,
    }


async def validate_shacl(session, tenant_id, source_id):
    source = await _source(session, tenant_id, source_id)
    return await _validate(source, await _available_queries(source, SHAPES))


async def execute_action(session, principal, action_id, source_id):
    if action_id not in ACTIONS:
        raise HTTPException(404, "Ontology action not found")
    source = await _source(session, principal.tenant_id, source_id)
    shape_id = ACTIONS[action_id]["shape"]
    queries = await _available_queries(source, (shape_id,))
    if not queries:
        raise HTTPException(422, _unavailable_reason(shape_id))
    result = await _validate(source, queries)
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "ontology.action_executed",
        "data_source",
        source.id,
        {"action_id": action_id, "violation_count": result["violation_count"]},
    )
    await session.commit()
    return {
        "action_id": action_id,
        "status": "completed",
        "summary": f"检查完成，发现 {result['violation_count']} 项违规。",
        "result": result,
        **result,
    }
