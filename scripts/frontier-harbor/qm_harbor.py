"""QM on the frontier Harbor path (internal-task), with no Harbor import, so keyless tests can render it.

QM is a service, not a CLI: its one agent loop (Pi) runs inside QM core, which keeps its sessions in Postgres and runs every
shell, file and app tool through a sandbox backend. agents.py FrontierQm runs it beside the task like this:

  * Postgres and QM core (images built from harnesses/qm/Dockerfile at the pin, the Postgres image by digest) run as two
    containers on the VM that join the task container's network namespace (the egress sidecar's when Harbor runs one,
    which the task container shares), so core, Postgres and the task container reach each other on 127.0.0.1 and core
    reaches the metering proxy through the same blocklist as the task. Neither container is part of the task container:
    the verifier grades only the task container, and nothing of core's (its image, its environment, the per-trial token)
    is in it.
  * QM's local sandbox backend drives the docker CLI named by LOCAL_SANDBOX_DOCKER_BIN. qm-docker-shim.sh stands in for
    that CLI inside core: it answers QM's provisioning calls as if a sandbox container ran, and says the sandbox's daemon
    listens on 127.0.0.1:<daemon port>. QM's own exec daemon (agent.mjs from the pinned source, sha256 checked) runs in
    the task container on that port, as the task's user, with /root/workspace (QM's fixed workdir) linked to the task's
    working directory. So every execute, files and apps call QM makes lands in the task container.
  * One turn per trial: the task's instruction as a DM from one person, posted to core with qm-call.mjs.

Everything here is a pure rendering of that: core's environment, the admin calls, the turn, and the settings record.
"""

from __future__ import annotations

import json
import os
import re
import secrets
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit, urlunsplit

import frontier_settings as fs

HERE = fs.HERE
QM_DIR = fs.REPO / "harnesses/qm"
QM = json.loads((QM_DIR / "pin.json").read_text())
COMMIT = QM["commit"]


def images(commit: str) -> tuple[str, str]:
    """QM core's image and its src stage, as vm-run.sh tags them when it builds harnesses/qm/Dockerfile at commit."""
    return f"harness-eval/qm:{commit[:12]}", f"harness-eval/qm-src:{commit[:12]}"


IMAGE, SRC_IMAGE = images(COMMIT)
DAEMON_SOURCE = "/src/cli/templates/aws/microvm-agent/agent.mjs"
PORTS = {"postgres": 55432, "core": 58080, "daemon": 58081}
ORG = "harness-eval"
SCOPE = f"org:{ORG}"
ACTOR = "U1"
SANDBOX_SCOPE = f"personal:{ACTOR}"
CUSTOM_PROVIDERS = {"openrouter": "OpenRouter", "particle": "Particle"}
ORIGINS_LINE = "PRIVATE_NETWORK_ALLOWED_ORIGINS in core's environment lists the proxy's origin and nothing else, so QM accepts the custom provider's private-network base URL"
DAEMON_DIR = "/tmp/frontier-qm"
WORKDIR = "/root/workspace"
SHIM = HERE / "qm-docker-shim.sh"
CALL = HERE / "qm-call.mjs"
MOUNT = "/opt/he-qm"
LABEL = "harness-eval.frontier-qm"
# The jobs directory of the Harbor run that started a QM container (vm-run.sh's $run/jobs), so vm-run.sh's cleanup removes
# only its own run's containers.
JOBS_LABEL = "harness-eval.frontier-qm.jobs"
# psql's stderr when the server refuses a connection for want of a password: the only failure that shows the passwordless
# probe was refused rather than never reaching Postgres.
PG_AUTH_REFUSED = ("no password supplied", "password authentication failed")


def pg_auth_refused(stderr: str) -> bool:
    return any(m in stderr for m in PG_AUTH_REFUSED)
# core.env keys a Harbor cell drops: no QM budget (a budget that binds would stop a trial on QM's own spend estimate; the
# ledger lease is the cap), and the model, which each cell sets below.
DROPPED_CORE_ENV = ("BUDGET_USD_PER_WINDOW", "ORG_BUDGET_USD_PER_WINDOW", "BUDGET_WINDOW_MS", "PI_MODEL", "MODEL_PROVIDER")
# QM's own utility model per provider at the pin, its shipped default (auxiliaryModelFor, src/model/pi-models.ts and
# model-registry.ts auxiliary true). A custom provider has none, so its utility calls name the cell model.
HOUSEKEEPING = {"anthropic": ("claude-haiku-5-5", "claude-sonnet-5-5"), "openai": ("gpt-5.6-luna",)}
TITLE_SOURCE = "/src/src/agent/session-title-prompt.ts"
REGISTRY_SOURCE = "/src/src/model/model-registry.ts"
# Every command policy rule QM ships as the org floor is require_approval or deny (src/policy/command-policy.ts
# ORG_FLOOR_RULES: recursive rm, force push, drop or truncate table and curl piped to a shell need approval; mkfs and a fork
# bomb are denied). A headless turn has nobody to approve, so the first rm -r would end it pending_approval. A stored org
# policy replaces the floor; this one has no rules, as Claude Code runs bypassPermissions and Hermes --yolo.
COMMAND_POLICY = {"mode": "denylist", "rules": []}


def pin() -> dict[str, Any]:
    return fs.PIN["harnesses"]["qm"]


