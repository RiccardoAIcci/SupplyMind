"""Domain vocabulary. Terms use compact IRIs; literals use Turtle quoted strings."""

import json
import re
from dataclasses import dataclass

from app.modules.knowledge_graph.extract import TABLES

PREFIXES = {
    "sm": "https://supplymind.local/ontology#",
    "rdf": "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
    "rdfs": "http://www.w3.org/2000/01/rdf-schema#",
    "owl": "http://www.w3.org/2002/07/owl#",
    "xsd": "http://www.w3.org/2001/XMLSchema#",
    "sh": "http://www.w3.org/ns/shacl#",
}
CLASSES = [
    {
        "id": f"sm:{name}",
        "table": table,
        "uri": PREFIXES["sm"] + name,
        "label": name,
        "label_zh": label_zh,
        "description": description,
    }
    for table, name, label_zh, description in [
        ("suppliers", "Supplier", "供应商", "提供物料的企业，记录其编码、名称和所在地区。"),
        ("materials", "Material", "物料", "用于生产和库存管理的物料，记录所属产品线和安全库存。"),
        ("purchase_orders", "PurchaseOrder", "采购订单", "记录供应商、计划交付日期、实际交付日期和订单状态。"),
        ("production_work_orders", "ProductionWorkOrder", "生产工单", "记录工厂和产品线的计划产量、实际完成量与计划日期。"),
        ("inventory_balances", "InventoryBalance", "库存快照", "记录物料在指定日期、指定工厂的库存数量。"),
        ("quality_inspections", "QualityInspection", "质检记录", "记录生产工单的检验时间、抽样总数和合格数量。"),
        ("sales_orders", "SalesOrder", "销售订单", "记录订购数量、已交付数量、承诺交付日期和实际交付日期。"),
        ("retail_transactions", "RetailTransaction", "零售交易", "按发票和商品记录交易数量与单价。"),
    ]
]
TABLE_CLASSES = {cls["table"]: cls["label"] for cls in CLASSES}
SOURCE_MAPPINGS = [
    {
        "source": host,
        "source_table": f"{host}.{table}",
        "ontology_class": "sm:" + name,
        "key_column": TABLES[table].key if table in TABLES else "source_row_id",
    }
    for host in ("demo-postgres", "demo-mysql", "retail-postgres")
    for table, name in TABLE_CLASSES.items()
    if (table == "retail_transactions") == (host == "retail-postgres")
]
PROPERTIES = [
    {"id": f"sm:{name}", "label_zh": label_zh, "type": kind, "domain": domain, "range": target}
    for name, label_zh, kind, domain, target in [
        ("suppliesOrder", "供应订单", "owl:ObjectProperty", "sm:Supplier", "sm:PurchaseOrder"),
        ("holdsInventory", "持有库存", "owl:ObjectProperty", "sm:Material", "sm:InventoryBalance"),
        ("inspectsBatch", "检验批次", "owl:ObjectProperty", "sm:QualityInspection", "sm:ProductionWorkOrder"),
        ("fulfillsOrder", "履约订单", "owl:ObjectProperty", "sm:DeliveryPlan", "sm:SalesOrder"),
        ("mapsToDataset", "映射数据集", "owl:ObjectProperty", "rdfs:Resource", "sm:Dataset"),
        ("supplierCode", "供应商编码", "owl:DatatypeProperty", "sm:Supplier", "xsd:string"),
        ("safetyStock", "安全库存", "owl:DatatypeProperty", "sm:Material", "xsd:decimal"),
        ("onTimeRate", "准时交付率", "owl:DatatypeProperty", "sm:Supplier", "xsd:decimal"),
        ("plannedDate", "计划日期", "owl:DatatypeProperty", "sm:PurchaseOrder", "xsd:date"),
        ("deliveredDate", "实际交付日期", "owl:DatatypeProperty", "sm:PurchaseOrder", "xsd:date"),
        ("defectOutcome", "质检判定结果", "owl:DatatypeProperty", "sm:QualityInspection", "xsd:string"),
        ("unitPrice", "单价", "owl:DatatypeProperty", "sm:RetailTransaction", "xsd:decimal"),
    ]
]


