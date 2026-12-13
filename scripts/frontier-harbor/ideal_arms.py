"""Ideal Harness v2 composable arms for FrontierPi (scripts/ideal-harness/ on Harbor 0.24.0).

A cell's `ideal` block is:
  { "arm": "plain" | "stop-gate" | "mem-review" | "ideal-full",
    "folding_budget"?: int (default 120000),
    "stop_gate_model"?: "provider:model" (defaults to cell model when stop-gate is on),
    "stop_gate_effort"?: "low" | "medium" | "high" (default "high"),
    "stop_gate_max_reminds"?: int 0..5 (default 2) }

- plain: untouched Pi 1.5.0 — zero extension files uploaded, zero -e flag, zero ideal env vars.
- stop-gate (+G): clean-room agent_before_settle --stop-gate (high effort, max 2 reminds; supports cross-family
  supervision such as anthropic:claude-opus-5-5 supervising google:gemini-4-neon through the same trial proxy slot).
- mem-review (+M+R): --memory-notes + --lean-review (git-free pre-finish diff check + compact notes continuity).
- ideal-full (+F+M+R+G): compaction-only append-only --folding (120k default budget + #65 min-savings floor) +
  --memory-notes + --lean-review + --stop-gate.

Non-plain arms upload the pinned files from scripts/ideal-harness/ into /opt/ideal-harness/ as root, verify every
file's sha256 as the agent before launch (HE-IDEAL-002), and write deterministic exposure events to
/logs/agent/ideal-exposure.jsonl. Plain arms verify /opt/ideal-harness is absent.
"""
from __future__ import annotations

import base64
import hashlib
import json
import re
import shlex
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
SRC_DIR = REPO / "scripts" / "ideal-harness"
ARMS = ("plain", "stop-gate", "mem-review", "ideal-full")
HOSTS = ("pi",)
EFFORTS = ("low", "medium", "high")
ROOT = "/opt/ideal-harness"
EXPOSURE_LOG = "/logs/agent/ideal-exposure.jsonl"
DEFAULT_FOLDING_BUDGET = 120_000
DEFAULT_STOP_GATE_EFFORT = "high"
DEFAULT_STOP_GATE_MAX_REMINDS = 2
MODEL_RE = re.compile(r"^[a-z0-9_-]+:[A-Za-z0-9._:/-]+$")

EXTENSION_FILES = (
    "extension.ts",
    "types.ts",
    "exposure.ts",
    "layers/folding.ts",
    "layers/gskills.ts",
    "layers/memory-notes.ts",
    "layers/lean-review.ts",
    "layers/stop-gate.ts",
)

ARM_FLAGS: dict[str, dict[str, bool]] = {
    "plain": {"folding": False, "gskills": False, "memoryNotes": False, "leanReview": False, "stopGate": False},
    "stop-gate": {"folding": False, "gskills": False, "memoryNotes": False, "leanReview": False, "stopGate": True},
    "mem-review": {"folding": False, "gskills": False, "memoryNotes": True, "leanReview": True, "stopGate": False},
    "ideal-full": {"folding": True, "gskills": False, "memoryNotes": True, "leanReview": True, "stopGate": True},
}

ALLOWED_KEYS = frozenset({"arm", "folding_budget", "stop_gate_model", "stop_gate_effort", "stop_gate_max_reminds"})
STOP_GATE_PROVIDERS = frozenset({"anthropic", "google", "openai"})