def route(model: str) -> dict[str, Any]:
    """How QM reaches the cell model: its built-in anthropic or openai provider, or a custom provider (protocol openai) on
    the proxy's OpenRouter route, with the model id QM's runtime names and its housekeeping model."""
    spec = fs.model_spec(model)
    if model not in pin()["models"]:
        raise ValueError(f"HE-QM-001 QM runs only {', '.join(pin()['models'])} on this path (scripts/frontier-harbor/pin.json harnesses.qm.models), not {model}")
    provider = spec["provider"]
    if provider in HOUSEKEEPING:
        return {"provider": provider, "pi_model": spec["name"], "housekeeping": [f"{provider}:{m}" for m in HOUSEKEEPING[provider]], "custom": None}
    if provider not in CUSTOM_PROVIDERS:
        raise ValueError(f"HE-QM-001 QM has no route for {provider} models on this path")
    custom = {"id": spec["name"], "name": spec["name"], "reasoning": True, "contextWindow": spec["context_window"], "maxTokens": spec["max_output_tokens"]}
    return {"provider": provider, "pi_model": f"custom/he-{provider}/{spec['name']}", "housekeeping": [], "custom": custom}


def housekeeping_models(model: str) -> list[str]:
    return list(route(model)["housekeeping"])


def title_models(source: str) -> list[str]:
    """The model ids QM's session-title code names (TITLE_MODEL_ID, DESCRIPTIVE_TITLE_MODEL_ID and the like) in
    src/agent/session-title-prompt.ts at a commit; agents.py checks each one the cell's provider serves is in the slot."""
    return re.findall(r'export const [A-Z_]*MODEL_ID = "([^"]+)"', source)


def registry_models(source: str) -> list[str]:
    """The model ids in QM's src/model/model-registry.ts at a commit: a built-in provider's cell model must be one of them,
    or QM refuses it at the first turn (gpt-6.2-sol is at 77024e79, not at the older 90e4ced7)."""
    return re.findall(r'^\s*id: "([^"]+)"', source, flags=re.M)


def title_model_provider(model_id: str) -> str | None:
    return "anthropic" if model_id.startswith("claude-") else "openai" if model_id.startswith("gpt-") else None


def shipped_core_env() -> dict[str, str]:
    """harnesses/qm/config/core.env as data, without the keys a Harbor cell drops."""
    out: dict[str, str] = {}
    for line in (QM_DIR / "config/core.env").read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        k, _, v = line.partition("=")
        if k not in DROPPED_CORE_ENV:
            out[k] = v
    return out


def core_env(model: str, url: str, token: str, secret: str, connector_key: str, pg_password: str) -> dict[str, str]:
    """QM core's whole environment for one trial. The token appears here only; agents.py writes it to a 0600 env file that
    docker reads, never to an argument, and the task container gets none of it."""
    r = route(model)
    if not url.rstrip("/").endswith("/" + r["provider"]):
        raise ValueError(f"a QM cell on {model} runs on the proxy's {r['provider']} route <proxy>/<slot>/{r['provider']}, not {url}")
    if len(secret) < 32:
        raise ValueError("CORE_SIGNING_SECRET must be at least 32 characters (QM core refuses to start otherwise)")
    env = {
        **shipped_core_env(),
        "DATABASE_URL": urlunsplit(("postgres", f"postgres:{pg_password}@127.0.0.1:{PORTS['postgres']}", "/qm", "", "")),
        "PORT": str(PORTS["core"]),
        "CORE_SIGNING_SECRET": secret,
        "CONNECTOR_SECRET_KEY": connector_key,
        "LOCAL_SANDBOX_DOCKER_BIN": f"{MOUNT}/docker",
        "LOCAL_SANDBOX_IMAGE": "harbor-task",
        "HE_QM_SANDBOX_PORT": str(PORTS["daemon"]),
        "HE_QM_SHIM_STATE": "/data/shim",
        "PI_MODEL": r["pi_model"],
    }
    if r["provider"] == "anthropic":
        env.update({"MODEL_PROVIDER": "anthropic", "ANTHROPIC_API_KEY": token, "ANTHROPIC_BASE_URL": url.rstrip("/")})
    elif r["provider"] == "openai":
        env.update({"MODEL_PROVIDER": "openai", "OPENAI_API_KEY": token, "OPENAI_BASE_URL": url.rstrip("/") + "/v1"})
    else:
        origin = urlsplit(url)
        env.update({"HE_QM_PROXY_TOKEN": token, "PRIVATE_NETWORK_ALLOWED_ORIGINS": f"{origin.scheme}://{origin.netloc}"})
    return env


def env_file(env: dict[str, str]) -> str:
    for k, v in env.items():
        if not re.fullmatch(r"[A-Z][A-Z0-9_]*", k) or "\n" in v:
            raise ValueError(f"core environment entry {k} cannot go in a docker env file")
    return "".join(f"{k}={v}\n" for k, v in env.items())


