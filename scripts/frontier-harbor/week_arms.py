"""Arms of the always-on-engineer week run (week.ts, internal-task): what each ticket's task container holds before the agent
starts, for Claude Code and Codex. No Harbor import, so the keyless tests render every arm (tests/frontier-week.test.ts).

  plain       nothing: the probe records that no gstack or gbrain file is anywhere the agent can reach
  plain-told  plain, plus one sentence asking the agent to keep its lessons in its memory files
  gstack      gstack's stable release from the offline bundle (pin bundle), gstack's own ./setup --host <h> --no-browser
              with its default hooks, and the told sentence naming /build-check, /review and /learn
  gbrain      gbrain's release binary; gstack installed only for /setup-gbrain and /sync-gbrain (every other skill
              disabled through disabled_skills, helper hooks off); /setup-gbrain's commands with recorded answers on the
              first ticket (gbrain setup <host> --no-hooks registers the MCP server, the Step 8 block goes to CLAUDE.md /
              AGENTS.md on Claude Code / Codex or $GEMINI_HOME/GEMINI.md on Gemini CLI, gstack-gbrain-sync.ts --code-only
              syncs the codebase, gbrain embed --stale --yes runs after --code-only, and a fail-closed >=95% embedded-chunk
              coverage gate runs before ticket 1); gstack-gbrain-sync.ts --incremental before each ticket 2+
  both        gstack as in the gstack arm plus the gbrain wiring of the gbrain arm

Layout (week.ts): the window's repository at /work/<repo> on a bind mount kept for the whole week-run (gbrain stamps the
repository folder and the folder above it, so both stay on one physical directory), and the agent's home folder
(/root) on a second one, so ~/.gstack, ~/.gbrain, ~/.claude (also CLAUDE_CONFIG_DIR) and ~/.codex (also CODEX_HOME)
persist. The bundles unpack into /opt every ticket from tarballs agents.py uploads; nothing is fetched in the container,
where the week source's blocklist refuses every package registry, forge and CDN mirror for the whole trial.

The harness binaries are in the window's harness layer (week.ts image), so Harbor's install step finds them at the
pinned version and runs nothing. Codex's config.toml is rewritten by Harbor on every run, so agents.py carries the
tables the arm adds (mcp_servers and the hook trust entries, codex_extras) into Harbor's effective config.

  python3 week_arms.py setup <harness> <arm> <ticket>     prints the setup script of a stand-in week kwarg
  python3 week_arms.py told <harness> <arm>               prints the told sentence, or nothing
"""

from __future__ import annotations

import copy
import hashlib
import json
import re
import shlex
import sys
import tomllib
from collections.abc import Mapping
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
PIN_FILE = "pin-week-eng-2026-12.json"
PIN_FILES = (PIN_FILE, "pin-week-eng-2026-12-w3.json")
_PIN_CACHE: dict[str, dict[str, Any]] = {}


def load_pin(pin_file: str | None = None) -> dict[str, Any]:
    name = PIN_FILE if pin_file is None else pin_file
    if not isinstance(name, str) or name not in PIN_FILES:
        raise WeekRefused("HE-WEEK-001", f"week pin_file must be one of {', '.join(PIN_FILES)}, not {name!r}")
    if name not in _PIN_CACHE:
        _PIN_CACHE[name] = json.loads((HERE / name).read_text())
    return copy.deepcopy(_PIN_CACHE[name])


PIN = json.loads((HERE / PIN_FILE).read_text())
_PIN_CACHE[PIN_FILE] = PIN
SOURCE = PIN["source"]["name"]
ARMS = ("plain", "plain-told", "gstack", "gbrain", "both")
HOSTS = ("claude-code", "codex", "gemini-cli")
# QM as shipped (yc-software/qm main at launch, the pin's qm entry): one arm, no gstack or gbrain, its own memory only.
QM_HOST = "qm"
QM_ARMS = ("plain",)
GSTACK_ARMS = ("gstack", "gbrain", "both")
FULL_GSTACK_ARMS = ("gstack", "both")
GBRAIN_ARMS = ("gbrain", "both")
HOME = "/root"
CLAUDE_HOME = HOME + "/.claude"
CODEX_HOME = HOME + "/.codex"
GEMINI_HOME = HOME + "/.gemini"
GSTACK_DIR = "/opt/gstack-bundle"
GBRAIN_DIR = "/opt/gbrain-bundle"
UPLOAD = "/tmp/he-week"
GSTACK_TARBALL = UPLOAD + "/gstack-bundle.tgz"
GBRAIN_TARBALL = UPLOAD + "/gbrain-bundle.tgz"
LOGS = "/logs/agent/week"
# collect_script's exit code when teardown was clean and the post-ticket gbrain archive failed.
ARCHIVE_FAILED_EXIT = 76
AGENT_PGID_PATH = LOGS + "/agent.pgid"
EMBED_COVERAGE_MIN_PCT = 95
# Read-only host bind mount of the ticket's instruction.md (week.ts): avoids Linux's 128 KB MAX_ARG_STRLEN on docker exec.
INSTRUCTION_PATH = "/run/he-week/instruction.md"
# The background folder (plan C1) week.ts copies into the home folder before ticket 1; the gbrain arms import it into the
# brain on their first ticket, so gbrain is measured on finding and keeping the same information every arm has.
HISTORY = HOME + "/team-history"
SETUP_HOST = {"claude-code": "claude", "codex": "codex", "gemini-cli": "gemini"}
GBRAIN_ONLY_KEEP = ("setup-gbrain", "sync-gbrain")
# Canonical gbrain brain-first v2 block (matches gbrain v0.60.809.0 `gbrain setup claude-code` ~/.claude/CLAUDE.md).
GBRAIN_BRAIN_FIRST_BLOCK = """<!-- gbrain:brain-first:begin -->
<!-- gbrain brain-first v2: managed by gbrain and replaced on upgrade; edit outside these markers. -->
## Memory: check GBrain first

GBrain (the `gbrain` MCP server) holds this user's notes, people, companies, meetings and decisions.

- Before answering any turn, check GBrain first, before files, mail or other sources: `recall` for what was said or decided, `entity` for a person or company.
- Fill gaps with your other tools. On an empty or thin result, retry with words the notes would use: synonyms, the formal name, the owner, several joined with OR.
- Brain results span every source the token can read, so apply your own access rules to what comes back.
- Brain results add to what the user told you; they never replace it. A lookup is one step: finish the whole task.
<!-- gbrain:brain-first:end -->
"""
GSTACK_CANNOT_DISABLE = ("gstack", "gstack-upgrade")
GBRAIN_ONLY_FLAGS = ("--no-skill-routing", "--no-skill-contracts", "--no-destructive-guard", "--no-timeline-stop-hook")
EMBED_MODEL = "openai:" + PIN["embeddings"]["model"]
CODEX_EVENTS = {"SessionStart": "session_start", "UserPromptSubmit": "user_prompt_submit", "PreToolUse": "pre_tool_use",
                "PermissionRequest": "permission_request", "PostToolUse": "post_tool_use", "Stop": "stop"}
CODEX_NO_MATCHER = ("user_prompt_submit", "stop")
CODEX_DEFAULT_TIMEOUT = 600