class IdealRefused(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(f"{code} {message}")
        self.code = code


def resolve(harness: str, ideal: dict[str, Any], model: str) -> dict[str, Any]:
    """Validate and normalize a cell's ideal block against the harness and cell model."""
    if harness not in HOSTS:
        raise IdealRefused("HE-IDEAL-001", f"ideal harness arms run on {', '.join(HOSTS)}, not {harness}")
    if not isinstance(ideal, dict) or "arm" not in ideal or not set(ideal).issubset(ALLOWED_KEYS):
        raise IdealRefused("HE-IDEAL-001", f"ideal block has invalid keys: {ideal!r}")
    arm = ideal["arm"]
    if arm not in ARMS:
        raise IdealRefused("HE-IDEAL-001", f"ideal arm {arm!r} is not one of {', '.join(ARMS)}")
    flags = dict(ARM_FLAGS[arm])
    if arm == "plain" and set(ideal) != {"arm"}:
        raise IdealRefused("HE-IDEAL-001", f"plain ideal arm takes no extra options, got {sorted(set(ideal) - {'arm'})}")

    folding_budget = ideal.get("folding_budget", DEFAULT_FOLDING_BUDGET)
    if not isinstance(folding_budget, int) or isinstance(folding_budget, bool) or folding_budget < 1000:
        raise IdealRefused("HE-IDEAL-001", f"folding_budget must be an integer >= 1000, not {folding_budget!r}")

    stop_gate_effort = ideal.get("stop_gate_effort", DEFAULT_STOP_GATE_EFFORT)
    if stop_gate_effort not in EFFORTS:
        raise IdealRefused("HE-IDEAL-001", f"stop_gate_effort must be one of {', '.join(EFFORTS)}, not {stop_gate_effort!r}")

    stop_gate_max_reminds = ideal.get("stop_gate_max_reminds", DEFAULT_STOP_GATE_MAX_REMINDS)
    if (
        not isinstance(stop_gate_max_reminds, int)
        or isinstance(stop_gate_max_reminds, bool)
        or stop_gate_max_reminds < 0
        or stop_gate_max_reminds > 5
    ):
        raise IdealRefused("HE-IDEAL-001", f"stop_gate_max_reminds must be an integer 0..5, not {stop_gate_max_reminds!r}")

    raw_sg_model = ideal.get("stop_gate_model")
    if raw_sg_model is not None:
        if not flags["stopGate"]:
            raise IdealRefused("HE-IDEAL-001", f"arm {arm!r} has stop-gate off and cannot set stop_gate_model")
        if not isinstance(raw_sg_model, str) or not MODEL_RE.fullmatch(raw_sg_model):
            raise IdealRefused("HE-IDEAL-001", f"stop_gate_model must be provider:model, not {raw_sg_model!r}")
        stop_gate_model: str | None = raw_sg_model
    else:
        stop_gate_model = model if flags["stopGate"] else None
    if stop_gate_model is not None:
        sg_provider = stop_gate_model.split(":", 1)[0]
        if sg_provider not in STOP_GATE_PROVIDERS:
            raise IdealRefused(
                "HE-IDEAL-001",
                f"stop_gate_model provider {sg_provider!r} is unsupported (supported: {', '.join(sorted(STOP_GATE_PROVIDERS))})",
            )

    if "folding_budget" in ideal and not flags["folding"]:
        raise IdealRefused("HE-IDEAL-001", f"arm {arm!r} has folding off and cannot set folding_budget")
    if ("stop_gate_effort" in ideal or "stop_gate_max_reminds" in ideal) and not flags["stopGate"]:
        raise IdealRefused("HE-IDEAL-001", f"arm {arm!r} has stop-gate off and cannot set stop-gate options")

    return {
        "arm": arm,
        "flags": flags,
        "folding_budget": folding_budget if flags["folding"] else None,
        "stop_gate_model": stop_gate_model,
        "stop_gate_effort": stop_gate_effort if flags["stopGate"] else None,
        "stop_gate_max_reminds": stop_gate_max_reminds if flags["stopGate"] else None,
    }


def slot_extra_models(resolved: dict[str, Any] | None, model: str) -> list[str]:
    """Extra proxy-authorized models needed by this ideal arm (cross-family stop-gate observer)."""
    if resolved is None or not resolved["flags"]["stopGate"]:
        return []
    sg = resolved.get("stop_gate_model")
    return [sg] if sg and sg != model else []


def files(resolved: dict[str, Any]) -> list[dict[str, Any]]:
    """Extension files to install under /opt/ideal-harness inside the task container (empty for plain)."""
    if resolved["arm"] == "plain":
        return []
    out: list[dict[str, Any]] = []
    for rel in EXTENSION_FILES:
        body = (SRC_DIR / rel).read_bytes()
        path = f"{ROOT}/{rel}"
        q = shlex.quote(path)
        out.append({
            "path": path,
            "sha256": hashlib.sha256(body).hexdigest(),
            "bytes": len(body),
            "command": (
                f'mkdir -p "$(dirname {q})" && '
                f"printf %s {base64.b64encode(body).decode()} | base64 -d > {q} && chmod 644 {q}"
            ),
        })
    return out


def cli_flags(resolved: dict[str, Any] | None) -> str:
    """Pi 1.5.0 CLI flags to insert before '--' (empty for plain)."""
    if resolved is None or resolved["arm"] == "plain":
        return ""
    f = resolved["flags"]
    parts = ["-e", shlex.quote(f"{ROOT}/extension.ts")]
    if f["folding"]:
        parts.append("--folding")
    if f["gskills"]:
        parts.append("--gskills")
    if f["memoryNotes"]:
        parts.append("--memory-notes")
    if f["leanReview"]:
        parts.append("--lean-review")
    if f["stopGate"]:
        parts.append("--stop-gate")
        if resolved["stop_gate_model"]:
            parts.extend(["--stop-gate-model", shlex.quote(resolved["stop_gate_model"])])
        if resolved["stop_gate_effort"]:
            parts.extend(["--stop-gate-effort", shlex.quote(resolved["stop_gate_effort"])])
        if resolved["stop_gate_max_reminds"] is not None:
            parts.extend(["--stop-gate-max-reminds", str(resolved["stop_gate_max_reminds"])])
    return " ".join(parts)


def _stop_gate_budget(model: str) -> tuple[int, int]:
    sg_low = model.lower()
    if sg_low.startswith("google:") and "gemini-4" in sg_low:
        return (24_576, 420_000 if "gemini-4-neon" in sg_low else 300_000)
    return (8_000, 90_000)


def container_env(
    resolved: dict[str, Any] | None,
    proxy_slot_base_url: str,
    token: str,
    session_id: str,
) -> dict[str, str]:
    """Container environment variables for the Ideal Harness extension (empty for plain)."""
    if resolved is None or resolved["arm"] == "plain":
        return {}
    f = resolved["flags"]
    cfg: dict[str, Any] = {
        "sessionId": session_id,
        "exposureLogPath": EXPOSURE_LOG,
        "observePassiveNotes": True,
        "flags": f,
    }
    if f["folding"]:
        cfg["folding"] = {
            "budgetTokens": resolved["folding_budget"],
            "compactionOnly": True,
            "triggerRatio": 0.60,
            "targetRatio": 0.40,
            "keepSteps": 2,
            "minChars": 600,
            "unfoldCap": 12_000,
            "cueAt": 0.85,
            "overheadTokens": 1_800,
            "minSavingsTokens": 2_000,
            "minSavingsRatio": 0.25,
            "minHysteresisTokens": 4_000,
        }
    if f["stopGate"]:
        sg_max_tokens, sg_timeout_ms = _stop_gate_budget(str(resolved["stop_gate_model"] or ""))
        cfg["stopGate"] = {
            "model": resolved["stop_gate_model"],
            "effort": resolved["stop_gate_effort"],
            "maxReminds": resolved["stop_gate_max_reminds"],
            "maxTokens": sg_max_tokens,
            "timeoutMs": sg_timeout_ms,
            "proxyBaseUrl": proxy_slot_base_url.rstrip("/"),
            "apiKeyEnvVar": "HE_STOP_GATE_API_KEY",
            "maxTranscriptChars": 36_000,
        }
    env: dict[str, str] = {"HE_IDEAL_HARNESS_CONFIG": json.dumps(cfg, separators=(",", ":"))}
    if f["stopGate"]:
        env["HE_STOP_GATE_API_KEY"] = token
    return env


def launch_check(resolved: dict[str, Any]) -> dict[str, str]:
    """Fail-closed container integrity check before Pi starts (clean absence for plain; sha256 verify for active arms)."""
    if resolved["arm"] == "plain":
        return {
            "name": f"plain ideal arm has no {ROOT} installed",
            "command": f"test ! -e {shlex.quote(ROOT)} && echo ok || echo present",
            "expect": "ok",
        }
    checks = " && ".join(
        f'test "$(sha256sum {shlex.quote(f["path"])} | cut -d" " -f1)" = {shlex.quote(f["sha256"])}'
        for f in files(resolved)
    )
    return {
        "name": f"ideal arm {resolved['arm']} extension files match sha256 under {ROOT}",
        "command": f"({checks}) && echo ok || echo mismatch",
        "expect": "ok",
    }


def record(resolved: dict[str, Any] | None) -> dict[str, Any] | None:
    """What harness_settings.json records about the ideal arm (never any token)."""
    if resolved is None:
        return None
    out: dict[str, Any] = {
        "arm": resolved["arm"],
        "flags": resolved["flags"],
        "exposure_log": None if resolved["arm"] == "plain" else EXPOSURE_LOG,
        "cli_flags": cli_flags(resolved),
    }
    if resolved["folding_budget"] is not None:
        out["folding_budget"] = resolved["folding_budget"]
    if resolved["stop_gate_model"] is not None:
        sg_max_tokens, sg_timeout_ms = _stop_gate_budget(str(resolved["stop_gate_model"]))
        out["stop_gate"] = {
            "model": resolved["stop_gate_model"],
            "effort": resolved["stop_gate_effort"],
            "max_reminds": resolved["stop_gate_max_reminds"],
            "max_tokens": sg_max_tokens,
            "timeout_ms": sg_timeout_ms,
        }
    if resolved["arm"] != "plain":
        out["files"] = [{k: f[k] for k in ("path", "sha256", "bytes")} for f in files(resolved)]
    return out