@dataclass(frozen=True)
class ShapeQuery:
    columns: dict[str, tuple[str, ...]]
    clause: str


@dataclass(frozen=True)
class Shape:
    target: str
    required_data: str
    message: str
    sparql: str
    queries: tuple[ShapeQuery, ...]


def _inventory_check(table: str, quantity: str) -> ShapeQuery:
    return ShapeQuery(
        columns={table: ("material_id", quantity), "materials": ("material_id", "safety_stock")},
        clause=f"FROM {table} i LEFT JOIN materials m ON m.material_id = i.material_id "
        f"WHERE i.{quantity} IS NULL OR m.safety_stock IS NULL OR m.safety_stock < 0 "
        f"OR i.{quantity} < m.safety_stock",
    )


# Each shape pairs its SHACL-SPARQL constraint with equivalent read-only SQL for known schemas.
SHAPES = {
    "PurchaseOrderDateShape": Shape(
        target="PurchaseOrder",
        required_data="采购订单的计划交付日期、实际交付日期和订单状态",
        message="采购订单必须包含计划交付日期。已交付订单还须填写实际交付日期。",
        sparql="OPTIONAL { $this sm:plannedDate ?p } OPTIONAL { $this sm:deliveredDate ?d } "
        "OPTIONAL { $this sm:status ?s } FILTER (!BOUND(?p) || (?s = 'delivered' && !BOUND(?d)))",
        queries=(ShapeQuery(
            columns={"purchase_orders": ("planned_date", "delivered_date", "status")},
            clause="FROM purchase_orders WHERE planned_date IS NULL "
            "OR (status = 'delivered' AND delivered_date IS NULL)",
        ),),
    ),
    "InventorySafetyStockShape": Shape(
        target="InventoryBalance",
        required_data="可用库存和物料安全库存",
        message="物料必须设定非负的安全库存。库存数量不能为空，且不得低于该安全库存。",
        sparql="OPTIONAL { ?m sm:holdsInventory $this ; sm:safetyStock ?min } OPTIONAL { $this sm:quantity ?q } "
        "FILTER (!BOUND(?q) || !BOUND(?min) || ?min < 0 || ?q < ?min)",
        queries=(
            _inventory_check("inventory_balances", "quantity"),
            _inventory_check("inventory_ledger", "available_qty"),
        ),
    ),
    "QualityDenominatorShape": Shape(
        target="QualityInspection",
        required_data="质检抽样总数和合格数量",
        message="质检抽样总数必须大于 0。合格数量必须在 0 与抽样总数之间，含两端。",
        sparql="OPTIONAL { $this sm:inspectedQuantity ?n } OPTIONAL { $this sm:passedQuantity ?p } "
        "FILTER (!BOUND(?n) || !BOUND(?p) || ?n <= 0 || ?p < 0 || ?p > ?n)",
        queries=(ShapeQuery(
            columns={"quality_inspections": ("inspected_quantity", "passed_quantity")},
            clause="FROM quality_inspections WHERE inspected_quantity IS NULL OR inspected_quantity <= 0 "
            "OR passed_quantity IS NULL OR passed_quantity < 0 OR passed_quantity > inspected_quantity",
        ),),
    ),
    "RetailTransactionIntegrityShape": Shape(
        target="RetailTransaction",
        required_data="零售交易的发票编号、商品编码、数量和单价",
        message="零售交易必须包含发票编号与商品编码，交易数量不能为 0，单价须非负。",
        sparql="OPTIONAL { $this sm:invoiceNo ?i } OPTIONAL { $this sm:stockCode ?c } "
        "OPTIONAL { $this sm:quantity ?q } OPTIONAL { $this sm:unitPrice ?p } "
        "FILTER (!BOUND(?i) || ?i = '' || !BOUND(?c) || ?c = '' || !BOUND(?q) || ?q = 0 || !BOUND(?p) || ?p < 0)",
        queries=(ShapeQuery(
            columns={"retail_transactions": ("invoice_no", "stock_code", "quantity", "unit_price")},
            clause="FROM retail_transactions WHERE invoice_no IS NULL OR invoice_no = '' OR stock_code IS NULL "
            "OR stock_code = '' OR quantity IS NULL OR quantity = 0 OR unit_price IS NULL OR unit_price < 0",
        ),),
    ),
}
SHACL_SHAPES = [
    {
        "id": name,
        "target_class": "sm:" + shape.target,
        "tables": list(shape.queries[0].columns),
        "rule_summary": shape.message,
        "severity": "Violation",
        "message": shape.message,
    }
    for name, shape in SHAPES.items()
]
ACTIONS = {
    "audit_safety_stock_risks": {"shape": "InventorySafetyStockShape", "label": "核查安全库存风险"},
    "validate_delivery_integrity": {"shape": "PurchaseOrderDateShape", "label": "核验采购交付完整性"},
    "inspect_retail_transactions": {"shape": "RetailTransactionIntegrityShape", "label": "巡检零售交易异常"},
}