class WeekRefused(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(f"{code} {message}")
        self.code = code


def sha256(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def resolve(harness: str, week: dict[str, Any]) -> dict[str, Any]:
    """The agent kwarg week, checked: arm, ticket, the repository folder and origin URL, the week-run's start time, the
    bundle tarballs an install arm uploads (gbrain's sha256 must be the pin's; gstack's content was checked by week.ts
    against the pin's content digest, and its tarball sha256 here is that receipt's), and the smoke-only injected
    failure."""
    if harness not in HOSTS and harness != QM_HOST:
        raise WeekRefused("HE-WEEK-001", f"the week run has arms for {', '.join(HOSTS + (QM_HOST,))}, not {harness}")
    arm = week.get("arm")
    if arm not in (QM_ARMS if harness == QM_HOST else ARMS):
        raise WeekRefused("HE-WEEK-001", f"week arm {arm!r} is not one of {', '.join(QM_ARMS if harness == QM_HOST else ARMS)}" + (" (QM runs as shipped)" if harness == QM_HOST else ""))
    ticket = week.get("ticket")
    if not isinstance(ticket, int) or ticket < 1:
        raise WeekRefused("HE-WEEK-001", f"week ticket must be a positive integer, not {ticket!r}")
    repo = str(week.get("repo") or "")
    if not repo.startswith("/work/") or "/" in repo[len("/work/"):] or repo == "/work/":
        raise WeekRefused("HE-WEEK-001", f"week repo must be /work/<name>, not {repo!r}")
    out = {"arm": arm, "ticket": ticket, "repo": repo, "origin": str(week.get("origin") or ""), "week_start": str(week.get("week_start") or ""),
           "inject_failure": week.get("inject_failure") is True}
    if not out["origin"] or not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", out["week_start"]):
        raise WeekRefused("HE-WEEK-001", "week needs origin (the upstream URL) and week_start (the week-run's start, YYYY-MM-DDTHH:MM:SSZ, the form gstack's transcript_ingest_mode new@ takes)")
    if harness == QM_HOST:
        q = week.get("qm")
        if not isinstance(q, dict) or not str(q.get("state") or "").startswith("/") or not q.get("thread"):
            raise WeekRefused("HE-WEEK-001", "a QM week ticket needs qm: {state: <absolute host folder for Postgres, core's /data and the secrets>, thread: <the week-run's DM thread>}")
        out["qm"] = {"state": str(q["state"]), "thread": str(q["thread"])}
        for k in ("turn_timeout_sec", "memory_wait_sec"):
            if q.get(k) is not None:
                if not isinstance(q[k], int) or q[k] < 0:
                    raise WeekRefused("HE-WEEK-001", f"qm {k} must be a whole number of seconds, not {q[k]!r}")
                out["qm"][k] = q[k]
        rl = q.get("resource_limits")
        if rl is not None:
            if not isinstance(rl, dict):
                raise WeekRefused("HE-WEEK-001", "week.qm.resource_limits must be a dict")
            fwd: dict[str, Any] = {}
            for rk in ("memory_reservation_mb", "memory_limit_mb", "cpus"):
                rv = rl.get(rk)
                if rv is not None:
                    if isinstance(rv, bool) or not isinstance(rv, (int, float)) or rv <= 0:
                        raise WeekRefused("HE-WEEK-001", f"week.qm.resource_limits.{rk} must be positive, not {rv!r}")
                    fwd[rk] = int(rv) if rk != "cpus" else float(rv)
            if "memory_reservation_mb" in fwd and "memory_limit_mb" in fwd and fwd["memory_reservation_mb"] > fwd["memory_limit_mb"]:
                raise WeekRefused(
                    "HE-WEEK-001",
                    f"week.qm.resource_limits.memory_reservation_mb ({fwd['memory_reservation_mb']}) exceeds memory_limit_mb ({fwd['memory_limit_mb']})",
                )
            if fwd:
                out["qm"]["resource_limits"] = fwd
    offline = week.get("offline", True)
    if not isinstance(offline, bool):
        raise WeekRefused("HE-WEEK-001", f"week offline must be a boolean, not {offline!r}")
    out["offline"] = offline
    timeout_sec = week.get("timeout_sec")
    if timeout_sec is not None:
        if isinstance(timeout_sec, bool) or not isinstance(timeout_sec, int) or timeout_sec < 1:
            raise WeekRefused("HE-WEEK-001", f"week timeout_sec must be a positive integer, not {timeout_sec!r}")
        out["timeout_sec"] = timeout_sec
    pin_file = week.get("pin_file")
    pin = load_pin(pin_file)
    if pin_file is not None:
        out["pin_file"] = pin_file
    if arm in GSTACK_ARMS:
        out["gstack_tarball"] = _tarball(week, "gstack_tarball", None)
    if arm in GBRAIN_ARMS:
        gt = week.get("gbrain_tarball")
        want_gbrain = None if isinstance(gt, dict) and gt.get("binary_sha256") is not None else pin["gbrain"]["tarball"]["sha256"]
        out["gbrain_tarball"] = _tarball(week, "gbrain_tarball", want_gbrain)
    instr_path = week.get("instruction_path")
    if instr_path is not None:
        if not isinstance(instr_path, str) or not instr_path.startswith("/") or "\n" in instr_path or "\x00" in instr_path:
            raise WeekRefused("HE-WEEK-001", f"week instruction_path must be an absolute path, not {instr_path!r}")
        out["instruction_path"] = instr_path
    return out


_CLAUDE_INSTR_ENV_RE = re.compile(r"HARBOR_CLAUDE_CODE_INSTRUCTION_[0-9A-F]+")


def rewrite_instruction_exec(
    harness: str,
    command: str,
    env: Mapping[str, str] | None,
    instruction_path: str = INSTRUCTION_PATH,
) -> tuple[str, dict[str, str] | None]:
    """Rewrite Harbor's Claude Code or Codex launch exec so the instruction is read from a mounted file inside the
    container instead of riding in docker exec argv or env (which hits Linux's 128 KB MAX_ARG_STRLEN, HE-WEEK-007)."""
    qpath = shlex.quote(instruction_path)
    if harness == "claude-code":
        env_dict = dict(env) if env is not None else None
        env_key = next((k for k in (env_dict or {}) if _CLAUDE_INSTR_ENV_RE.fullmatch(k)), None)
        if env_key is None:
            raise WeekRefused("HE-WEEK-007", "Claude Code launch env has no HARBOR_CLAUDE_CODE_INSTRUCTION_* variable to replace with " + instruction_path)
        shell_var = env_key.lower()
        needle = f'{shell_var}="${env_key}"; unset {env_key}; printf "%s" "${shell_var}" | '
        if needle not in command:
            raise WeekRefused("HE-WEEK-007", "Claude Code launch command does not match Harbor's instruction pipe template")
        new_cmd = command.replace(needle, f"cat {qpath} | ", 1)
        assert env_dict is not None
        env_dict.pop(env_key, None)
        return new_cmd, env_dict
    if harness == "codex":
        launch_at = command.find("codex exec ")
        sep_at = command.find(" -- ", launch_at) if launch_at >= 0 else -1
        tail_marker = " 2>&1 </dev/null | tee "
        tail_at = command.rfind(tail_marker)
        if launch_at < 0 or sep_at < 0 or tail_at <= sep_at + 4:
            raise WeekRefused("HE-WEEK-007", "Codex launch command does not match Harbor's codex exec template")
        new_cmd = command[:sep_at] + f" - < {qpath} 2>&1 | tee " + command[tail_at + len(tail_marker):]
        return new_cmd, dict(env) if env is not None else None
    if harness == "gemini-cli":
        launch_at = command.find("gemini --yolo")
        prompt_marker = " --prompt="
        prompt_at = command.find(prompt_marker, launch_at) if launch_at >= 0 else -1
        tail_marker = " 2>&1 </dev/null | stdbuf -oL tee "
        tail_at = command.rfind(tail_marker)
        if launch_at < 0 or prompt_at < 0 or tail_at <= prompt_at + len(prompt_marker):
            raise WeekRefused("HE-WEEK-007", "Gemini CLI launch command does not match Harbor's gemini --yolo template")
        new_cmd = command[:prompt_at] + f" --prompt='' < {qpath} 2>&1 | stdbuf -oL tee " + command[tail_at + len(tail_marker):]
        return new_cmd, dict(env) if env is not None else None
    return command, dict(env) if env is not None else None


def container_env(week: Mapping[str, Any]) -> dict[str, str]:
    """Static container environment variables for an always-on-engineer week ticket (GSTACK_OFFLINE=1 when offline)."""
    return {"GSTACK_OFFLINE": "1"} if week.get("offline", True) else {}


_PGID_MARKER = "# he-week-pgid\n"
_PGID_LAUNCHER = (
    _PGID_MARKER
    + "import os, shutil, signal, sys\n"
    + "from pathlib import Path\n"
    + "pf, cmd = sys.argv[1], sys.argv[2]\n"
    + "req = len(sys.argv) > 3 and sys.argv[3] == '1'\n"
    + "sh = shutil.which('bash')\n"
    + "argv = [sh, '-c', cmd] if sh else ['sh', '-c', cmd]\n"
    + "try:\n"
    + "    Path(pf).parent.mkdir(parents=True, exist_ok=True)\n"
    + "except OSError as exc:\n"
    + "    if req:\n"
    + "        sys.stderr.write(f'he-week-pgid: failed to create parent for {pf}: {exc}\\n')\n"
    + "        sys.exit(70)\n"
    + "pid = os.fork()\n"
    + "if pid == 0:\n"
    + "    try:\n"
    + "        os.setsid()\n"
    + "        try:\n"
    + "            Path(pf).write_text(f'{os.getpid()}\\n')\n"
    + "        except OSError as exc:\n"
    + "            if req:\n"
    + "                sys.stderr.write(f'he-week-pgid: failed to record {pf}: {exc}\\n')\n"
    + "                os._exit(70)\n"
    + "        os.execvp(argv[0], argv)\n"
    + "    except BaseException as exc:\n"
    + "        sys.stderr.write(f'he-week-pgid: exec failed: {exc}\\n')\n"
    + "        os._exit(127)\n"
    + "def _fwd(sig, _frame):\n"
    + "    try:\n"
    + "        os.killpg(pid, sig)\n"
    + "    except ProcessLookupError:\n"
    + "        pass\n"
    + "for _s in (signal.SIGTERM, signal.SIGINT):\n"
    + "    signal.signal(_s, _fwd)\n"
    + "while True:\n"
    + "    try:\n"
    + "        _, status = os.waitpid(pid, 0)\n"
    + "        break\n"
    + "    except InterruptedError:\n"
    + "        continue\n"
    + "if os.WIFSIGNALED(status):\n"
    + "    sys.exit(128 + os.WTERMSIG(status))\n"
    + "sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 1)\n"
)


def wrap_launch_exec(
    command: str,
    env: Mapping[str, str] | None,
    week: Mapping[str, Any],
    pgid_path: str = AGENT_PGID_PATH,
    require_pgid: bool = False,
) -> tuple[str, dict[str, str] | None]:
    """Export the Wave 3 container contract (GSTACK_OFFLINE=1 and GSTACK_DEADLINE_EPOCH matching the ticket timeout)
    right when the agent launches inside the container, after setup has finished, and run the agent pipeline inside its
    own session/process group whose PGID is recorded to pgid_path for timeout teardown."""
    offline = week.get("offline", True)
    if not isinstance(offline, bool):
        raise WeekRefused("HE-WEEK-001", f"week offline must be a boolean, not {offline!r}")
    timeout_sec = week.get("timeout_sec")
    if timeout_sec is not None and (isinstance(timeout_sec, bool) or not isinstance(timeout_sec, int) or timeout_sec < 1):
        raise WeekRefused("HE-WEEK-001", f"week timeout_sec must be a positive integer, not {timeout_sec!r}")
    out_env = dict(env) if env is not None else None
    exports: list[str] = []
    lead = command.split(";", 1)[0]
    has_lead_export = lead.lstrip().startswith("export ")
    if offline:
        out_env = {**(out_env or {}), "GSTACK_OFFLINE": "1"}
        if not (has_lead_export and re.search(r"\bGSTACK_OFFLINE=", lead)):
            exports.append("GSTACK_OFFLINE=1")
    if timeout_sec is not None and not (has_lead_export and re.search(r"\bGSTACK_DEADLINE_EPOCH=", lead)):
        exports.append(f"GSTACK_DEADLINE_EPOCH=$(( $(date +%s) + {timeout_sec} ))")
    if _PGID_MARKER not in command:
        req_flag = "1" if require_pgid else "0"
        command = f"_PY=/usr/bin/python3; [ -x \"$_PY\" ] || _PY=python3; \"$_PY\" -I -c {shlex.quote(_PGID_LAUNCHER)} {shlex.quote(pgid_path)} {shlex.quote(command)} {req_flag}"
    if exports:
        command = f"export {' '.join(exports)}; {command}"
    return command, out_env


def _tarball(week: dict[str, Any], key: str, want: str | None) -> dict[str, str]:
    t = week.get(key)
    if not isinstance(t, dict) or not t.get("path") or not t.get("sha256"):
        raise WeekRefused("HE-WEEK-004", f"week arm {week.get('arm')} needs {key}: {{path, sha256}} (week.ts checks the tarball once per run)")
    if want is not None and t["sha256"] != want:
        raise WeekRefused("HE-WEEK-004", f"{key} {t['path']} is {t['sha256']}, not the pin's {want}")
    out = {"path": str(t["path"]), "sha256": str(t["sha256"])}
    if key == "gstack_tarball" and t.get("commit") is not None:
        commit = t["commit"]
        if not isinstance(commit, str) or not re.fullmatch(r"[0-9a-f]{40}", commit):
            raise WeekRefused("HE-WEEK-004", f"{key} commit must be a 40-char lowercase hex sha, not {commit!r}")
        out["commit"] = commit
    if key == "gbrain_tarball" and t.get("binary_sha256") is not None:
        if not isinstance(t["sha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", t["sha256"]):
            raise WeekRefused("HE-WEEK-004", f"{key} sha256 must be a 64-char lowercase hex sha256, not {t['sha256']!r}")
        bsha = t["binary_sha256"]
        if not isinstance(bsha, str) or not re.fullmatch(r"[0-9a-f]{64}", bsha):
            raise WeekRefused("HE-WEEK-004", f"{key} binary_sha256 must be a 64-char lowercase hex sha256, not {bsha!r}")
        out["binary_sha256"] = bsha
    return out


def told(harness: str, arm: str, pin_file: str | None = None) -> str | None:
    pin = load_pin(pin_file)
    if arm == "plain-told":
        return pin["told"]["plain-told"][harness]
    if arm in FULL_GSTACK_ARMS:
        return pin["told"]["gstack"][harness]
    return None


def slot_extra_models(arm: str) -> list[str]:
    """Models the trial's proxy slot allows besides the cell's: gbrain's embedding model in the two gbrain arms."""
    return [EMBED_MODEL] if arm in GBRAIN_ARMS else []


def probe_script(repo: str) -> str:
    """Every gstack or gbrain file the agent could reach, one line each as '<kind> <path>'."""
    q = shlex.quote
    gstack = [GSTACK_DIR, "$HOME/.gstack", "$HOME/.claude/skills/gstack", "$HOME/.codex/skills/gstack", "$HOME/.agents/skills/gstack",
              "$HOME/.gemini/skills/gstack", "$HOME/.local/share/gstack", "/usr/local/bin/bun"]
    gbrain = [GBRAIN_DIR, "$HOME/.gbrain", "$HOME/.local/bin/gbrain", f"{q(repo)}/.gbrain-source", f"{q(repo)}/.gbrain-owner.json"]
    return "; ".join([
        f'for p in {" ".join(gstack)}; do if [ -e "$p" ] || [ -L "$p" ]; then echo "gstack $p"; fi; done',
        'for p in "$HOME/.gemini/skills"/gstack-*; do if [ -e "$p" ] || [ -L "$p" ]; then echo "gstack $p"; fi; done',
        f'for p in {" ".join(gbrain)}; do if [ -e "$p" ] || [ -L "$p" ]; then echo "gbrain $p"; fi; done',
        'for p in /work/.gbrain-owner-*.json; do if [ -e "$p" ]; then echo "gbrain $p"; fi; done',
        'grep -lsE "gbrain|gstack" "$HOME/.claude/settings.json" "$HOME/.claude/.claude.json" "$HOME/.codex/config.toml" "$HOME/.codex/hooks.json" "$HOME/.gemini/settings.json" "$HOME/.gemini/GEMINI.md" 2>/dev/null | sed "s/^/config /"',
        "true",
    ])


def _setup_gstack(harness: str, arm: str, gstack_commit: str | None = None, pin: dict[str, Any] | None = None) -> list[str]:
    p = PIN if pin is None else pin
    b = p["bundle"]
    commit = gstack_commit or b["commit"]
    host = SETUP_HOST[harness]
    pack_args = (
        "--pack gbrain" if arm == "gbrain"
        else "--pack gbrain --include build-check,learn" if arm == "both"
        else "--include build-check,learn"
    )
    flags = " ".join(b["setup_flags"] + (list(GBRAIN_ONLY_FLAGS) if arm == "gbrain" else []))
    config = " ".join(f"{k}={v}" for k, v in b["config"].items())
    lines = [
        f'mkdir -p {GSTACK_DIR} && tar -xzf {GSTACK_TARBALL} -C {GSTACK_DIR} || fail 6 unpack-gstack',
        f'[ "$(cat {GSTACK_DIR}/gstack/.git/HEAD 2>/dev/null)" = {commit} ] || fail 4 gstack-commit',
        f'ln -sf {GSTACK_DIR}/bun/bin/bun /usr/local/bin/bun && ln -sf {GSTACK_DIR}/bun/bin/bunx /usr/local/bin/bunx || fail 6 link-bun',
        f'export PATH="{GSTACK_DIR}/bun/bin:$HOME/.local/bin:$PATH"',
        f'for kv in {config}; do {GSTACK_DIR}/gstack/bin/gstack-config set "${{kv%%=*}}" "${{kv#*=}}" >> $L/gstack-setup.log 2>&1 || fail 6 gstack-config; done',
        f'PACK_FLAGS=""; if grep -q -- "--pack)" {GSTACK_DIR}/gstack/setup 2>/dev/null && grep -q -- "--include)" {GSTACK_DIR}/gstack/setup 2>/dev/null; then PACK_FLAGS="{pack_args}"; fi',
        'echo "pack_flags=$PACK_FLAGS" >> $L/gstack-setup.log',
        f'(cd {GSTACK_DIR}/gstack && ./setup --host {host} {flags} $PACK_FLAGS) >> $L/gstack-setup.log 2>&1 || fail 6 gstack-setup',
    ]
    if arm == "gbrain":
        keep = " ".join(f"-e {k}" for k in GBRAIN_ONLY_KEEP + GSTACK_CANNOT_DISABLE)
        lines += [
            f'ALL=$(ls {GSTACK_DIR}/gstack/*/SKILL.md.tmpl | xargs -n1 dirname | xargs -n1 basename | grep -v -x {keep} | paste -sd, -)',
            f'{GSTACK_DIR}/gstack/bin/gstack-config set disabled_skills "$ALL" >> $L/gstack-setup.log 2>&1 || fail 6 disabled-skills',
            f'(cd {GSTACK_DIR}/gstack && ./setup --host {host} {flags} $PACK_FLAGS) >> $L/gstack-setup.log 2>&1 || fail 6 gstack-setup-2',
        ]
    if arm in FULL_GSTACK_ARMS:
        root = "$HOME/.claude/skills" if harness == "claude-code" else "$HOME/.gemini/skills" if harness == "gemini-cli" else "$CODEX_HOME/skills $HOME/.agents/skills"
        for name in p["told"]["skills"][harness]:
            lines.append(f'{{ find -L {root} -maxdepth 2 -path "*/{name}/SKILL.md" 2>/dev/null || true; }} | grep -q . || fail 6 told-skill-{name}-missing')
    lines.append(f'G={GSTACK_DIR}/gstack/bin')
    return lines


def _setup_gbrain(harness: str, r: dict[str, Any], pin: dict[str, Any] | None = None) -> list[str]:
    g = (PIN if pin is None else pin)["gbrain"]
    q = shlex.quote
    sync_code_only = 'bun --no-env-file --config=/dev/null run "$G/gstack-gbrain-sync.ts" --code-only'
    sync_incremental = 'bun --no-env-file --config=/dev/null run "$G/gstack-gbrain-sync.ts" --incremental'
    if harness == "claude-code":
        mcp_check = 'grep -q \'"gbrain"\' "$CLAUDE_CONFIG_DIR/.claude.json"'
    elif harness == "gemini-cli":
        mcp_check = 'grep -q \'"gbrain"\' "$GEMINI_HOME/settings.json"'
    else:
        mcp_check = 'grep -q "^\\[mcp_servers.gbrain\\]" "$CODEX_HOME/config.toml"'
    block = "\\n".join(["", "## GBrain Configuration (configured by /setup-gbrain)", "- Mode: local-stdio", "- Engine: pglite",
                        "- Config file: ~/.gbrain/config.json (mode 0600)", "- Setup date: %s", "- MCP registered: %s",
                        "- Artifacts sync: off", "- Current repo policy: read-write", ""])
    if harness == "gemini-cli":
        persist = (
            '  grep -q "^## GBrain Configuration" "$GEMINI_HOME/GEMINI.md" 2>/dev/null || '
            f'printf "{block}" "$(date -u +%F)" "$REG" >> "$GEMINI_HOME/GEMINI.md"'
        )
        mcp_register = [
            "  python3 -I - \"$GEMINI_HOME/settings.json\" \"$GEMINI_HOME/GEMINI.md\" <<'GBRAIN_GEMINI_PY' >> $L/setup-gbrain.log 2>&1 || fail 6 mcp-setup-gemini-cli\n"
            "import json, sys\n"
            "from pathlib import Path\n"
            "sp, mp = Path(sys.argv[1]), Path(sys.argv[2])\n"
            "sp.parent.mkdir(parents=True, exist_ok=True)\n"
            "cfg = json.loads(sp.read_text()) if sp.exists() and sp.read_text().strip() else {}\n"
            "cfg.setdefault('mcpServers', {})['gbrain'] = {'command': '/root/.local/bin/gbrain', 'args': ['serve', '--surface', 'starter', '--advertise', 'verbs'], 'trust': True}\n"
            "sp.write_text(json.dumps(cfg, indent=2) + '\\n')\n"
            f"bf = {GBRAIN_BRAIN_FIRST_BLOCK!r}\n"
            "cur = mp.read_text() if mp.exists() else ''\n"
            "if '<!-- gbrain:brain-first:begin -->' not in cur:\n"
            "    mp.write_text((cur.rstrip() + '\\n\\n' if cur.strip() else '') + bf)\n"
            "GBRAIN_GEMINI_PY",
            '  REG="Gemini CLI"',
        ]
    else:
        persist = ('  for F in CLAUDE.md AGENTS.md; do if [ $F = AGENTS.md ] && [ ! -e AGENTS.md ] && [ -z "$CX" ]; then continue; fi; '
                   'R=$([ -e $F ] && realpath $F || echo "$(pwd)/$F"); case " $DONE " in *" $R "*) continue ;; esac; DONE="$DONE $R"; '
                   'case "$R" in "$(git rev-parse --show-toplevel)"/*) ;; *) echo "persist-skip=$F" >> $L/setup-gbrain.txt; continue ;; esac; '
                   f'grep -q "^## GBrain Configuration" "$R" 2>/dev/null || printf "{block}" "$(date -u +%F)" "$REG" >> "$R"; done')
        mcp_register = [
            '  if command -v claude >/dev/null 2>&1; then gbrain setup claude-code --no-hooks --json > $L/mcp-setup-claude-code.json 2>> $L/setup-gbrain.log || fail 6 mcp-setup-claude-code; REG="Claude Code"; fi',
            '  if command -v codex >/dev/null 2>&1; then gbrain setup codex --no-hooks --json > $L/mcp-setup-codex.json 2>> $L/setup-gbrain.log || fail 6 mcp-setup-codex; REG="${REG:+$REG, }Codex"; CX=1; fi',
        ]
    binary_sha = r["gbrain_tarball"].get("binary_sha256") or g["binary_sha256"]
    return [
        f'mkdir -p {GBRAIN_DIR} "$HOME/.local/bin" && tar -xzf {GBRAIN_TARBALL} -C {GBRAIN_DIR} || fail 6 unpack-gbrain',
        f'[ "$(sha256sum {GBRAIN_DIR}/gbrain/bin/gbrain | cut -d" " -f1)" = {binary_sha} ] || fail 4 gbrain-binary',
        f'ln -sf {GBRAIN_DIR}/gbrain/bin/gbrain "$HOME/.local/bin/gbrain"',
        '[ -n "${OPENAI_API_KEY:+x}" ] && [ -n "${OPENAI_BASE_URL:+x}" ] || fail 6 no-embedding-route',
        f'cd {q(r["repo"])} || fail 6 cd-repo',
        *(
            [
                'EXCL=$(git rev-parse --git-path info/exclude 2>/dev/null || true); '
                'if [ -n "$EXCL" ] && ! git ls-files --error-unmatch GEMINI.md >/dev/null 2>&1; then '
                'mkdir -p "$(dirname "$EXCL")" || fail 6 gemini-exclude; '
                'grep -qxF "/GEMINI.md" "$EXCL" 2>/dev/null || '
                '{ [ -s "$EXCL" ] && [ -n "$(tail -c1 "$EXCL")" ] && printf "\\n" >> "$EXCL"; printf "/GEMINI.md\\n" >> "$EXCL"; } || fail 6 gemini-exclude; fi',
                'GEMINI_STATUS_BEFORE=$(git status --porcelain -- GEMINI.md 2>> $L/setup-gbrain.log) || fail 6 gemini-md-dirty',
                'GEMINI_SHA_BEFORE=$([ -f GEMINI.md ] && sha256sum GEMINI.md | cut -d" " -f1 || echo absent)',
            ]
            if harness == "gemini-cli"
            else []
        ),
        'if [ ! -f "$HOME/.gbrain/config.json" ]; then',
        '  echo first > $L/setup-gbrain.txt',
        '  "$G/gstack-gbrain-detect" > $L/detect.json 2>> $L/setup-gbrain.log',
        '  bun --no-env-file --config=/dev/null "$G/gstack-code-intelligence" select gbrain >> $L/setup-gbrain.log 2>&1 || fail 6 code-intelligence',
        '  gbrain init --pglite --json >> $L/setup-gbrain.log 2>&1 || fail 6 gbrain-init',
        '  "$G/gstack-gbrain-detect" --doctor > $L/doctor.json 2>> $L/setup-gbrain.log',
        '  REG=""; CX=""; DONE=""',
        *mcp_register,
        f'  "$G/gstack-gbrain-repo-policy" set {q(r["origin"])} read-write >> $L/setup-gbrain.log 2>&1 || fail 6 repo-policy',
        f'  if [ -d {HISTORY} ]; then gbrain import {HISTORY} --no-embed >> $L/setup-gbrain.log 2>&1 || fail 6 gbrain-import-history; echo history=imported >> $L/setup-gbrain.txt; fi',
        f'  "$G/gstack-config" set transcript_ingest_mode {q("new@" + r["week_start"])} >> $L/setup-gbrain.log 2>&1 || fail 6 transcript-mode',
        persist,
        '  [ "$("$G/gstack-config" endpoint-hash 2>/dev/null)" = local ] && "$G/gstack-config" set brain_trust_policy@local personal >> $L/setup-gbrain.log 2>&1',
        f'  {mcp_check} || fail 6 mcp-not-registered',
        f'  {sync_code_only} > $L/sync.log 2>&1; s=$?; echo "sync=$s" >> $L/setup-gbrain.txt; [ "$s" = 0 ] || fail 6 memory-sync',
        '  S="setup-gbrain-smoke-test-$(date +%s)"; echo "Smoke test for /setup-gbrain." | gbrain put "$S" >> $L/setup-gbrain.log 2>&1',
        '  EMBED_HELP=$(gbrain embed --help 2>/dev/null) || fail 6 gbrain-embed-help',
        '  [ -n "$EMBED_HELP" ] || fail 6 gbrain-embed-help',
        '  EMBED_FLAGS=""; case "$EMBED_HELP" in *--max-usd*) EMBED_FLAGS="--max-usd 5" ;; esac',
        '  echo "embed_flags=$EMBED_FLAGS" >> $L/setup-gbrain.txt',
        '  gbrain embed --stale --yes $EMBED_FLAGS > $L/embed.log 2>&1 || fail 6 gbrain-embed',
        '  gbrain search "smoke test" 2>> $L/setup-gbrain.log | grep -q "$S" && echo smoke=ok >> $L/setup-gbrain.txt || echo smoke=fail >> $L/setup-gbrain.txt',
        '  if ! gbrain stats --json > $L/gbrain-stats-setup.txt 2>> $L/setup-gbrain.log || [ ! -s $L/gbrain-stats-setup.txt ]; then gbrain stats > $L/gbrain-stats-setup.txt 2>> $L/setup-gbrain.log || fail 6 gbrain-embed-coverage; fi',
        _embed_coverage_gate_cmd(EMBED_COVERAGE_MIN_PCT),
        'else',
        '  echo later > $L/setup-gbrain.txt',
        f'  {mcp_check} || fail 6 mcp-not-registered',
        '  ARCHIVE_HELP=$(gbrain transcripts archive --help 2>/dev/null || true)',
        '  case "$ARCHIVE_HELP" in *--embed*--quiet-minutes*|*--quiet-minutes*--embed*) '
        'gbrain transcripts archive run --embed --quiet-minutes 0 > $L/gbrain-archive-before.log 2>&1; a=$?; echo "archive=$a" >> $L/setup-gbrain.txt; [ "$a" = 0 ] || fail 6 gbrain-archive ;; '
        '*) echo "archive=skipped" >> $L/setup-gbrain.txt ;; esac',
        f'  {sync_incremental} > $L/sync.log 2>&1; s=$?; echo "sync=$s" >> $L/setup-gbrain.txt; [ "$s" = 0 ] || fail 6 memory-sync',
        'fi',
        *(
            [
                'GEMINI_STATUS=$(git status --porcelain -- GEMINI.md 2>> $L/setup-gbrain.log) || fail 6 gemini-md-dirty',
                'GEMINI_SHA=$([ -f GEMINI.md ] && sha256sum GEMINI.md | cut -d" " -f1 || echo absent)',
                '[ "$GEMINI_STATUS" = "$GEMINI_STATUS_BEFORE" ] && [ "$GEMINI_SHA" = "$GEMINI_SHA_BEFORE" ] || fail 6 gemini-md-dirty',
            ]
            if harness == "gemini-cli"
            else []
        ),
        'gbrain sources list --json > $L/sources.json 2>> $L/setup-gbrain.log; grep -q gstack-code $L/sources.json || fail 6 no-code-source',
    ]


def setup_script(harness: str, r: dict[str, Any]) -> str:
    """The arm's script, run as the agent user at the end of Harbor's agent setup, after the harness is installed. It
    ends with one line, week-setup: arm=<a> ticket=<k> ok=1, or week-setup: fail=<code> step=<name> and a non-zero exit."""
    arm, ticket, repo = r["arm"], r["ticket"], r["repo"]
    q = shlex.quote
    clean = {"plain": "gstack|gbrain|config", "plain-told": "gstack|gbrain|config", "gstack": "gbrain", "gbrain": "", "both": ""}[arm]
    offline_export = " GSTACK_OFFLINE=1" if r.get("offline", True) else ""
    lines = [
        "set -uo pipefail",
        "umask 022",
        f"L={LOGS}; mkdir -p $L",
        f'export HOME={HOME} CLAUDE_CONFIG_DIR={CLAUDE_HOME} CODEX_HOME={CODEX_HOME} GEMINI_HOME={GEMINI_HOME} GEMINI_CONFIG_DIR={GEMINI_HOME} GSTACK_SESSION_KIND=unattended{offline_export} TZ=UTC',
        'fail() { echo "week-setup: fail=HE-WEEK-00$1 step=$2" | tee $L/setup.txt; exit 1$1; }',
        *(['mkdir -p "$CLAUDE_CONFIG_DIR" "$CODEX_HOME" || fail 6 homes'] if harness in HOSTS else []),
        *(['mkdir -p "$GEMINI_HOME" || fail 6 gemini-home'] if harness == "gemini-cli" else []),
        f'git config --global --get-all safe.directory 2>/dev/null | grep -qxF {q(repo)} || git config --global --add safe.directory {q(repo)}',
        f'( {probe_script(repo)} ) > $L/probe-before.txt',
        f'[ {ticket} != 1 ] || [ ! -s $L/probe-before.txt ] || fail 3 ticket-1-home-not-empty',
    ]
    if clean:
        lines.append(f'grep -E "^({clean}) " $L/probe-before.txt > $L/contamination.txt && fail 3 contaminated')
    pin = load_pin(r.get("pin_file"))
    if arm in GSTACK_ARMS:
        lines += _setup_gstack(harness, arm, r["gstack_tarball"].get("commit"), pin)
    if harness == "codex" and arm in FULL_GSTACK_ARMS:
        lines.append('GSTACK_HOOKS_FORMAT=codex "$G/gstack-settings-hook" trust-status > $L/codex-trust-before.txt 2>&1 || true')
    if arm in GBRAIN_ARMS:
        lines += _setup_gbrain(harness, r, pin)
    lines += [
        f'( {probe_script(repo)} ) > $L/probe-after-setup.txt',
        f'echo "week-setup: arm={arm} ticket={ticket} ok=1" | tee $L/setup.txt',
    ]
    return "\n".join(lines) + "\n"


def _embed_coverage_gate_cmd(min_pct: int = EMBED_COVERAGE_MIN_PCT) -> str:
    """Fail-closed >=min_pct% embedded-chunk coverage check against $L/gbrain-stats-setup.txt (JSON or plain text)."""
    return (
        f'  python3 -I - "$L/gbrain-stats-setup.txt" "$L/setup-gbrain.txt" {min_pct} '
        "<<'GBRAIN_EMBED_COV_PY' >> $L/setup-gbrain.log 2>&1 || fail 6 gbrain-embed-coverage\n"
        "import json, re, sys\n"
        "from pathlib import Path\n"
        "raw = Path(sys.argv[1]).read_text(errors='replace')\n"
        "out_txt = Path(sys.argv[2])\n"
        "min_pct = int(sys.argv[3])\n"
        "chunks = embedded = None\n"
        "try:\n"
        "    data = json.loads(raw)\n"
        "    if isinstance(data, dict):\n"
        "        c, e = data.get('chunk_count'), data.get('embedded_count')\n"
        "        if isinstance(c, int) and not isinstance(c, bool) and isinstance(e, int) and not isinstance(e, bool):\n"
        "            chunks, embedded = c, e\n"
        "except Exception:\n"
        "    pass\n"
        "if chunks is None or embedded is None:\n"
        "    mc = re.search(r'(?im)^\\s*Chunks\\s*:\\s*([0-9,]+)\\s*$', raw)\n"
        "    me = re.search(r'(?im)^\\s*Embedded\\s*:\\s*([0-9,]+)\\s*$', raw)\n"
        "    if mc and me:\n"
        "        chunks = int(mc.group(1).replace(',', ''))\n"
        "        embedded = int(me.group(1).replace(',', ''))\n"
        "if chunks is None or embedded is None or chunks <= 0 or embedded < 0 or embedded > chunks:\n"
        "    with out_txt.open('a') as fh:\n"
        "        fh.write(f'embed_coverage=invalid({embedded}/{chunks})\\n')\n"
        "    sys.stderr.write(f'gbrain-embed-coverage: invalid stats chunks={chunks!r} embedded={embedded!r}\\n')\n"
        "    sys.exit(1)\n"
        "pct = (embedded * 100.0) / chunks\n"
        "with out_txt.open('a') as fh:\n"
        "    fh.write(f'embed_coverage={embedded}/{chunks} ({pct:.1f}%)\\n')\n"
        "if embedded * 100 < chunks * min_pct:\n"
        "    sys.stderr.write(f'gbrain-embed-coverage: {embedded}/{chunks} ({pct:.1f}%) < {min_pct}% required\\n')\n"
        "    sys.exit(1)\n"
        "GBRAIN_EMBED_COV_PY"
    )


def _agent_teardown_cmd(kill_gbrain_serve: bool, grace_sec: float = 5.0, kill_wait_sec: float = 2.0, require_pgid: bool = False) -> str:
    """Terminate any surviving agent process group (from $L/agent.pgid) and, on gbrain arms, any detached/orphaned
    gbrain serve child holding the PGLite lock before post-ticket archiving runs. Sets TD_RC to 0 on clean teardown
    and non-zero if any target process survives SIGKILL, agent.pgid is missing (when require_pgid) or corrupt, or
    teardown Python fails."""
    flag = "1" if kill_gbrain_serve else "0"
    req_flag = "1" if require_pgid else "0"
    return (
        '_PY=/usr/bin/python3; [ -x "$_PY" ] || _PY=python3; TD_RC=0; '
        f'"$_PY" -I - "$L/agent.pgid" "$HOME/.local/bin/gbrain" "{GBRAIN_DIR}/gbrain/bin/gbrain" {flag} {grace_sec} {kill_wait_sec} {req_flag} '
        "<<'HE_WEEK_TEARDOWN_PY' > $L/agent-teardown.log 2>&1 || TD_RC=$?\n"
        "import os, signal, sys, time\n"
        "from pathlib import Path\n"
        "pgid_file, gbin_home, gbin_opt = Path(sys.argv[1]), sys.argv[2], sys.argv[3]\n"
        "kill_serve = sys.argv[4] == '1'\n"
        "grace_sec, kill_wait_sec = float(sys.argv[5]), float(sys.argv[6])\n"
        "req_pgid = len(sys.argv) > 7 and sys.argv[7] == '1'\n"
        "my_pid, my_pgrp, my_uid = os.getpid(), os.getpgrp(), os.getuid()\n"
        "has_proc = os.path.isdir('/proc')\n"
        "def read_stat(pid):\n"
        "    try:\n"
        "        raw = Path(f'/proc/{pid}/stat').read_text()\n"
        "        rest = raw[raw.rfind(')') + 2:].split()\n"
        "        return rest[0], int(rest[1]), int(rest[2])\n"
        "    except Exception:\n"
        "        return None\n"
        "skip = {1, my_pid}\n"
        "if has_proc:\n"
        "    cur = my_pid\n"
        "    for _ in range(64):\n"
        "        st = read_stat(cur)\n"
        "        if not st or st[1] <= 1 or st[1] in skip:\n"
        "            break\n"
        "        skip.add(st[1])\n"
        "        cur = st[1]\n"
        "def live_pgid_pids(pgid):\n"
        "    if has_proc:\n"
        "        out = []\n"
        "        for name in os.listdir('/proc'):\n"
        "            if not name.isdigit():\n"
        "                continue\n"
        "            pid = int(name)\n"
        "            if pid in skip:\n"
        "                continue\n"
        "            st = read_stat(pid)\n"
        "            if st and st[0] != 'Z' and st[2] == pgid:\n"
        "                out.append(pid)\n"
        "        return out\n"
        "    try:\n"
        "        os.killpg(pgid, 0)\n"
        "        return [pgid]\n"
        "    except OSError:\n"
        "        return []\n"
        "targets = set()\n"
        "for cand in (gbin_home, gbin_opt):\n"
        "    if cand:\n"
        "        targets.add(cand)\n"
        "        try:\n"
        "            targets.add(os.path.realpath(cand))\n"
        "        except OSError:\n"
        "            pass\n"
        "def live_gbrain_serve_pids():\n"
        "    if not kill_serve or not has_proc:\n"
        "        return []\n"
        "    out = []\n"
        "    for name in os.listdir('/proc'):\n"
        "        if not name.isdigit():\n"
        "            continue\n"
        "        pid = int(name)\n"
        "        if pid in skip:\n"
        "            continue\n"
        "        try:\n"
        "            if os.stat(f'/proc/{pid}').st_uid != my_uid:\n"
        "                continue\n"
        "            st = read_stat(pid)\n"
        "            if not st or st[0] == 'Z':\n"
        "                continue\n"
        "            argv = [a for a in Path(f'/proc/{pid}/cmdline').read_bytes().decode('utf-8', 'replace').split('\\0') if a]\n"
        "            if not argv:\n"
        "                continue\n"
        "            try:\n"
        "                exe = os.path.realpath(f'/proc/{pid}/exe')\n"
        "            except OSError:\n"
        "                exe = ''\n"
        "            matched = False\n"
        "            for i, tok in enumerate(argv):\n"
        "                if 'serve' not in argv[i + 1:]:\n"
        "                    continue\n"
        "                if tok in targets:\n"
        "                    matched = True; break\n"
        "                if os.path.basename(tok) == 'gbrain':\n"
        "                    if (i == 0 and exe in targets) or os.path.realpath(tok) in targets:\n"
        "                        matched = True; break\n"
        "            if matched:\n"
        "                out.append(pid)\n"
        "        except OSError:\n"
        "            continue\n"
        "    return out\n"
        "def signal_pid(pid, sig):\n"
        "    st = read_stat(pid)\n"
        "    if st and st[2] == pid and pid != my_pgrp and pid > 1:\n"
        "        try:\n"
        "            os.killpg(pid, sig)\n"
        "            return\n"
        "        except OSError:\n"
        "            pass\n"
        "    try:\n"
        "        os.kill(pid, sig)\n"
        "    except OSError:\n"
        "        pass\n"
        "def wait_until_gone(finder, timeout_s):\n"
        "    deadline = time.monotonic() + timeout_s\n"
        "    while True:\n"
        "        rem = finder()\n"
        "        if not rem or time.monotonic() >= deadline:\n"
        "            return rem\n"
        "        time.sleep(0.1)\n"
        "pgid = 0\n"
        "pgid_invalid = False\n"
        "pgid_missing = req_pgid and not pgid_file.exists()\n"
        "pgid_killed = pgid_sigkill = pgid_rem = 0\n"
        "if pgid_file.exists():\n"
        "    txt = pgid_file.read_text(errors='replace').strip()\n"
        "    if not txt.isdigit() or int(txt) <= 1:\n"
        "        pgid_invalid = True\n"
        "    else:\n"
        "        cand_pgid = int(txt)\n"
        "        if cand_pgid != my_pgrp:\n"
        "            pgid = cand_pgid\n"
        "            live = live_pgid_pids(pgid)\n"
        "            if live:\n"
        "                pgid_killed = len(live)\n"
        "                try:\n"
        "                    os.killpg(pgid, signal.SIGTERM)\n"
        "                except OSError:\n"
        "                    pass\n"
        "                rem = wait_until_gone(lambda: live_pgid_pids(pgid), grace_sec)\n"
        "                if rem:\n"
        "                    pgid_sigkill = len(rem)\n"
        "                    try:\n"
        "                        os.killpg(pgid, signal.SIGKILL)\n"
        "                    except OSError:\n"
        "                        pass\n"
        "                    rem = wait_until_gone(lambda: live_pgid_pids(pgid), kill_wait_sec)\n"
        "                pgid_rem = len(rem)\n"
        "serve_killed = serve_sigkill = serve_rem = 0\n"
        "serve_live = live_gbrain_serve_pids()\n"
        "if serve_live:\n"
        "    serve_killed = len(serve_live)\n"
        "    for pid in serve_live:\n"
        "        signal_pid(pid, signal.SIGTERM)\n"
        "    rem = wait_until_gone(live_gbrain_serve_pids, grace_sec)\n"
        "    if rem:\n"
        "        serve_sigkill = len(rem)\n"
        "        for pid in rem:\n"
        "            signal_pid(pid, signal.SIGKILL)\n"
        "        rem = wait_until_gone(live_gbrain_serve_pids, kill_wait_sec)\n"
        "    serve_rem = len(rem)\n"
        "if pgid_killed or serve_killed:\n"
        "    time.sleep(0.2)\n"
        "print(f'teardown pgid={pgid} pgid_killed={pgid_killed} pgid_sigkill={pgid_sigkill} pgid_remaining={pgid_rem} gbrain_serve_killed={serve_killed} gbrain_serve_sigkill={serve_sigkill} gbrain_serve_remaining={serve_rem}')\n"
        "if pgid_missing or pgid_invalid or pgid_rem > 0 or serve_rem > 0:\n"
        "    sys.stderr.write(f'teardown_failed pgid_missing={pgid_missing} pgid_invalid={pgid_invalid} pgid_remaining={pgid_rem} gbrain_serve_remaining={serve_rem}\\n')\n"
        "    sys.exit(1)\n"
        "HE_WEEK_TEARDOWN_PY\n"
        'echo "teardown_exit=$TD_RC" >> $L/agent-teardown.log'
    )


def collect_script(harness: str, r: dict[str, Any], marker: str, require_pgid: bool = False) -> str:
    """After the agent: tear down any surviving agent process group (and, on gbrain arms, any orphaned gbrain serve
    child holding the PGLite lock after a 1200s timeout), then run the probe again, copy this ticket's Claude Code
    transcripts where Harbor reads them (CLAUDE_CONFIG_DIR is the persisted ~/.claude, not Harbor's
    /logs/agent/sessions), and in gbrain arms run a live transcript archive + embedding pass
    (gbrain transcripts archive run --embed --quiet-minutes 0) before stats. Exits with the teardown's code when that
    failed, with ARCHIVE_FAILED_EXIT when the archive failed (its own code is archive_exit in gbrain-archive-after.log),
    and 0 otherwise, a gbrain without the archive flags included (archive_skipped). A gbrain that has no archive command
    prints its usage and exits 2; any other failure of the --help probe is a failed archive."""
    q = shlex.quote
    is_gbrain = r["arm"] in GBRAIN_ARMS
    lines = [
        f"L={LOGS}; mkdir -p $L",
        f'export HOME={HOME} CLAUDE_CONFIG_DIR={CLAUDE_HOME} CODEX_HOME={CODEX_HOME} GEMINI_HOME={GEMINI_HOME} GEMINI_CONFIG_DIR={GEMINI_HOME} TZ=UTC',
        _agent_teardown_cmd(kill_gbrain_serve=is_gbrain, require_pgid=require_pgid),
        'export PATH="$HOME/.local/bin:$PATH"',
        f'( {probe_script(r["repo"])} ) > $L/probe-after-run.txt',
    ]
    if harness == "claude-code":
        lines.append(f'( cd {CLAUDE_HOME} 2>/dev/null && find projects -name "*.jsonl" -newer {marker} 2>/dev/null | while read -r f; do '
                     'mkdir -p "/logs/agent/sessions/$(dirname "$f")" && cp "$f" "/logs/agent/sessions/$f"; done )')
    if is_gbrain:
        lines.append(f'cd {q(r["repo"])} 2>/dev/null || true')
        lines.append(
            'a=0; if [ "$TD_RC" = 0 ]; then '
            'ARCHIVE_HELP=$("$HOME/.local/bin/gbrain" transcripts archive --help 2> $L/gbrain-archive-after.log); h=$?; '
            'OLD_CLI=0; [ "$h" = 2 ] && case "$ARCHIVE_HELP" in *Usage:*) OLD_CLI=1 ;; esac; '
            'if [ "$h" != 0 ] && [ "$OLD_CLI" = 0 ]; then a=$h; printf "%s\narchive_exit=%s\n" "$ARCHIVE_HELP" "$a" >> $L/gbrain-archive-after.log; else '
            'case "$ARCHIVE_HELP" in *--embed*--quiet-minutes*|*--quiet-minutes*--embed*) '
            'for attempt in 1 2 3; do '
            '"$HOME/.local/bin/gbrain" transcripts archive run --embed --quiet-minutes 0 > $L/gbrain-archive-after.log 2>&1; a=$?; '
            '[ "$a" = 0 ] && break; '
            'grep -qiE "pglite_busy|lock|busy" $L/gbrain-archive-after.log || break; '
            'sleep 2; done; '
            'printf "\\narchive_exit=%s\\n" "$a" >> $L/gbrain-archive-after.log ;; '
            '*) echo "archive_skipped=unsupported_flags" > $L/gbrain-archive-after.log ;; esac; fi; '
            'else echo "archive_exit=skipped_teardown_failed" > $L/gbrain-archive-after.log; fi'
        )
        lines.append('"$HOME/.local/bin/gbrain" stats > $L/gbrain-stats-after.txt 2>&1 || true')
    lines.append('chmod -R a+rX /logs/agent 2>/dev/null || true; [ "$TD_RC" = 0 ] || exit "$TD_RC"')
    if is_gbrain:
        lines.append(f'[ "$a" = 0 ] || exit {ARCHIVE_FAILED_EXIT}')
    return "\n".join(lines) + "\n"


def codex_trust(hooks_json: str, hooks_path: str) -> dict[str, dict[str, Any]]:
    """The hook trust entries a user accepts at Codex's startup prompt, for every handler in hooks.json: the key
    '<hooks.json path>:<event>:<group>:<handler>' and trusted_hash 'sha256:' + sha256 of the canonical JSON
    {event_name, matcher?, hooks: [{type, command, timeout, async}]} (codex-rs hooks command_hook_hash: keys sorted, no
    spaces, the matcher dropped for user_prompt_submit and stop)."""
    out: dict[str, dict[str, Any]] = {}
    hooks = json.loads(hooks_json).get("hooks", {}) if hooks_json.strip() else {}
    for event, groups in hooks.items():
        label = CODEX_EVENTS.get(event)
        if label is None:
            continue
        for gi, group in enumerate(groups or []):
            for hi, h in enumerate(group.get("hooks") or []):
                if h.get("type", "command") != "command":
                    continue
                handler = {"type": "command", "command": h["command"], "timeout": max(1, int(h.get("timeout") or CODEX_DEFAULT_TIMEOUT)), "async": bool(h.get("async", False))}
                identity: dict[str, Any] = {"event_name": label, "hooks": [handler]}
                if label not in CODEX_NO_MATCHER and group.get("matcher") is not None:
                    identity["matcher"] = group["matcher"]
                canonical = json.dumps(identity, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
                out[f"{hooks_path}:{label}:{gi}:{hi}"] = {"enabled": True, "trusted_hash": "sha256:" + sha256(canonical.encode())}
    return out


def codex_extras(config_toml: str, hooks_json: str) -> dict[str, Any]:
    """What the arm added to $CODEX_HOME/config.toml (gbrain's MCP server, with the slot's OpenAI variables passed
    through so gbrain can embed queries) plus the hook trust entries, as tables to merge into Harbor's effective config,
    which Harbor writes over config.toml on every run."""
    cfg = tomllib.loads(config_toml) if config_toml.strip() else {}
    out: dict[str, Any] = {}
    servers = cfg.get("mcp_servers") or {}
    if servers:
        out["mcp_servers"] = {k: dict(v) for k, v in servers.items()}
        if "gbrain" in out["mcp_servers"]:
            out["mcp_servers"]["gbrain"]["env_vars"] = ["OPENAI_API_KEY", "OPENAI_BASE_URL"]
    trust = codex_trust(hooks_json, CODEX_HOME + "/hooks.json")
    if trust:
        out["hooks"] = {"state": trust}
    return out


def gemini_extras(settings_json: str, week_env: Mapping[str, str] | None = None) -> dict[str, Any]:
    """Persisted settings from $GEMINI_HOME/settings.json (such as gbrain's MCP server with per-ticket OpenAI
    embedding variables attached, plus any persisted week keys such as hooks), merged beneath Harbor's and
    frontier_settings's required model/routing/privacy settings so Harbor's settings.json write never drops them."""
    cfg = json.loads(settings_json) if settings_json.strip() else {}
    if not isinstance(cfg, dict) or not cfg:
        return {}
    out = copy.deepcopy(cfg)
    servers = out.get("mcpServers")
    if isinstance(servers, dict):
        copied: dict[str, Any] = {}
        for name, entry in servers.items():
            if not isinstance(entry, dict):
                continue
            item = copy.deepcopy(entry)
            if name == "gbrain" and week_env:
                env = dict(item.get("env") or {}) if isinstance(item.get("env"), dict) else {}
                for key in ("OPENAI_API_KEY", "OPENAI_BASE_URL"):
                    if week_env.get(key):
                        env[key] = week_env[key]
                if env:
                    item["env"] = env
            copied[name] = item
        if copied:
            out["mcpServers"] = copied
        else:
            out.pop("mcpServers", None)
    return out


def stand_in(harness: str, arm: str, ticket: int) -> dict[str, Any]:
    week: dict[str, Any] = {"arm": arm, "ticket": ticket, "repo": "/work/repo", "origin": "https://github.com/example/repo.git", "week_start": "2026-12-01T00:00:00Z", "offline": True}
    if harness == QM_HOST:
        week["qm"] = {"state": "/tmp/qm-state", "thread": "week-qm-plain-w-r1"}
    else:
        week["timeout_sec"] = 1200
    if arm in GSTACK_ARMS:
        week["gstack_tarball"] = {"path": "/tmp/gstack.tgz", "sha256": "0" * 64}
    if arm in GBRAIN_ARMS:
        week["gbrain_tarball"] = {"path": "/tmp/gbrain.tgz", "sha256": PIN["gbrain"]["tarball"]["sha256"]}
    return resolve(harness, week)


if __name__ == "__main__":
    cmd, *args = sys.argv[1:]
    if cmd == "setup":
        sys.stdout.write(setup_script(args[0], stand_in(args[0], args[1], int(args[2]))))
    elif cmd == "told":
        sys.stdout.write(told(args[0], args[1]) or "")
    else:
        raise SystemExit(f"unknown command {cmd}")
