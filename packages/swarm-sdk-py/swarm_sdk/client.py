"""Thin zero-dependency Python client for swarm-api (HTTP+JSON+SSE) with offline CLI fallback."""

from __future__ import annotations

import json
import os
import subprocess
import urllib.error
import urllib.request
from typing import Any, Iterator


DEFAULT_API_URL = "http://127.0.0.1:4100/api/swarm"


class SwarmError(RuntimeError):
    """Raised when swarm-api returns an error or is unreachable without fallback."""

    def __init__(self, message: str, status_code: int | None = None, payload: Any = None):
        super().__init__(message)
        self.status_code = status_code
        self.payload = payload


def normalize_base_url(url: str | None = None) -> str:
    raw = (url or os.environ.get("SWARM_API_URL") or DEFAULT_API_URL).strip().rstrip("/")
    if not raw.endswith("/api/swarm"):
        if raw.count("/") == 2:  # origin-only, e.g. http://127.0.0.1:4100
            raw = f"{raw}/api/swarm"
    return raw


class SwarmClient:
    """Thin client targeting swarm-api with optional `swarm <cmd> --json` offline fallback."""

    def __init__(
        self,
        base_url: str | None = None,
        timeout: float = 10.0,
        fallback_cli: bool = True,
        cli_bin: str | None = None,
    ) -> None:
        self.base_url = normalize_base_url(base_url)
        self.timeout = timeout
        self.fallback_cli = fallback_cli
        self.cli_bin = cli_bin or os.environ.get("SWARM_CLI_BIN", "swarm")

    def _request(
        self,
        method: str,
        path: str,
        body: dict[str, Any] | None = None,
        cli_fallback_args: list[str] | None = None,
    ) -> dict[str, Any]:
        url = f"{self.base_url}{path}"
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Accept": "application/json"}
        if data is not None:
            headers["Content-Type"] = "application/json"

        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw)
        except urllib.error.HTTPError as exc:
            raw = exc.read().decode("utf-8", errors="replace")
            try:
                payload = json.loads(raw)
            except Exception:
                payload = {"raw": raw}
            raise SwarmError(
                f"swarm-api HTTP {exc.code} on {method} {path}",
                status_code=exc.code,
                payload=payload,
            ) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            if self.fallback_cli and cli_fallback_args:
                return self._run_cli_json(cli_fallback_args)
            raise SwarmError(f"swarm-api unreachable at {url}: {exc}") from exc

    def _run_cli_json(self, args: list[str]) -> dict[str, Any]:
        try:
            proc = subprocess.run(
                [self.cli_bin, *args],
                capture_output=True,
                text=True,
                timeout=self.timeout,
                check=False,
            )
        except OSError as exc:
            raise SwarmError(f"offline CLI fallback failed to launch '{self.cli_bin}': {exc}") from exc
        if proc.returncode != 0:
            raise SwarmError(
                f"offline CLI fallback '{self.cli_bin} {' '.join(args)}' exited {proc.returncode}: {proc.stderr.strip()}"
            )
        try:
            parsed = json.loads(proc.stdout)
        except json.JSONDecodeError as exc:
            raise SwarmError(f"offline CLI fallback returned non-JSON: {exc}") from exc
        if isinstance(parsed, dict) and "ok" in parsed and "schema" in parsed:
            return parsed
        return {"ok": True, "schema": "swarm.cli-fallback/v1", "data": parsed}

    def openapi(self) -> dict[str, Any]:
        return self._request("GET", "/openapi.json")

    def env(self) -> dict[str, Any]:
        return self._request("GET", "/env", cli_fallback_args=["env", "--json"])

    def status(self) -> dict[str, Any]:
        return self._request("GET", "/status")

    def schedule(self) -> dict[str, Any]:
        return self._request("GET", "/schedule", cli_fallback_args=["schedule", "--json"])

    def workflows(self) -> dict[str, Any]:
        return self._request("GET", "/workflows", cli_fallback_args=["workflow", "list", "--json"])

    def run_workflow(self, workflow_id: str, execute: bool = False) -> dict[str, Any]:
        return self._request("POST", f"/workflows/{workflow_id}/run", body={"execute": bool(execute)})

    def stop(self) -> dict[str, Any]:
        return self._request("POST", "/stop")

    def resume(self) -> dict[str, Any]:
        return self._request("POST", "/resume")

    def events(self, max_events: int | None = None) -> Iterator[tuple[str, Any]]:
        """Stream SSE events from GET /events as (event_name, parsed_data) tuples."""
        url = f"{self.base_url}/events"
        req = urllib.request.Request(url, headers={"Accept": "text/event-stream"}, method="GET")
        try:
            resp = urllib.request.urlopen(req, timeout=self.timeout)
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise SwarmError(f"swarm-api SSE unreachable at {url}: {exc}") from exc

        count = 0
        event_name = "message"
        data_lines: list[str] = []
        with resp:
            for raw_line in resp:
                line = raw_line.decode("utf-8", errors="replace").rstrip("\r\n")
                if line == "":
                    if data_lines:
                        raw_data = "\n".join(data_lines)
                        try:
                            parsed = json.loads(raw_data)
                        except json.JSONDecodeError:
                            parsed = raw_data
                        yield (event_name, parsed)
                        count += 1
                        if max_events is not None and count >= max_events:
                            return
                    event_name = "message"
                    data_lines = []
                elif line.startswith("event:"):
                    event_name = line[6:].strip()
                elif line.startswith("data:"):
                    data_lines.append(line[5:].strip())
