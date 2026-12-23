"""Harbor 0.24.0 docker environment with the frontier blocklist (internal-task plan, Contamination, keys and fairness).

Harbor's docker egress control knows public, no-network and allowlist modes and starts its sidecar only for a
non-public policy. TB2.1 tasks run public. This environment always starts the sidecar, built from egress-sidecar/
beside this file (Harbor's sidecar plus a blocklist service), so public mode sends every TCP connection from the task
containers through gost, which refuses the hosts in egress-sidecar/blocklist.txt (pin.json egress.blocklist). A host
whose kernel lacks nftables fib inet support gets no sidecar from Harbor; this environment then refuses to start the
trial (HE-FRONTIER-004) instead of running it unblocked.

Job config: {"environment": {"import_path": "egress:BlocklistDockerEnvironment"}}, with this directory on PYTHONPATH.
Pass kwargs {"cap_drop": ["CAP_NET_RAW"]} to drop capabilities on the task container (service main) without changing
other harnesses' defaults; CapDropDockerEnvironment applies the same compose override on Harbor's plain DockerEnvironment.

A Cursor cell (harness cursor) runs under CursorBlocklistDockerEnvironment instead (plan.ts names it for those cells
only): the same sidecar built from egress-sidecar/Dockerfile.cursor, whose blocklist (blocklist-cursor.txt, pin.json
egress.cursor_cells.blocklist) leaves Cursor's API hosts and its package host reachable. Every other cell's blocklist
refuses cursor.sh, *.cursor.sh and downloads.cursor.com.

SourceBlocklistDockerEnvironment is the same environment for a second task source (egress_blocklist.py): job config
{"environment": {"import_path": "egress:SourceBlocklistDockerEnvironment", "kwargs": {"task_source": "<name>"}}}. Its
sidecar is egress-sidecar/ with blocklist.txt replaced by that source pin's egress.blocklist (pin.json's list plus the
source's hosts), built from a content-addressed copy under its own image name.

WeekDockerEnvironment runs one ticket of the always-on-engineer week run (week.ts): job config {"environment":
{"import_path": "egress:WeekDockerEnvironment", "kwargs": {"week": {...}}, "mounts": [the week-run's work/ at /work, its
home/ at /root]}}. Its sidecar is the week source's (pin-week-eng-2026-12.json: pin.json's list, every package
registry, forge and CDN mirror) plus the window's own hosts (week.blocklist_add), for the whole trial: nothing in the
container installs from the network, since the harness binaries are in the image and the gstack and gbrain bundles are
uploaded. Once the containers are up it checks that week.ts's reset left the repository at the ticket's base commit and
runs the window's offline install command there (week.install), before any agent setup; either failing stops the trial
(HE-WEEK-005), which week.ts counts as an infra error.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import shlex
import tempfile
import time
from pathlib import Path
from typing import Any, Sequence

import frontier_settings as fs

from harbor.environments.docker.docker import DockerEnvironment
from harbor.environments.docker.utils import default_docker_platform, ensure_docker_image_built
from harbor.models.task.config import NetworkPolicy

from egress_blocklist import render_sidecar

WEEK_SOURCE = "week-eng-2026-12"

HERE = Path(__file__).resolve().parent
SIDECAR = HERE / "egress-sidecar"
SANDBOX_HYGIENE_SCRIPT = HERE.parent / "sandbox-hygiene" / "check-sandbox.sh"
SANDBOX_HYGIENE_FILE = "sandbox-hygiene.json"
CONTAINER_INFRA_FILE = "container-infra.json"


def _sandbox_hygiene_expected_checks(cfg: dict[str, Any]) -> list[str]:
    expected: list[str] = []
    if cfg.get("repo") and not cfg.get("skip_git"):
        expected.append("git_history")
    if not cfg.get("skip_clock"):
        expected.append("clock")
    want_egress = bool(
        cfg.get("check_egress") is True
        or cfg.get("blocked_targets")
        or cfg.get("allowed_endpoints")
    ) and not cfg.get("skip_egress")
    if want_egress:
        expected.append("egress")
    return expected


def _normalize_sandbox_hygiene_cfg(
    opt: Any,
    *,
    defaults: dict[str, Any] | None = None,
    require_dict_hint: str | None = None,
) -> dict[str, Any] | None:
    if opt is None or opt is False:
        return None
    if opt is True:
        if require_dict_hint:
            raise RuntimeError(f"HE-SANDBOX-001 {require_dict_hint}")
        cfg = dict(defaults or {})
    elif isinstance(opt, dict):
        cfg = {**(defaults or {}), **opt}
    else:
        raise RuntimeError("HE-SANDBOX-001 sandbox_hygiene must be a bool or dict")
    if cfg.get("pinned_clock") is not None and "skip_clock" not in (opt if isinstance(opt, dict) else {}):
        cfg["skip_clock"] = False
    if not _sandbox_hygiene_expected_checks(cfg):
        raise RuntimeError("HE-SANDBOX-001 sandbox_hygiene config enables zero checks; specify repo, clock (skip_clock=False), or egress targets")
    return cfg


def _sandbox_hygiene_command(cfg: dict[str, Any], script_path: str = "/tmp/he-check-sandbox.sh") -> str:
    expected = _sandbox_hygiene_expected_checks(cfg)
    args = ["bash", script_path, "--in-container"]
    if "git_history" in expected:
        args.extend(["--repo", str(cfg["repo"])])
    else:
        args.append("--skip-git")
    if cfg.get("cutoff_commit"):
        args.extend(["--cutoff-commit", str(cfg["cutoff_commit"])])
    if cfg.get("cutoff_timestamp") is not None:
        args.extend(["--cutoff-timestamp", str(cfg["cutoff_timestamp"])])
    if cfg.get("pinned_clock") is not None:
        args.extend(["--pinned-clock", str(cfg["pinned_clock"])])
    if cfg.get("forbid_tags"):
        args.append("--forbid-tags")
    if cfg.get("forbid_remotes"):
        args.append("--forbid-remotes")
    if "clock" not in expected:
        args.append("--skip-clock")
    if "egress" not in expected:
        args.append("--skip-egress")
    else:
        for target in cfg.get("blocked_targets") or []:
            args.extend(["--blocked-target", str(target)])
        for endpoint in cfg.get("allowed_endpoints") or []:
            args.extend(["--allow-endpoint", str(endpoint)])
    return " ".join(shlex.quote(a) for a in args)


async def run_container_sandbox_hygiene(env: Any, cfg: dict[str, Any], out_path: Path) -> dict[str, Any]:
    """Run scripts/sandbox-hygiene/check-sandbox.sh inside a task container and persist sandbox-hygiene.json.

    Raises RuntimeError('HE-SANDBOX-001 ...') if the preflight fails, omits a requested check, or returns invalid JSON.
    """
    expected_checks = _sandbox_hygiene_expected_checks(cfg)
    if not expected_checks:
        raise RuntimeError("HE-SANDBOX-001 sandbox_hygiene config enables zero checks; specify repo, clock, or egress targets")
    payload = base64.b64encode(SANDBOX_HYGIENE_SCRIPT.read_bytes()).decode("ascii")
    install_cmd = f"printf '%s' {shlex.quote(payload)} | base64 -d > /tmp/he-check-sandbox.sh && chmod 0755 /tmp/he-check-sandbox.sh"
    prep = await env.exec(command=install_cmd, user="root", timeout_sec=30)
    if prep.return_code != 0:
        raise RuntimeError(f"HE-SANDBOX-001 failed to stage check-sandbox.sh in container (exit {prep.return_code}): {(prep.stderr or prep.stdout or '')[:300]}")
    cmd = _sandbox_hygiene_command(cfg)
    res = await env.exec(command=cmd, user="root", timeout_sec=120)
    raw = (res.stdout or "").strip()
    try:
        report = json.loads(raw) if raw else None
    except json.JSONDecodeError:
        report = None
    if not isinstance(report, dict) or report.get("schema") != "sandbox-hygiene/1":
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps({"schema": "sandbox-hygiene/1", "verdict": "fail", "error": "invalid output", "exit": res.return_code, "stdout": raw[-1000:], "stderr": (res.stderr or "")[-1000:]}, indent=2) + "\n")
        raise RuntimeError(f"HE-SANDBOX-001 sandbox-hygiene check returned invalid JSON (exit {res.return_code}, log {out_path})")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, indent=2) + "\n")
    if res.return_code != 0 or report.get("verdict") != "pass":
        codes = ", ".join(str(f.get("code", "UNKNOWN")) for f in (report.get("findings") or [])[:5]) or f"exit {res.return_code}"
        raise RuntimeError(f"HE-SANDBOX-001 sandbox-hygiene failed ({codes}); receipt {out_path}")
    checks = report.get("checks") or {}
    missing = [name for name in expected_checks if (checks.get(name) or {}).get("status") != "pass"]
    if missing:
        raise RuntimeError(f"HE-SANDBOX-001 requested sandbox-hygiene check(s) did not pass: {', '.join(missing)}; receipt {out_path}")
    return report


def pinned_blocklist() -> list[str]:
    return list(json.loads((HERE / "pin.json").read_text())["egress"]["blocklist"])


def sidecar_blocklist(name: str = "blocklist.txt") -> list[str]:
    return [line.strip() for line in (SIDECAR / name).read_text().splitlines() if line.strip()]


def pinned_cursor_blocklist() -> list[str]:
    return list(json.loads((HERE / "pin.json").read_text())["egress"]["cursor_cells"]["blocklist"])


def _apply_resource_limits(
    limits: Any, kwargs: dict[str, Any], *, err_prefix: str = "HE-FRONTIER-004 resource_limits"
) -> tempfile.TemporaryDirectory[str] | None:
    """Write a compose override separating guaranteed memory floor (mem_reservation) from ~3x spike ceiling (mem_limit)."""
    if limits is None:
        return None
    if not isinstance(limits, dict):
        raise RuntimeError(f"{err_prefix} must be a dict")
    svc: dict[str, Any] = {}
    res_mb = limits.get("memory_reservation_mb")
    lim_mb = limits.get("memory_limit_mb")
    cpus = limits.get("cpus")
    if res_mb is not None:
        if isinstance(res_mb, bool) or not isinstance(res_mb, (int, float)) or res_mb <= 0:
            raise RuntimeError(f"{err_prefix}.memory_reservation_mb must be positive")
        svc["mem_reservation"] = f"{int(res_mb)}m"
    if lim_mb is not None:
        if isinstance(lim_mb, bool) or not isinstance(lim_mb, (int, float)) or lim_mb <= 0:
            raise RuntimeError(f"{err_prefix}.memory_limit_mb must be positive")
        svc["mem_limit"] = f"{int(lim_mb)}m"
    if res_mb is not None and lim_mb is not None and int(res_mb) > int(lim_mb):
        raise RuntimeError(f"{err_prefix}.memory_reservation_mb ({int(res_mb)}) exceeds memory_limit_mb ({int(lim_mb)})")
    if cpus is not None:
        if isinstance(cpus, bool) or not isinstance(cpus, (int, float)) or cpus <= 0:
            raise RuntimeError(f"{err_prefix}.cpus must be positive")
        svc["cpus"] = float(cpus)
    if not svc:
        return None
    tmp = tempfile.TemporaryDirectory(prefix="frontier-res-")
    try:
        path = Path(tmp.name) / "docker-compose-resources.json"
        path.write_text(json.dumps({"services": {"main": svc}}) + "\n")
    except BaseException:
        tmp.cleanup()
        raise
    kwargs["extra_docker_compose"] = [*(kwargs.get("extra_docker_compose") or []), path]
    return tmp


def _write_json_nofollow(path: Path, payload: dict[str, Any]) -> None:
    """Write JSON to a host-owned path without ever following a symlink."""
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        if path.is_symlink():
            path.unlink()
    except OSError:
        pass
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(str(path), flags, 0o644)
    try:
        fh = os.fdopen(fd, "w", encoding="utf-8")
    except BaseException:
        try:
            os.close(fd)
        except OSError:
            pass
        raise
    with fh:
        fh.write(json.dumps(payload, indent=2) + "\n")


async def _communicate_bounded(proc: asyncio.subprocess.Process, timeout: float = 15) -> tuple[bytes, bytes]:
    """Communicate with a subprocess under timeout, killing and reaping it on timeout or cancellation."""
    try:
        return await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except BaseException:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        try:
            await proc.wait()
        except BaseException:
            pass
        raise


def _host_cpus() -> int | None:
    cpus = os.cpu_count()
    return cpus if isinstance(cpus, int) and cpus >= 1 else None


def _host_ram_mb() -> int | None:
    try:
        pages = os.sysconf("SC_PHYS_PAGES")
        page_size = os.sysconf("SC_PAGE_SIZE")
        if isinstance(pages, int) and isinstance(page_size, int) and pages > 0 and page_size > 0:
            return round((pages * page_size) / (1024 * 1024))
    except (AttributeError, ValueError, OSError):
        pass
    try:
        for line in Path("/proc/meminfo").read_text(encoding="utf-8").splitlines():
            if line.startswith("MemTotal:"):
                kb = int(line.split()[1])
                if kb > 0:
                    return round(kb / 1024)
    except Exception:
        pass
    return None


async def _inspect_container_infra(container_ids: Sequence[str]) -> dict[str, Any]:
    """Inspect Docker container OOMKilled status and effective memory/CPU caps before container removal."""
    record: dict[str, Any] = {
        "host_cpus": _host_cpus(),
        "host_ram_mb": _host_ram_mb(),
        "oom_killed": None,
        "container_mem_limit_mb": None,
        "container_mem_reservation_mb": None,
        "container_cpus": None,
        "containers_inspected": 0,
    }
    failed_inspect: list[str] = []
    inspect_errors: list[str] = []
    for cid in container_ids:
        cid = cid.strip()
        if not cid:
            continue
        try:
            proc = await asyncio.create_subprocess_exec(
                "docker",
                "inspect",
                "--format",
                "{{.State.OOMKilled}} {{.HostConfig.Memory}} {{.HostConfig.MemoryReservation}} {{.HostConfig.NanoCpus}}",
                cid,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            out_b, _ = await _communicate_bounded(proc, timeout=15)
            if proc.returncode != 0:
                failed_inspect.append(cid)
                continue
            parts = out_b.decode("utf-8", errors="replace").strip().split()
            record["containers_inspected"] += 1
            if parts and parts[0].lower() == "true":
                record["oom_killed"] = True
            elif record["oom_killed"] is None:
                record["oom_killed"] = False
            if len(parts) >= 2 and parts[1].isdigit() and int(parts[1]) > 0:
                record["container_mem_limit_mb"] = round(int(parts[1]) / (1024 * 1024))
            if len(parts) >= 3 and parts[2].isdigit() and int(parts[2]) > 0:
                record["container_mem_reservation_mb"] = round(int(parts[2]) / (1024 * 1024))
            if len(parts) >= 4 and parts[3].isdigit() and int(parts[3]) > 0:
                record["container_cpus"] = round(int(parts[3]) / 1e9, 2)
        except Exception as exc:
            inspect_errors.append((str(exc) or type(exc).__name__)[:300])
    if failed_inspect:
        inspect_errors.append(f"docker inspect failed for: {', '.join(failed_inspect)}")
    if inspect_errors:
        record["inspect_error"] = "; ".join(inspect_errors)[:300]
    return record


def _apply_cap_drop(
    cap_drop: Any, kwargs: dict[str, Any], *, err_prefix: str = "HE-FRONTIER-004 cap_drop"
) -> tempfile.TemporaryDirectory[str] | None:
    """Write a compose override dropping capabilities on service main and append it to extra_docker_compose."""
    if cap_drop is None:
        return None
    if not isinstance(cap_drop, list) or not all(isinstance(c, str) and bool(c) and c.isupper() for c in cap_drop):
        raise RuntimeError(f"{err_prefix} must be a list of capability names")
    if not cap_drop:
        return None
    tmp = tempfile.TemporaryDirectory(prefix="frontier-caps-")
    try:
        path = Path(tmp.name) / "docker-compose-caps.json"
        path.write_text(json.dumps({"services": {"main": {"cap_drop": cap_drop}}}) + "\n")
    except BaseException:
        tmp.cleanup()
        raise
    kwargs["extra_docker_compose"] = [*(kwargs.get("extra_docker_compose") or []), path]
    return tmp


class CapDropDockerEnvironment(DockerEnvironment):
    """Harbor's plain DockerEnvironment with an optional cap_drop override on service main (non-egress QM runs)."""

    def __init__(self, *args: Any, cap_drop: list[str] | None = None, **kwargs: Any) -> None:
        self._cap_drop_compose = _apply_cap_drop(cap_drop, kwargs)
        try:
            super().__init__(*args, **kwargs)
        except BaseException:
            if self._cap_drop_compose is not None:
                self._cap_drop_compose.cleanup()
            raise


