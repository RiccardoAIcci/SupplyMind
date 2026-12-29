"""Run from the repository with a dedicated organization and account.

Set SUPPLYMIND_LOAD_EMAIL, SUPPLYMIND_LOAD_PASSWORD and SUPPLYMIND_LOAD_ORG.
Optional: SUPPLYMIND_LOAD_SOURCE_ID, SUPPLYMIND_LOAD_QUESTION, SUPPLYMIND_LOAD_KB_ID.
Install Locust 2.x on the load generator. Each analysis task creates a real analysis.
locust -f backend/loadtest/locustfile.py --host http://localhost:8000 --headless -u 3 -r 1 -t 2m
"""

import json
import os
import re
from time import perf_counter
from uuid import uuid4

from gevent import Timeout
from locust import HttpUser, between, task
from locust.exception import StopUser
from requests.exceptions import RequestException

API = "/api/v1"


def stream_events(response):
    event, data = None, []
    for line in response.iter_lines(chunk_size=1):
        line = line.decode("utf-8")
        if not line:
            if data:
                yield event, json.loads("\n".join(data))
            event, data = None, []
        elif line.startswith("event:"):
            event = line[6:].strip()
        elif line.startswith("data:"):
            data.append(line[5:].lstrip())


class SupplyMindUser(HttpUser):
    wait_time = between(2, 6)

    def on_start(self):
        credentials = {
            "email": os.environ["SUPPLYMIND_LOAD_EMAIL"],
            "password": os.environ["SUPPLYMIND_LOAD_PASSWORD"],
            "organization_slug": os.environ["SUPPLYMIND_LOAD_ORG"],
        }
        with self.client.post(
            f"{API}/auth/login", json=credentials, timeout=10, catch_response=True
        ) as response:
            if not response.ok or not (token := response.json().get("access_token")):
                response.failure("Login failed")
                raise StopUser()
            self.client.headers.update(Authorization="Bearer " + token)
        selected = os.getenv("SUPPLYMIND_LOAD_SOURCE_ID")
        with self.client.get(f"{API}/data-sources", timeout=10, catch_response=True) as response:
            if not response.ok:
                response.failure("Cannot list data sources")
                raise StopUser()
            for source in response.json():
                tables = [t for t in source["allowed_tables"] if re.fullmatch(r"[A-Za-z_]\w*", t)]
                if (
                    source["status"] == "active"
                    and tables
                    and (not selected or selected == source["id"])
                ):
                    self.source = source["id"]
                    self.table = tables[0]
                    self.sql = f"SELECT 1 AS sample FROM {self.table} LIMIT 1"
                    break
            else:
                response.failure("No matching active data source with approved tables")
                raise StopUser()

        self.knowledge_base = os.getenv("SUPPLYMIND_LOAD_KB_ID")
        if not self.knowledge_base:
            with self.client.get(
                f"{API}/knowledge-bases", params={"page_size": 100}, timeout=10, catch_response=True
            ) as response:
                bases = response.json() if response.ok else []
                if not bases:
                    response.failure("An active knowledge base is required for analyses")
                    raise StopUser()
                self.knowledge_base = max(bases, key=lambda base: base.get("document_count", 0))[
                    "id"
                ]

    @task(5)
    def dashboard(self):
        self.client.get(f"{API}/dashboards/supply-chain", timeout=30)

    @task(3)
    def query_source(self):
        self.client.post(
            f"{API}/data-sources/{self.source}/query",
            name="data-sources/{id}/query",
            json={"sql": self.sql},
            timeout=30,
        )

    def measure(self, name, started, error=None):
        self.environment.events.request.fire(
            request_type="SSE",
            name=name,
            response_time=(perf_counter() - started) * 1000,
            response_length=0,
            exception=error,
            context=self.context(),
        )

    @task
    def analyze(self):
        started = perf_counter()
        first = False
        completed = False
        error = None
        payload = {
            "data_source_id": self.source,
            "knowledge_base_id": self.knowledge_base,
            "question": os.getenv(
                "SUPPLYMIND_LOAD_QUESTION", f"统计 {self.table} 表中共有多少条记录？"
            ),
        }
        try:
            with self.client.post(
                f"{API}/analyses",
                json=payload,
                headers={"Idempotency-Key": uuid4().hex},
                timeout=15,
                catch_response=True,
            ) as response:
                if response.status_code != 202:
                    response.failure("Analysis was not queued")
                    raise ValueError("Analysis was not queued")
                run_id = response.json()["run_id"]
            with self.client.get(
                f"{API}/analyses/{run_id}/stream",
                name="analyses/{id}/stream",
                stream=True,
                timeout=(10, 35),
                catch_response=True,
            ) as response:
                try:
                    response.raise_for_status()
                    with Timeout(180, TimeoutError("Analysis deadline exceeded")):
                        for event, data in stream_events(response):
                            if event == "token" and data.get("text") and not first:
                                self.measure("analysis.time_to_first_token", started)
                                first = True
                            if event in {"failed", "cancelled", "rejected"}:
                                raise ValueError(f"Analysis {event}")
                            if event == "completed":
                                completed = True
                                break
                    if not completed:
                        raise ValueError("Stream ended before completion")
                except (TimeoutError, RequestException, ValueError) as exc:
                    response.failure(type(exc).__name__)
                    raise
                finally:
                    response.close()
        except (TimeoutError, RequestException, KeyError, ValueError) as exc:
            error = exc
        finally:
            self.measure("analysis.total_completion", started, error)
            if not first and error:
                self.measure("analysis.time_to_first_token", started, error)
            elif not first:
                self.measure("analysis.completed_without_tokens", started)
