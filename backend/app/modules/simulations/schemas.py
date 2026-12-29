import re
from datetime import date, datetime
from decimal import Decimal
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


class SimulationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    supplier_code: str = Field(min_length=1, max_length=40)
    delay_days: int = Field(strict=True, ge=0, le=30)
    start_date: date
    end_date: date

    @field_validator("start_date", "end_date", mode="before")
    @classmethod
    def date_only(cls, value: object) -> object:
        if type(value) is date or (
            isinstance(value, str) and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value)
        ):
            return value
        raise ValueError("请输入 YYYY-MM-DD 格式的日期")

    @model_validator(mode="after")
    def valid_window(self) -> "SimulationRequest":
        if self.start_date > self.end_date:
            raise ValueError("起始日期不得晚于结束日期")
        return self


class SimulationCreateRequest(SimulationRequest):
    data_source_id: str | None = Field(default=None, min_length=1, max_length=36)


class SimulationParameters(SimulationRequest):
    supplier_name: str


class InventoryParameters(BaseModel):
    model_config = ConfigDict(extra="forbid")

    factory: str = Field(min_length=1, max_length=160)
    material_code: str = Field(min_length=1, max_length=80)
    as_of_date: date
    forecast_days: int = Field(strict=True, ge=1, le=365)
    demand_change_percent: Decimal = Field(ge=-100, max_digits=16, decimal_places=6)


class InventoryRequest(InventoryParameters):
    data_source_id: str = Field(min_length=1, max_length=36)


class InventoryScenario(BaseModel):
    demand: str
    available: str
    unfilled: str
    safety_gap: str


class InventoryMetrics(BaseModel):
    opening_quantity: str
    safety_stock: str
    demand_record_count: int
    baseline: InventoryScenario
    simulated: InventoryScenario


class MaterialOption(BaseModel):
    material_code: str
    material_name: str
    latest_snapshot_date: date


class InventoryOptions(BaseModel):
    data_source_id: str
    factories: list[str]
    materials: list[MaterialOption]


class SupplierOption(BaseModel):
    supplier_code: str
    supplier_name: str


class SimulationSourceOption(BaseModel):
    id: str
    name: str
    is_demo: bool


class SimulationOptions(BaseModel):
    data_source_id: str
    data_source_name: str
    suppliers: list[SupplierOption]
    default_start_date: date | None
    default_end_date: date | None


class SimulationMetrics(BaseModel):
    order_count: int
    delivered_count: int
    unfulfilled_count: int
    baseline_on_time_count: int
    simulated_on_time_count: int
    baseline_on_time_rate: float | None
    simulated_on_time_rate: float | None
    delta_percentage_points: float | None
    affected_delivered_count: int
    newly_late_count: int


class SimulationView(BaseModel):
    id: str
    created_at: datetime
    data_source_id: str
    data_source_name: str
    metric_version: str
    snapshot_id: str
    kind: Literal["supplier", "inventory"]
    parameters: SimulationParameters | InventoryParameters
    result: SimulationMetrics | InventoryMetrics
    explanation_run_id: str | None = None
    explanation_status: str | None = None


class SimulationDetail(SimulationView):
    inventory_snapshot: dict | None = None
    explanation_error: str | None = None
    explanation_knowledge_base_id: str | None = None
    explanation_knowledge_base_name: str | None = None
    explanation_result: dict | None = None


class ExplanationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    knowledge_base_id: str = Field(min_length=1, max_length=36)


class ExplanationAccepted(BaseModel):
    run_id: str
    status: str