def admin_calls(model: str, url: str) -> list[dict[str, Any]]:
    """The admin calls before the turn, in order: the custom provider (OpenRouter cells only; its key is the placeholder
    qm-call.mjs fills from core's environment), the org runtime (the cell model at effort high, fast mode off), and the org
    command policy. The sandbox is created after these (sandbox_create)."""
    r = route(model)
    calls = []
    if r["custom"]:
        calls.append({"name": "custom_provider", "method": "PUT", "path": f"/v1/admin/custom-providers/he-{r['provider']}", "body": {
            "name": f"{CUSTOM_PROVIDERS[r['provider']]} through the metering proxy", "protocol": "openai", "baseUrl": url.rstrip("/") + "/v1",
            "models": [r["custom"]], "apiKey": "@HE_QM_PROXY_TOKEN@", "validate": False}})
    calls.append({"name": "runtime", "method": "PUT", "path": f"/v1/admin/scopes/{SCOPE}/runtime", "body": {"modelId": r["pi_model"], "effortLevel": fs.EFFORT, "fastMode": False}})
    calls.append({"name": "command_policy", "method": "PUT", "path": f"/v1/admin/scopes/{SCOPE}/command-policy", "body": COMMAND_POLICY})
    return calls


def sandbox_create(name: str = "task", scope: str = SANDBOX_SCOPE) -> dict[str, Any]:
    return {"method": "POST", "path": f"/v1/admin/sandboxes/{scope}", "body": {"action": "create", "backend": "local", "name": name}}


def sandbox_default(sandbox_id: str, scope: str = SANDBOX_SCOPE) -> dict[str, Any]:
    return {"method": "POST", "path": f"/v1/admin/sandboxes/{scope}", "body": {"action": "default", "sandboxId": sandbox_id}}


NODE_BIN = DAEMON_DIR + "/node"


def link_command() -> str:
    """As root in the task container: link QM's fixed workdir to the task's working directory. A real /root/workspace is
    left alone and stops the trial (HE-QM-002), since QM would then work outside the task's files."""
    return (f'mkdir -p /root && if [ -L {WORKDIR} ]; then rm {WORKDIR}; elif [ -e {WORKDIR} ]; then '
            f'echo "HE-QM-002 {WORKDIR} already exists in the task container" >&2; exit 1; fi; ln -s "$(pwd)" {WORKDIR}')


def daemon_command() -> str:
    """Start QM's exec daemon in the task container, detached, as the task's user. It runs on the node binary linked at
    NODE_BIN with the container's own PATH, so the commands it runs for QM see the task's environment, not nvm's."""
    port = PORTS["daemon"]
    probe = f"{NODE_BIN} -e 'fetch(\"http://127.0.0.1:{port}/health\").then(r => r.text()).then(t => {{ console.log(t); process.exit(0); }}, () => process.exit(1))'"
    return (
        f"AGENT_PORT={port} setsid nohup {NODE_BIN} {DAEMON_DIR}/agent.mjs > /logs/agent/qm-daemon.log 2>&1 < /dev/null & echo $! > {DAEMON_DIR}/pid; "
        f"for i in $(seq 50); do {probe} >/dev/null 2>&1 && break; sleep 0.2; done; "
        f'{probe} && echo "workdir $(pwd)" && echo "link $(readlink {WORKDIR})"'
    )


# The always-on-engineer week run (week.ts, internal-task): one QM per week-run, restarted for every ticket on the state the
# previous ticket left. Core and Postgres carry this label with the week-run's thread, so a container left from an
# earlier ticket shows up at the next restart.
WEEK_LABEL = "harness-eval.frontier-qm.week"
WEEK_NODE = "/opt/he-qm-node/bin/node"
WEEK_SHIM = HERE / "qm-docker-shim-week.sh"
# QM's local sandbox runs with --cap-drop=CAP_NET_RAW and refuses one that keeps it (src/sandbox/local-sandbox.ts at pin
# and main), so QM task containers drop CAP_NET_RAW (egress.py cap_drop) and agents.py records real HostConfig.CapDrop.
QM_CAP_DROP = ["CAP_NET_RAW"]
WEEK_CAP_DROP = QM_CAP_DROP


CAP_NET_RAW_BIT = 1 << 13


def _parse_cap_list(val: Any, field: str) -> list[str] | None:
    if val is None:
        return None
    if isinstance(val, list) and all(isinstance(c, str) and bool(c) for c in val):
        return val
    raise ValueError(f"unexpected {field} value: {type(val).__name__}")


def parse_task_cap_drop(raw: str) -> list[str] | None:
    """Parse docker inspect -f '{{json .HostConfig.CapDrop}}' output into None or a list of capability names."""
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError(f"invalid CapDrop JSON: {exc}") from exc
    return _parse_cap_list(parsed, "CapDrop")


def parse_task_cap_state(raw: str) -> tuple[list[str] | None, bool, list[str] | None]:
    """Parse '[{{json .HostConfig.CapDrop}},{{json .HostConfig.Privileged}},{{json .HostConfig.CapAdd}}]'."""
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError(f"invalid host capability state JSON: {exc}") from exc
    if not isinstance(parsed, list) or len(parsed) != 3 or not isinstance(parsed[1], bool):
        raise ValueError("unexpected host capability state shape")
    return _parse_cap_list(parsed[0], "CapDrop"), parsed[1], _parse_cap_list(parsed[2], "CapAdd")


def parse_cap_bnd(status_text: str) -> int:
    """Parse the CapBnd hex mask from /proc/self/status inside the task container."""
    m = re.search(r"^CapBnd:\s+([0-9a-fA-F]+)\s*$", status_text, flags=re.M)
    if not m:
        raise ValueError("CapBnd line missing from /proc/self/status")
    return int(m.group(1), 16)