class BlocklistDockerEnvironment(DockerEnvironment):
    _EGRESS_CONTROL_SIDECAR_CONTEXT_PATH = SIDECAR
    _EGRESS_CONTROL_SIDECAR_DOCKER_NAME = "frontier-harbor:egress-blocklist-sidecar"

    @staticmethod
    def _requires_egress_control(*, startup_network_policy: NetworkPolicy, phase_network_policies: Sequence[NetworkPolicy]) -> bool:
        return True

    def __init__(self, *args: Any, workspace_git: bool = False, cap_drop: list[str] | None = None, sandbox_hygiene: bool | dict[str, Any] = False, **kwargs: Any) -> None:
        if sidecar_blocklist() != pinned_blocklist():
            raise RuntimeError("HE-FRONTIER-004 egress-sidecar/blocklist.txt differs from pin.json egress.blocklist")
        self._workspace_git = workspace_git is True
        # Under Harbor's gost blocklist sidecar, transparent TCP interception answers port-443 SYNs on the sidecar
        # before SNI filtering, and benchmark images do not pin TZ=UTC by default. Default opt-in hygiene therefore
        # enforces workspace git hygiene and leaves clock/egress probes to explicit dict options.
        base_defaults: dict[str, Any] = {"skip_clock": True, "check_egress": False, **({"repo": "."} if self._workspace_git else {})}
        self._sandbox_hygiene: dict[str, Any] | None = _normalize_sandbox_hygiene_cfg(
            sandbox_hygiene,
            defaults=base_defaults,
            require_dict_hint=None if self._workspace_git else "sandbox_hygiene=True on BlocklistDockerEnvironment requires workspace_git=True (or pass a dict with repo/cutoff_commit/check_egress)",
        )
        self._cap_drop_compose = _apply_cap_drop(cap_drop, kwargs)
        try:
            super().__init__(*args, **kwargs)
            if not self._enable_egress_control:
                raise RuntimeError(
                    "HE-FRONTIER-004 the egress blocklist sidecar cannot run here (Windows container, or a kernel without "
                    "nftables fib inet support), so the trial would run unblocked; run on the pinned Ubicloud image"
                )
        except BaseException:
            if self._cap_drop_compose is not None:
                self._cap_drop_compose.cleanup()
            raise

    async def start(self, force_build: bool) -> None:
        """With the kwarg workspace_git (frontier_settings.WORKSPACE_GIT, internal-task's setup, opt-in per preregistration), once
        the containers are up: the task container's working directory becomes a git repository with one fixed commit and
        a local bare origin carrying main, before any agent setup and outside the agent timeout, the same for every agent
        and arm (oracle and nop too). An image with no git first gets the pinned static git (pin.json git_static). It
        writes git-setup.json into the trial's agent log directory, and a failed setup stops the trial (HE-FRONTIER-016)."""
        await super().start(force_build)
        if self._workspace_git:
            await self._setup_workspace_git()
        if self._sandbox_hygiene is not None:
            await run_container_sandbox_hygiene(self, self._sandbox_hygiene, Path(self.trial_paths.agent_dir) / SANDBOX_HYGIENE_FILE)

    async def _capture_container_infra(self) -> None:
        """Inspect container OOMKilled and applied limits before Harbor deletes the container."""
        cids: list[str] = []
        try:
            run_compose = getattr(self, "_run_docker_compose_command", None)
            if callable(run_compose):
                res = await run_compose(["ps", "-aq", "main"], check=False)
                stdout = getattr(res, "stdout", "") or ""
                cids = [line.strip() for line in stdout.splitlines() if line.strip()]
            if not cids and getattr(self, "session_id", None):
                sid = str(self.session_id).lower().replace(".", "")
                proc = await asyncio.create_subprocess_exec(
                    "docker",
                    "ps",
                    "-aq",
                    "--filter",
                    f"label=com.docker.compose.project={sid}",
                    "--filter",
                    "label=com.docker.compose.service=main",
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
                out_b, _ = await _communicate_bounded(proc, timeout=15)
                if proc.returncode == 0:
                    cids = [line.strip() for line in out_b.decode("utf-8", errors="replace").splitlines() if line.strip()]
            record = await _inspect_container_infra(cids)
        except Exception as exc:
            record = {"host_cpus": _host_cpus(), "host_ram_mb": _host_ram_mb(), "oom_killed": None, "container_mem_limit_mb": None, "container_mem_reservation_mb": None, "container_cpus": None, "containers_inspected": 0, "inspect_error": (str(exc) or type(exc).__name__)[:300]}
        try:
            # Write to host-only trial_dir (never agent-writable agent_dir / /logs/agent) with O_NOFOLLOW.
            out_dir = getattr(self.trial_paths, "trial_dir", None) or Path(self.trial_paths.agent_dir).parent
            _write_json_nofollow(Path(out_dir) / CONTAINER_INFRA_FILE, record)
        except Exception:
            pass

    async def stop(self, delete: bool) -> None:
        # Telemetry must never block teardown: super().stop(delete) and compose cleanup run in finally even on CancelledError.
        try:
            await self._capture_container_infra()
        finally:
            try:
                await super().stop(delete)
            finally:
                res_tmp = getattr(self, "_week_resources_compose", None)
                if res_tmp is not None:
                    res_tmp.cleanup()
                    self._week_resources_compose = None

    async def _setup_workspace_git(self) -> None:
        started = time.monotonic()
        provided = None
        try:
            probe = await self.exec(command="command -v git || true", user="root", timeout_sec=30)
            provided = "image" if (probe.stdout or "").strip() else "injected"
            if provided == "injected":
                await self.exec(command=f"mkdir -p {fs.GIT_STATIC['install_dir']}", user="root", timeout_sec=30)
                await self.upload_dir(await asyncio.to_thread(fs.static_git_dir), fs.GIT_STATIC["install_dir"])
                linked = await self.exec(command=fs.static_git_link_command(), user="root", timeout_sec=60)
                if linked.return_code != 0:
                    raise RuntimeError(f"linking the static git exited {linked.return_code}: {(linked.stderr or linked.stdout or '').strip()[-300:]}")
            res = await self.exec(command=fs.workspace_git_script(), user="root", timeout_sec=fs.GIT_SETUP_TIMEOUT_SEC)
            record = fs.workspace_git_record(res.stdout, res.return_code, time.monotonic() - started, git_provided=provided)
        except Exception as e:
            record = fs.workspace_git_record(None, None, time.monotonic() - started, f"{type(e).__name__}: {e}", git_provided=provided)
        log = Path(self.trial_paths.agent_dir) / fs.GIT_SETUP_FILE
        log.parent.mkdir(parents=True, exist_ok=True)
        log.write_text(json.dumps(record, indent=2) + "\n")
        if "error" in record:
            image = self.task_env_config.docker_image or self.environment_name
            raise RuntimeError(f"HE-FRONTIER-016 workspace git setup failed: image {image}, exit {record['exit']}, log {log}: {record['error']}")
        if self._sandbox_hygiene is not None:
            # workspace_git_script creates an initial commit and runs git fetch, leaving setup reflogs, FETCH_HEAD, and COMMIT_EDITMSG.
            clean = await self.exec(
                command='set -eu; gd=$(git -c safe.directory="*" rev-parse --git-dir); rm -rf "$gd/logs" "$gd/FETCH_HEAD" "$gd/COMMIT_EDITMSG"',
                user="root",
                timeout_sec=30,
            )
            if clean.return_code != 0:
                raise RuntimeError(
                    f"HE-SANDBOX-001 failed to clean workspace_git setup metadata (exit {clean.return_code}): {(clean.stderr or clean.stdout or '')[:300]}"
                )


class CursorBlocklistDockerEnvironment(BlocklistDockerEnvironment):
    _EGRESS_CONTROL_SIDECAR_DOCKER_NAME = "frontier-harbor:egress-blocklist-sidecar-cursor"

    @classmethod
    def _egress_control_sidecar_dockerfile_path(cls) -> Path:
        return SIDECAR / "Dockerfile.cursor"

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        if sidecar_blocklist("blocklist-cursor.txt") != pinned_cursor_blocklist():
            raise RuntimeError("HE-FRONTIER-004 egress-sidecar/blocklist-cursor.txt differs from pin.json egress.cursor_cells.blocklist")
        super().__init__(*args, **kwargs)


class SourceBlocklistDockerEnvironment(BlocklistDockerEnvironment):
    """A second task source's blocklist (egress_blocklist.py)."""

    def __init__(self, *args: Any, task_source: str, **kwargs: Any) -> None:
        self._source_sidecar, _ = render_sidecar(task_source)
        self._source_sidecar_name = "frontier-harbor:egress-blocklist-" + task_source
        super().__init__(*args, **kwargs)

    async def _ensure_egress_control_sidecar_image_built(self) -> None:
        self._env_vars.egress_control_sidecar_image_name = await ensure_docker_image_built(
            docker_name=self._source_sidecar_name,
            docker_build_context=self._source_sidecar,
            dockerfile_path=self._source_sidecar / "Dockerfile",
            build_args={},
            platform=await default_docker_platform(),
            logger=self.logger,
        )


class ProxyOnlyDockerEnvironment(SourceBlocklistDockerEnvironment):
    """A second task source where the agent reaches our metering proxy and nothing else (plan.ts agent_network). Setup still runs
    under the source's blocklist, because the harness is installed then and no model has started. task.toml's [agent] rule closes
    everything but the proxy's address when the agent starts; this class then proves it from inside the task container, and
    stops the trial (HE-FRONTIER-018) when the proxy does not answer or a public address does. Once closed it never opens
    again: Harbor puts the setup's rule back after each phase, so something the agent left running would otherwise get out."""

    PROXY_PORT = 8790
    OTHER_PORT = 8792  # vm-run.sh answers here for the machine itself; its containers must not get through
    CLOSED_TO = ("https://pypi.org/", "https://registry.npmjs.org/", "https://index.crates.io/config.json", "https://repo.maven.apache.org/maven2/", "https://github.com/", "https://cdn.jsdelivr.net/", "http://1.1.1.1/")

    _closed = False

    async def _apply_network_policy(self, network_policy: NetworkPolicy) -> None:
        from harbor.models.task.config import NetworkMode

        if network_policy.network_mode == NetworkMode.PUBLIC and self._closed:
            network_policy = NetworkPolicy(network_mode=NetworkMode.NO_NETWORK)
        await super()._apply_network_policy(network_policy)
        if network_policy.network_mode == NetworkMode.ALLOWLIST:
            self._closed = True
            await self._prove_closed(network_policy.allowed_hosts)

    async def _prove_closed(self, hosts: Sequence[str]) -> None:
        script = "for a in \"$@\"; do printf '%s %s\\n' \"$(curl -ks -m 8 -o /dev/null -w '%{http_code}' \"$a\")\" \"$a\"; done"
        targets = [f"http://{host}:{self.PROXY_PORT}/__proxy/status" for host in hosts] + [f"http://{host}:{self.OTHER_PORT}/" for host in hosts] + list(self.CLOSED_TO)
        res = await self.exec(command=" ".join(shlex.quote(a) for a in ("bash", "-c", script, "probe", *targets)), user="root", timeout_sec=120)
        seen = [line.split(" ", 1) for line in (res.stdout or "").splitlines() if " " in line]
        answered = [a for code, a in seen if code != "000"]
        ok = [a for _, a in seen] == targets and answered == targets[: len(hosts)] and all(code == "200" for code, _ in seen[: len(hosts)])
        _write_json_nofollow(Path(self.trial_paths.trial_dir) / "agent-network.json", {"allowed": list(hosts), "seen": seen, "ok": ok})
        if not ok:
            raise RuntimeError(f"HE-FRONTIER-018 while the agent works only {', '.join(targets[: len(hosts)])} may answer; these did: {', '.join(f'{a} ({code})' for code, a in seen if code != '000') or 'none'}")


class WeekDockerEnvironment(SourceBlocklistDockerEnvironment):
    def __init__(self, *args: Any, week: dict[str, Any], **kwargs: Any) -> None:
        for key in ("repo", "base_commit", "install"):
            if not isinstance(week.get(key), str) or not week[key]:
                raise RuntimeError(f"HE-WEEK-001 the week environment needs week.{key}")
        self._week = week
        self._source_sidecar, digest = render_sidecar(WEEK_SOURCE, extra=list(week.get("blocklist_add") or []))
        self._source_sidecar_name = f"frontier-harbor:egress-blocklist-{WEEK_SOURCE}-{digest[:12]}"
        # Normalize sandbox_hygiene once across top-level kwargs and week.sandbox_hygiene, suppressing parent pre-install execution.
        top_hygiene = kwargs.pop("sandbox_hygiene", False)
        week_hygiene = week.get("sandbox_hygiene")
        if week_hygiene is not None and week_hygiene is not False:
            merged_opt: Any = {**(top_hygiene if isinstance(top_hygiene, dict) else {}), **(week_hygiene if isinstance(week_hygiene, dict) else {})} if (isinstance(top_hygiene, dict) or isinstance(week_hygiene, dict)) else True
        elif top_hygiene is not None and top_hygiene is not False:
            merged_opt = top_hygiene
        else:
            merged_opt = False
        self._week_sandbox_hygiene: dict[str, Any] | None = _normalize_sandbox_hygiene_cfg(
            merged_opt,
            defaults={"repo": week["repo"], "cutoff_commit": week["base_commit"], "skip_clock": True, "check_egress": False},
        )
        # QM's week cell: the task container is QM's sandbox, which QM runs without these capabilities.
        self._week_compose = None
        self._week_resources_compose = None
        try:
            self._week_compose = _apply_cap_drop(week.get("cap_drop"), kwargs, err_prefix="HE-WEEK-001 week.cap_drop")
            self._week_resources_compose = _apply_resource_limits(
                week.get("resource_limits"), kwargs, err_prefix="HE-WEEK-001 week.resource_limits"
            )
            BlocklistDockerEnvironment.__init__(self, *args, sandbox_hygiene=False, **kwargs)
        except BaseException:
            if self._week_resources_compose is not None:
                self._week_resources_compose.cleanup()
            if self._week_compose is not None:
                self._week_compose.cleanup()
            raise

    async def start(self, force_build: bool) -> None:
        await super().start(force_build)
        w = self._week
        repo = shlex.quote(w["repo"])
        started = time.monotonic()
        head = await self.exec(command=f"git -C {repo} rev-parse HEAD 2>&1; git -C {repo} status --porcelain --ignored 2>&1 | head -20", user="root", timeout_sec=60)
        lines = (head.stdout or "").splitlines()
        record: dict[str, Any] = {"repo": w["repo"], "head": lines[0] if lines else None, "base_commit": w["base_commit"], "dirt_before_install": lines[1:]}
        if w.get("cap_drop"):
            record["cap_drop"] = w["cap_drop"]
        if record["head"] != w["base_commit"]:
            record["error"] = f"the repository is at {record['head']}, not the ticket's base {w['base_commit']}"
        else:
            res = await self.exec(command=f"cd {repo} && {w['install']}", user="root", timeout_sec=int(w.get("install_timeout_sec") or 1800))
            record.update({"install": w["install"], "install_exit": res.return_code, "install_tail": ((res.stdout or "") + (res.stderr or ""))[-2000:]})
            if res.return_code != 0:
                record["error"] = f"the window's offline install exited {res.return_code}"
        record["seconds"] = round(time.monotonic() - started, 1)
        log = Path(self.trial_paths.agent_dir) / "week-environment.json"
        log.parent.mkdir(parents=True, exist_ok=True)
        log.write_text(json.dumps(record, indent=2) + "\n")
        if "error" in record:
            raise RuntimeError(f"HE-WEEK-005 {record['error']} ({log})")
        if self._week_sandbox_hygiene is not None:
            await run_container_sandbox_hygiene(self, self._week_sandbox_hygiene, Path(self.trial_paths.agent_dir) / SANDBOX_HYGIENE_FILE)
