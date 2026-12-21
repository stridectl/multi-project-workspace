"""Cached, fail-closed S-2 wrapper around ``swarm state-context --json``.

The authoritative resolution and verification live in the Node resolver. This
module only invokes it, validates the payload shape, and caches bounded reads.
"""

from __future__ import annotations

import json
import os
import subprocess
import time
from dataclasses import dataclass
from typing import Any, Mapping

DEFAULT_TTL_SECONDS = 60.0
CACHEABLE_OPERATIONS = frozenset({"diagnostic", "read-state"})
OPERATIONS = frozenset({"diagnostic", "read-state", "read-sensitive", "mutate"})
AUTHORITY_STATES = frozenset({"none", "candidate", "identified", "verified"})
SEVERITIES = frozenset({"info", "warning", "error"})
REQUIRED_FIELDS = (
    "schemaVersion",
    "operation",
    "root",
    "layout",
    "generation",
    "source",
    "aliasUsed",
    "provenance",
    "diagnostics",
    "authority",
    "paths",
    "legacy",
    "canProceed",
    "requiredAction",
)
_FINGERPRINT_FIXED_KEYS = ("HOME", "PATH")


class StateContextError(RuntimeError):
    """Stable-code failure from the state-context wrapper."""

    def __init__(self, code: str, detail: str = "") -> None:
        super().__init__(code if not detail else f"{code}: {detail}")
        self.code = code
        self.detail = detail


@dataclass(frozen=True)
class StateContext:
    payload: Mapping[str, Any]
    fetched_at: float

    @property
    def root(self) -> str:
        return str(self.payload["root"])

    @property
    def layout(self) -> str | None:
        return self.payload["layout"]

    @property
    def generation(self) -> int | None:
        return self.payload["generation"]

    @property
    def source(self) -> str:
        return str(self.payload["source"])

    @property
    def can_proceed(self) -> bool:
        return self.payload["canProceed"] is True

    @property
    def authority_state(self) -> str:
        return str(self.payload["authority"].get("state"))

    def path(self, name: str) -> str:
        paths = self.payload["paths"]
        if name not in paths:
            raise StateContextError("state_context_field_unknown", name)
        value = paths[name]
        if not isinstance(value, str) or any(ch in value for ch in "\0\r\n"):
            raise StateContextError("state_context_value_invalid", name)
        return value


_CACHE: dict[tuple[Any, ...], tuple[float, StateContext]] = {}


def _binary(env: Mapping[str, str]) -> str:
    return env.get("SWARM_BIN") or "swarm"


def _fingerprint(env: Mapping[str, str]) -> tuple[tuple[str, str | None], ...]:
    keys = sorted(
        key for key in env if key.startswith("SWARM_") or key in _FINGERPRINT_FIXED_KEYS
    )
    return tuple((key, env.get(key)) for key in keys)


def _ttl_seconds(env: Mapping[str, str]) -> float:
    raw = env.get("SWARM_STATE_CONTEXT_TTL_SECONDS")
    if raw is None:
        return DEFAULT_TTL_SECONDS
    try:
        value = float(raw)
    except (TypeError, ValueError) as exc:
        raise StateContextError("state_context_ttl_invalid", str(raw)) from exc
    if value < 0:
        raise StateContextError("state_context_ttl_invalid", str(raw))
    return value


def _validate(payload: Any) -> Mapping[str, Any]:
    if not isinstance(payload, dict):
        raise StateContextError("state_context_payload_invalid")
    missing = [field for field in REQUIRED_FIELDS if field not in payload]
    if missing:
        raise StateContextError("state_context_payload_missing", ",".join(missing))
    # state-context/v1: the envelope version is mandatory and must match exactly.
    if payload["schemaVersion"] != 1:
        raise StateContextError("state_context_schema_version_invalid", str(payload["schemaVersion"]))
    # layout/generation may be null while the resolver reports an unresolved
    # state; non-null values must still be contract-valid.
    if payload["layout"] not in ("canonical", "legacy", None):
        raise StateContextError("state_context_layout_invalid")
    generation = payload["generation"]
    if generation is not None and (
        isinstance(generation, bool) or not isinstance(generation, int) or generation < 0
    ):
        raise StateContextError("state_context_generation_invalid")
    for field in ("paths", "authority", "provenance", "legacy"):
        if not isinstance(payload[field], dict):
            raise StateContextError("state_context_payload_invalid", field)
    authority = payload["authority"]
    if authority.get("state") not in AUTHORITY_STATES:
        raise StateContextError("state_context_authority_state_invalid", str(authority.get("state")))
    if not isinstance(payload["diagnostics"], list):
        raise StateContextError("state_context_payload_invalid", "diagnostics")
    for index, item in enumerate(payload["diagnostics"]):
        if not isinstance(item, dict) or item.get("severity") not in SEVERITIES:
            raise StateContextError("state_context_diagnostic_invalid", str(index))
    return payload


def _invoke(env: Mapping[str, str], operation: str) -> Mapping[str, Any]:
    verify = "authorize" if operation in ("read-sensitive", "mutate") else "identify"
    argv = [_binary(env), "state-context", "--json", "--operation", operation, "--verify", verify]
    try:
        proc = subprocess.run(
            argv,
            capture_output=True,
            text=True,
            env=dict(env),
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise StateContextError("state_context_unavailable", str(exc)) from exc
    if proc.returncode != 0:
        raise StateContextError("state_context_failed", (proc.stderr or "").strip()[:200])
    try:
        payload = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise StateContextError("state_context_invalid_json") from exc
    return _validate(payload)


def state_context(
    env: Mapping[str, str] | None = None,
    *,
    operation: str = "read-state",
    refresh: bool = False,
    now: float | None = None,
) -> StateContext:
    """Return a validated context, caching bounded read operations only."""
    if operation not in OPERATIONS:
        raise StateContextError("state_context_operation_invalid", operation)
    env = dict(os.environ if env is None else env)
    if env.get("SWARM_STATE_CONTEXT_REFRESH") == "1":
        refresh = True
    clock = time.monotonic() if now is None else now
    ttl = _ttl_seconds(env)
    key = (_binary(env), _fingerprint(env), operation)
    cached = _CACHE.get(key)
    if (
        cached is not None
        and not refresh
        and operation in CACHEABLE_OPERATIONS
        and clock - cached[0] <= ttl
    ):
        return cached[1]
    payload = _invoke(env, operation)
    context = StateContext(payload=payload, fetched_at=clock)
    if operation in CACHEABLE_OPERATIONS and not refresh:
        _CACHE[key] = (clock, context)
    else:
        _CACHE.pop(key, None)
    return context


def state_path(name: str, env: Mapping[str, str] | None = None, **kwargs: Any) -> str:
    return state_context(env, **kwargs).path(name)


def clear_cache() -> None:
    _CACHE.clear()