def has_dropped_net_raw(cap_drop: list[str] | None) -> bool:
    """Return True when a capability list names NET_RAW (or ALL), matching yc-software/qm local-sandbox.ts."""
    if not cap_drop:
        return False
    return any(c.strip().upper().removeprefix("CAP_") in ("NET_RAW", "ALL") for c in cap_drop)


def net_raw_drop_problem(
    cap_drop: list[str] | None,
    privileged: bool,
    cap_add: list[str] | None,
    cap_bnd: int,
) -> str | None:
    """Return a refusal reason if the task container can still exercise CAP_NET_RAW, else None."""
    if privileged:
        return "HostConfig.Privileged is true"
    if has_dropped_net_raw(cap_add):
        return f"HostConfig.CapAdd re-adds NET_RAW ({cap_add!r})"
    if not has_dropped_net_raw(cap_drop):
        return f"HostConfig.CapDrop does not drop CAP_NET_RAW ({cap_drop!r})"
    if cap_bnd & CAP_NET_RAW_BIT:
        return f"task container CapBnd retains CAP_NET_RAW (0x{cap_bnd:016x})"
    return None
WEEK_DB_COUNTS = ("select string_agg(t || '=' || (xpath('/row/c/text()', query_to_xml('select count(*) as c from public.' || t, false, true, '')))[1]::text, ' ' order by t) "
                  "from unnest(array['sessions', 'items', 'runs', 'memory_facts']) as t where to_regclass('public.' || t) is not null")
# The DM scope a turn from actor U1 runs in. QM main keys a person's scope by a user id it derives from the actor
# (personUserId, src/directory/person-refs.ts: personal:<uuid> from 2026-11), where the pin used personal:U1, and a scope's
# default sandbox is looked up by that exact id. The week path asks QM's own code in the core container, and keeps
# personal:U1 when the commit has no such function.
WEEK_PERSON_JS = f'import("/app/src/directory/person-refs.ts").then((m) => console.log(m.personUserId("{ACTOR}")), () => process.exit(3))'


def week_sandbox_scope(node_out: str, code: int) -> str:
    uid = node_out.strip().splitlines()[-1] if code == 0 and node_out.strip() else ""
    return f"personal:{uid}" if re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", uid) else SANDBOX_SCOPE


WEEK_SECRETS = ("pg_password", "core_signing_secret", "connector_secret_key")
WEEK_MEMORY_POSTURE = {
    "conversation": "one DM thread for the whole week-run (TurnRequest conversation {kind: dm, threadRef: the week-run's thread}); each ticket is the next human-origin message in it, with the shared sentence, the feedback on the previous ticket and the ticket text, so QM's session holds every earlier ticket and reply as its own history (and compacts it as shipped)",
    "database": "Postgres's data folder is <week-run>/qm-state/pg on the host, bind-mounted for every ticket: sessions, runs, memory and the sandbox record carry over; on a rerun it is put back as it stood after the previous scored ticket, with work/ and home/",
    "core_data": "core's DATA_DIR /data is <week-run>/qm-state/data on the host, kept the same way",
    "memory_tool": "QM's shipped memory (the memory tool and per-turn capture after MEMORY_CAPTURE_QUIET_MS, shipped default) writes to that Postgres, so it carries over; the org embedder (embeddingModelId) is unset, as shipped, so no embedding model is called",
    "home": "/root is the persisted home folder, as in the other week cells; QM's workspace /root/workspace is a link to the repository (/work/<repo>) made again before every ticket",
    "secrets": "the Postgres password, CORE_SIGNING_SECRET and CONNECTOR_SECRET_KEY are made once per week-run into <week-run>/qm-state/secrets.json (0600, host only, never mounted into the task container) so the database opens again at every restart; the per-ticket proxy token still reaches core alone, through a 0600 env file deleted once core starts",
    "not_carried": "no gstack, no gbrain, no told line, no skills seed beyond QM's built-in ones, no MCP server or connector",
}


def week_ports_command() -> str:
    """In the task container, before QM starts: one 'busy <port>' line for each QM port something already listens on."""
    ports = " ".join(str(PORTS[k]) for k in ("postgres", "core", "daemon"))
    return f"bash -c 'for p in {ports}; do (exec 3<>/dev/tcp/127.0.0.1/$p) 2>/dev/null && echo busy $p; done; true'"


def week_busy(ports_out: str, leftovers: list[str]) -> list[str]:
    """Why QM cannot restart for this ticket: a QM port already taken in the task container, or a core or Postgres
    container of this week-run still there from an earlier ticket. Either is a harness error (HE-WEEK-011), counted
    against QM, not an infra error (crew rule, internal-task 2026-11-24)."""
    out = [f"port {ln.split()[1]} is already in use in the task container" for ln in ports_out.splitlines() if ln.startswith("busy ") and len(ln.split()) == 2]
    out += [f"container {c} of this week-run is still there from an earlier ticket" for c in leftovers if c]
    return out