def literal(value):
    return json.dumps(str(value), ensure_ascii=False)


_QNAME = re.compile(r"[A-Za-z]+:(?:[\w~-]|%[0-9A-Fa-f]{2})+(?:\.(?:[\w~-]|%[0-9A-Fa-f]{2})+)*")
_ABS_IRI = re.compile(r"<(?:https?://|urn:)[^<>\s\x00-\x1f{}|^\\\x60\x22]+>")
_NUMBER = re.compile(r"-?\d+(?:\.\d+)?")


def _resource(value):
    if _QNAME.fullmatch(value) and value.partition(":")[0] in PREFIXES:
        return value
    if _ABS_IRI.fullmatch(value):
        return value
    raise ValueError("Expected a compact IRI or bracketed absolute IRI")


def _object(value):
    if value.startswith('"'):
        raw, end = json.JSONDecoder().raw_decode(value)
        suffix = value[end:]
        if suffix and not (suffix.startswith("^^") and _resource(suffix[2:])):
            raise ValueError("Invalid RDF literal datatype")
        return literal(raw) + suffix
    if _NUMBER.fullmatch(value):
        return value
    try:
        return _resource(value)
    except ValueError:
        return literal(value)


def schema_triples():
    triples = []
    for cls in CLASSES:
        triples.extend(
            [
                (cls["id"], "rdf:type", "owl:Class"),
                (cls["id"], "rdf:type", "rdfs:Class"),
                (cls["id"], "rdfs:label", literal(cls["id"][3:])),
            ]
        )
    for prop in PROPERTIES:
        for pred, field in [
            ("rdf:type", "type"),
            ("rdfs:domain", "domain"),
            ("rdfs:range", "range"),
        ]:
            triples.append((prop["id"], pred, prop[field]))
    for mapping in SOURCE_MAPPINGS:
        dataset = "sm:" + mapping["source_table"]
        triples.extend(
            [
                (mapping["ontology_class"], "sm:mapsToDataset", dataset),
                (dataset, "rdf:type", "sm:Dataset"),
            ]
        )
    for name, rule in SHAPES.items():
        shape, constraint = "sm:" + name, "sm:" + name + "Constraint"
        query = f"PREFIX sm: <{PREFIXES['sm']}> SELECT $this WHERE {{ {rule.sparql} }}"
        triples.extend(
            [
                (shape, "rdf:type", "sh:NodeShape"),
                (shape, "sh:targetClass", "sm:" + rule.target),
                (shape, "sh:sparql", constraint),
                (constraint, "sh:message", literal(rule.message)),
                (constraint, "sh:select", literal(query)),
            ]
        )
    return triples


def export_turtle(graph_triples=None):
    """Serialize schema and optional compact-IRI/quoted-literal triples in stable order."""
    triples = set(schema_triples())
    triples.update(tuple(row) for row in graph_triples or ())
    lines = [f"@prefix {key}: <{iri}> ." for key, iri in sorted(PREFIXES.items())]
    lines.append("")
    for subject, predicate, obj in sorted(triples):
        lines.append(f"{_resource(subject)} {_resource(predicate)} {_object(obj)} .")
    return "\n".join([*lines, ""])