def week_secrets(state: str) -> dict[str, str]:
    """The week-run's QM secrets: read from <state>/secrets.json, or made once (0600, created exclusively)."""
    path = Path(state) / "secrets.json"
    if path.exists():
        if path.stat().st_mode & 0o077:
            raise RuntimeError(f"HE-WEEK-005 {path} is readable by others; it must stay 0600")
        got = json.loads(path.read_text())
        if sorted(got) != sorted(WEEK_SECRETS) or not all(isinstance(v, str) and len(v) >= 32 for v in got.values()):
            raise RuntimeError(f"HE-WEEK-005 {path} does not hold the week-run's QM secrets")
        return got
    made = {"pg_password": secrets.token_hex(16), "core_signing_secret": secrets.token_hex(32), "connector_secret_key": secrets.token_hex(32)}
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(json.dumps(made) + "\n")
    return made


def turn_status(out: dict[str, Any] | None) -> dict[str, Any]:
    """What a turn's reply says: the HTTP status, QM's TurnResult status and refusal kind, and whether the turn finished
    (ok or silent). pending_approval, refused, failed and queued are not a finished turn."""
    body = (out or {}).get("body")
    body = body if isinstance(body, dict) else {}
    status = body.get("status")
    return {"http": (out or {}).get("http"), "status": status, "refusal_kind": body.get("refusalKind"),
            "reason": (body.get("reason") or "")[:500] or None, "finished": (out or {}).get("http") == 200 and status in ("ok", "silent")}


QM_SESSION_FILE = "qm-session.json"
# The authoritative per-turn audit capture is kept beside the trial's agent/ folder, never inside it: <trial>/agent is
# bind-mounted writable into the task container (/logs/agent), <trial>/qm-audit is evaluator-owned host storage.
QM_AUDIT_DIR = "qm-audit"
QM_AUDIT_REL = QM_AUDIT_DIR + "/" + QM_SESSION_FILE
QM_SESSION_LIMIT = 50000


def session_read_path(session_id: str, scope: str, limit: int = QM_SESSION_LIMIT) -> str:
    """Admin route to read a QM session's stored items for structured per-turn audit capture."""
    return f"/v1/admin/sessions/{quote(session_id, safe='')}?scope={quote(scope, safe='')}&limit={limit}"


def sessions_list_path(scope: str) -> str:
    """Admin route to list sessions in a scope (fallback when a timed-out turn returned no sessionId)."""
    return f"/v1/admin/sessions?scope={quote(scope, safe='')}"


def _session_matches_thread(session_obj: dict[str, Any], thread: str) -> bool:
    return (
        session_obj.get("threadRef") == thread
        or session_obj.get("thread_ref") == thread
        or session_obj.get("conversationKey") == f"dm:{thread}"
    )


def _session_declared_thread(body: dict[str, Any]) -> tuple[str | None, str | None]:
    meta = body.get("session") if isinstance(body.get("session"), dict) else body
    ref = meta.get("threadRef") or meta.get("thread_ref")
    conv = meta.get("conversationKey")
    return (str(ref) if isinstance(ref, str) and ref else None, str(conv) if isinstance(conv, str) and conv else None)


def _is_user_boundary_item(item: dict[str, Any]) -> bool:
    kind = str(item.get("kind") or item.get("type") or "").lower()
    role = str(item.get("role") or "").lower()
    return kind in ("usermessage", "user_message", "humanmessage", "human_message", "user") or role == "user"


def pick_session_id(
    list_response: dict[str, Any] | None,
    thread: str | None = None,
    *,
    preferred_session_id: str | None = None,
) -> str | None:
    """Extract the session id matching thread from GET /v1/admin/sessions.
    Never falls back to an unrelated session when thread is given."""
    if not isinstance(list_response, dict) or list_response.get("http") != 200:
        return None
    body = list_response.get("body")
    sessions = body if isinstance(body, list) else (body.get("sessions") if isinstance(body, dict) else None)
    if not isinstance(sessions, list):
        return None
    candidates = [s for s in sessions if isinstance(s, dict) and isinstance(s.get("id") or s.get("sessionId"), str)]
    if not candidates:
        return None
    if thread:
        matched = [s for s in candidates if _session_matches_thread(s, thread)]
        if not matched:
            return None
        if preferred_session_id:
            for s in matched:
                if str(s.get("id") or s.get("sessionId")) == preferred_session_id:
                    return preferred_session_id
        return str(matched[0].get("id") or matched[0].get("sessionId"))
    if preferred_session_id:
        for s in candidates:
            if str(s.get("id") or s.get("sessionId")) == preferred_session_id:
                return preferred_session_id
    if len(candidates) == 1:
        return str(candidates[0].get("id") or candidates[0].get("sessionId"))
    return None


def _item_seq(item: Any) -> int | None:
    if not isinstance(item, dict):
        return None
    raw = item.get("seq")
    if isinstance(raw, bool):
        return None
    if isinstance(raw, int):
        return raw
    if isinstance(raw, str) and raw.strip().isdigit():
        return int(raw.strip())
    return None


def _parse_json_obj(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        try:
            v = json.loads(raw)
            return v if isinstance(v, dict) else {}
        except json.JSONDecodeError:
            return {}
    return {}


def _extract_qm_tool_calls(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Pair QM ToolCall/ToolResult items (or legacy tool_call/tool_result entries) into structured audit records."""
    results: dict[str, dict[str, Any]] = {}
    calls: list[dict[str, Any]] = []
    for item in items:
        kind = item.get("kind") or item.get("type")
        if kind in ("ToolResult", "tool_result"):
            payload = item.get("body") if kind == "ToolResult" else item.get("payload")
            payload = payload if isinstance(payload, dict) else {}
            cid = item.get("callId") or payload.get("callId")
            if isinstance(cid, str) and cid:
                text = item.get("text") if kind == "ToolResult" else payload.get("result")
                results[cid] = {
                    "seq": _item_seq(item),
                    "is_error": bool(item.get("isError") if kind == "ToolResult" else payload.get("isError")),
                    "exit_code": payload.get("code") if isinstance(payload.get("code"), int) else None,
                    "result_text": text if isinstance(text, str) else None,
                }
        elif kind in ("ToolCall", "tool_call"):
            payload = item.get("body") if kind == "ToolCall" else item.get("payload")
            payload = payload if isinstance(payload, dict) else {}
            cid = str(item.get("callId") or payload.get("callId") or "")
            tool = str(item.get("tool") or payload.get("tool") or "")
            wire = payload.get("wire") if isinstance(payload.get("wire"), dict) else {}
            parsed = _parse_json_obj(wire.get("argumentsJson"))
            stored = {k: v for k, v in payload.items() if k not in ("callId", "tool", "wire", "step")}
            args = {**stored, **parsed}
            cmd = args.get("command") or args.get("cmd") or args.get("script")
            url = args.get("url") or args.get("uri")
            path = args.get("path") or args.get("file_path")
            calls.append({
                "seq": _item_seq(item),
                "call_id": cid or None,
                "tool": tool,
                "args": args,
                "command": " ".join(str(x) for x in cmd) if isinstance(cmd, list) else (cmd if isinstance(cmd, str) else None),
                "url": url if isinstance(url, str) else None,
                "path": path if isinstance(path, str) else None,
            })
    for c in calls:
        res = results.get(c["call_id"]) if c["call_id"] else None
        c["result_seq"] = res["seq"] if res else None
        c["exit_code"] = res["exit_code"] if res else None
        c["is_error"] = res["is_error"] if res else None
        c["result_text"] = res["result_text"] if res else None
    return calls


def session_high_water(session_response: dict[str, Any] | None) -> tuple[int | None, bool]:
    """Return (next_min_seq, ok) from a live pre-turn GET /v1/admin/sessions/<id> response.
    Returns (None, False) when the read failed or was truncated (hasMore=true) so callers fail closed."""
    if not isinstance(session_response, dict) or session_response.get("http") != 200:
        return None, False
    body = session_response.get("body")
    if not isinstance(body, dict):
        return None, False
    raw_items = body.get("items") if isinstance(body.get("items"), list) else (body.get("entries") if isinstance(body.get("entries"), list) else None)
    if raw_items is None or bool(body.get("hasMore")):
        return None, False
    seqs = [s for it in raw_items if (s := _item_seq(it)) is not None]
    return (max(seqs) + 1 if seqs else 0), True


TIMED_OUT_NOT_QUIESCENT = "timed_out_not_quiescent"
TURN_NOT_FINISHED = "turn_not_finished"


def write_new(path: str | Path, text: str) -> None:
    """Writes a file under /logs/agent afresh (the pattern of scripts/mcp-at-scale/agents_qm.py write_new). The agent's
    container can write that directory, so whatever it left at the path, a file or a symlink, is removed and never
    followed, and a path that reappears in between fails the write instead of truncating a host file."""
    path = Path(path)
    path.unlink(missing_ok=True)
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644), "w") as f:
        f.write(text)


def write_session_audit(trial_dir: str | Path, text: str) -> Path:
    """Writes the turn's audit capture to <trial>/qm-audit/qm-session.json (QM_AUDIT_REL) and returns its path. The
    folder is created 0700 on the host beside agent/, where the task container cannot write, and a symlink standing in
    for it is refused instead of followed."""
    audit_dir = Path(trial_dir) / QM_AUDIT_DIR
    if audit_dir.is_symlink():
        raise RuntimeError(f"HE-QM-003 {audit_dir} is a symlink; the QM audit capture is not written through it")
    audit_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(audit_dir, 0o700)
    path = audit_dir / QM_SESSION_FILE
    write_new(path, text)
    return path


def build_session_audit(
    session_response: dict[str, Any] | None,
    *,
    session_id: str | None,
    scope: str,
    thread: str | None,
    source_user_seq: int | None = None,
    min_seq: int | None = None,
    min_seq_live: bool = False,
    session_thread_verified: bool | None = None,
    turn_timed_out: bool = False,
    turn_finished: bool = True,
) -> dict[str, Any]:
    """Build the structured per-turn QM audit record saved as <trial>/qm-audit/qm-session.json (QM_AUDIT_REL).
    In multi-ticket week sessions, slices items starting at source_user_seq (or pre-turn min_seq) and verifies both
    thread identity and a current-ticket user/turn boundary so stale or unrelated slices fail closed.
    turn_timed_out: the harness gave up waiting for the turn while QM core was still running it, so the read is a
    mid-flight snapshot (tool calls may follow it before core stops). The record keeps the items for diagnosis and is
    marked partial and unverified (verification_error timed_out_not_quiescent, before any other error), so no audit
    takes it for the turn's complete capture.
    turn_finished: False when the turn's reply was not a finished turn (turn_status: anything but HTTP 200 with status
    ok or silent, so queued, pending_approval, refused, failed or no reply). Core may still be working on it or may
    never have run it, so the record is likewise partial and unverified (verification_error turn_not_finished)."""
    http = session_response.get("http") if isinstance(session_response, dict) else None
    body = session_response.get("body") if isinstance(session_response, dict) else None
    body = body if isinstance(body, dict) else {}
    raw_items = body.get("items") if isinstance(body.get("items"), list) else (body.get("entries") if isinstance(body.get("entries"), list) else None)
    has_more = bool(body.get("hasMore")) if raw_items is not None else False
    cutoff = source_user_seq if isinstance(source_user_seq, int) else (min_seq if isinstance(min_seq, int) else 0)
    all_seqs = [s for it in (raw_items or []) if (s := _item_seq(it)) is not None]
    last_seq = max(all_seqs) if all_seqs else None
    if raw_items is None:
        sliced: list[dict[str, Any]] | None = None
        calls: list[dict[str, Any]] = []
    else:
        sliced = [it for it in raw_items if isinstance(it, dict) and ((s := _item_seq(it)) is None or s >= cutoff)]
        calls = _extract_qm_tool_calls(sliced)
    verification_error: str | None = None
    if http != 200:
        verification_error = f"non-200 admin session read ({http})"
    elif has_more:
        verification_error = "session read truncated (hasMore=true)"
    elif sliced is None:
        verification_error = "missing session items"
    else:
        meta_ref, meta_conv = _session_declared_thread(body)
        if thread:
            if (meta_ref is not None and meta_ref != thread) or (meta_conv is not None and meta_conv != f"dm:{thread}"):
                verification_error = f"session thread mismatch (expected {thread}, got ref={meta_ref!r} conv={meta_conv!r})"
            elif session_thread_verified is False and meta_ref != thread and meta_conv != f"dm:{thread}":
                verification_error = "session thread identity not verified"
        if verification_error is None:
            if isinstance(source_user_seq, int) and not isinstance(source_user_seq, bool):
                matched = [it for it in sliced if _item_seq(it) == source_user_seq]
                if not matched:
                    verification_error = f"source_user_seq {source_user_seq} absent from session slice"
                elif not any(_is_user_boundary_item(it) for it in matched):
                    verification_error = f"source_user_seq {source_user_seq} is not a user boundary item"
                elif min_seq_live and isinstance(min_seq, int) and not isinstance(min_seq, bool) and source_user_seq < min_seq:
                    verification_error = f"source_user_seq {source_user_seq} precedes live pre-turn high-water mark {min_seq}"
            else:
                if not min_seq_live or not isinstance(min_seq, int):
                    verification_error = "missing source_user_seq without live pre-turn high-water mark"
                elif not sliced or not any(_is_user_boundary_item(it) and (s := _item_seq(it)) is not None and s >= min_seq for it in sliced):
                    verification_error = "no current-ticket user boundary item found after live pre-turn high-water mark"
    if turn_timed_out:
        verification_error = TIMED_OUT_NOT_QUIESCENT + (f"; {verification_error}" if verification_error else "")
    elif not turn_finished:
        verification_error = TURN_NOT_FINISHED + (f"; {verification_error}" if verification_error else "")
    verified = verification_error is None
    return {
        "schema": "qm-turn-audit/1",
        "session_id": session_id,
        "scope": scope,
        "thread": thread,
        "source_user_seq": source_user_seq,
        "min_seq": min_seq,
        "min_seq_live": bool(min_seq_live),
        "cutoff_seq": cutoff,
        "http": http,
        "has_more": has_more,
        "verified": verified,
        **({"verification_error": verification_error} if verification_error else {}),
        **({"partial": True, "turn_timed_out": True} if turn_timed_out else {"partial": True, "turn_finished": False} if not turn_finished else {}),
        "total_items": len(raw_items) if raw_items is not None else 0,
        "last_seq": last_seq,
        "items": sliced,
        "tool_calls": calls,
    }


def redact(text: str, secrets: list[str]) -> str:
    for s in secrets:
        if s:
            text = text.replace(s, "<redacted>")
    return text


def settings_fields(model: str, version: str | None = None) -> dict[str, Any]:
    """The harness_settings.json fields of a QM cell beyond the shared ones (frontier_settings._record)."""
    r = route(model)
    spec = fs.model_spec(model)
    hp = fs.harness_pin("qm", version)
    commit = hp["commit"]
    image = images(commit)[0]
    daemon_sha = hp["daemon_sha256"]
    cw, mo = spec["context_window"], spec["max_output_tokens"]
    custom = r["custom"] is not None
    return {
        "context_window": {"value": cw, "set_by": f"the custom provider's model contextWindow {cw}" if custom else "QM's own registry row for the model (src/model/model-registry.ts at the pin)"},
        "max_output_tokens": {"value": mo, "set_by": f"the custom provider's model maxTokens {mo}, sent by pi-ai as max_completion_tokens (a custom model without it defaults to 8,192)" if custom else "QM's registry row maxTokens, sent by pi-ai as max_tokens (Anthropic) or max_output_tokens (OpenAI Responses)"},
        "compaction": {"threshold": "QM's shipped compaction (src/agent/context-compaction.ts and compactHistory in src/agent/agent-run.ts at the pin)", "set_by": "shipped default"},
        "tools": {"hosted_web_search": "none: QM's agent loop declares no web search or fetch tool at the pin (seen keyless: execute, skills, files, apps, memory, history, background, subagents, sandbox, attach, finish_silently, withdraw_approval, goal, runtime, context); its connectors are an org setting, unset here",
                  "disabled": [], "enabled": "every tool QM's Pi loop declares at the pin; no MCP server, no connector"},
        "effort": {"requested": fs.EFFORT, "setting": f"org runtime effortLevel {fs.EFFORT} (PUT /v1/admin/scopes/{SCOPE}/runtime), which applyTurnEffort turns into Pi's thinking level {fs.EFFORT}: "
                   + ("adaptive thinking plus output_config.effort high on Anthropic" if r["provider"] == "anthropic" else "reasoning {effort: high} on the Responses API" if r["provider"] == "openai" else "top-level reasoning_effort high on Chat Completions (pi-ai's openai-completions treats the proxy URL as a plain OpenAI-compatible endpoint, not OpenRouter)")
                   + "; QM's shipped default is low on Anthropic and auto (medium) elsewhere"},
        "housekeeping_model": {"model": (r["housekeeping"] or [model])[0], "models": r["housekeeping"] or [model], "note": ("harness housekeeping, shipped default, metered and never scored: QM's auxiliary model for the provider takes the utility calls (auxiliaryModelFor, src/model/pi-models.ts)"
                               + (", and Claude Sonnet 5.5 writes session titles (DESCRIPTIVE_TITLE_MODEL_ID at the pin; TITLE_MODEL_ID for every title on QM main from 2026-11; src/agent/session-title-prompt.ts)" if r["provider"] == "anthropic" else "")
                               if r["housekeeping"] else "a custom provider has no auxiliary model in QM, so its utility calls name the cell model (shipped behaviour, src/model/pi-models.ts); QM's Claude title model has no Anthropic key in this cell, so no call goes to it (QM main from 2026-11 then titles on the cell model)")},
        **({"reasoning_replay": {"field": "reasoning_details", "verdict": "replays", "how": "QM's vendored pi-ai (@earendil-works/pi-ai 0.82.0-qm.3, openai-completions) keeps the reasoning_details the endpoint streams with each assistant message and sends them back on that message in every later request, the tool-call turn included; seen keyless, the Gemini signature entry still keyed to its unchanged call id. Seen accepted live: OpenRouter's Gemini endpoint (pinned to Google AI Studio) answered HTTP 200 to every replayed tool-call turn carrying them (install-check-qm-smoke.json)", "checked": "keyless, install-check-qm.json (qm-carbon replay_verdict): the real QM core at the pin, through broker.ts and the metering proxy to a fake upstream that answers shell tool calls with a Gemini thought signature in reasoning_details and checks it on each replayed tool-call turn; then one metered trial, install-check-qm-smoke.json"}} if custom and r["provider"] == "openrouter" else {}),
        "qm": {
            "commit": commit, "image": image, "pi_model": r["pi_model"], "provider_route": "custom provider he-" + r["provider"] + " (protocol openai)" if custom else "QM's built-in " + r["provider"] + " provider",
            "topology": "Postgres and QM core as two containers on the VM in the task container's network namespace; QM's exec daemon (agent.mjs, sha256 " + daemon_sha[:12] + "...) in the task container on 127.0.0.1:" + str(PORTS["daemon"]) + "; qm-docker-shim.sh as core's docker CLI",
            "ports": PORTS, "org": ORG, "actor": ACTOR, "security_posture": shipped_core_env().get("HARNESS_SECURITY_POSTURE"), "command_policy": COMMAND_POLICY,
        },
        "differences_from_pin": [
            "runs through agents.py FrontierQm on Harbor (core and Postgres beside the task container, QM's sandbox replaced by the task container through its own exec daemon), not harnesses/qm/compose.yaml and adapter.sh",
            "QM's workdir /root/workspace is a link to the task's working directory, and provisioning adds QM's credential links under /root (.aws, .netrc, .config/gh and the rest of src/credentials/resident-paths.ts, into /tmp/agent-creds) in the task container",
            "Node " + str(pin()["node_major"]) + " installed through nvm in the task container for QM's daemon only; the daemon runs with the container's own PATH",
            f"org runtime effort {fs.EFFORT} (QM ships low on Anthropic, medium elsewhere)",
            "org command policy with no rules in place of QM's floor (which needs approval for recursive rm, force push, drop or truncate table and curl piped to a shell, so a headless turn would stop at the first one)",
            "no QM budget (core.env's BUDGET_USD_PER_WINDOW and ORG_BUDGET_USD_PER_WINDOW of 5 dropped); the ledger lease caps spend",
            "one turn: the task's instruction as one DM; no world-MCP server, no directory push, no skills seed beyond QM's built-in ones",
            "QM's refusal fallback to claude-opus-5 has no route: the proxy slot allows only the cell model and its housekeeping models",
        ] + ([ORIGINS_LINE] if custom else []) + (["Carbon through a QM custom provider on the proxy's OpenRouter route, where the proxy pins Google AI Studio's standard endpoint; QM's native OpenRouter provider is not used (it reads its model list live from openrouter.ai)"] if r["provider"] == "openrouter" else [])
        + (["particle-1 through a QM custom provider (protocol openai) on the proxy's Particle route; QM has no built-in Particle provider"] if r["provider"] == "particle" else []),
    }

