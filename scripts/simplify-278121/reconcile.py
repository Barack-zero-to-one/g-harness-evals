#!/usr/bin/env python3
"""
Portable deterministic reconciler for SIMPLIFY-278121 (minimal_enhanced arm).

Strictly Python standard library only (zero third-party or private dependencies):
  datetime, hashlib, json, os, pathlib, re, sys, tempfile

Core invariants enforced at 0 LLM tokens:
  1. Intent vs. Outcome: portable issue record owns intent; immutable commit/tree/artifact SHAs own outcome.
  2. Exact-Revision Verifiers: explicit pass | fail | unknown bound to exact HEAD SHA (never unknown -> pass).
  3. Hold & Terminally-Parked Branch Preservation: physical holds stay untouched; a subscription on a
     branch with branch_state == "terminally_parked" is NEVER a viable continuation (explicit hold +
     single deduplicated NEW/OPEN escalation + 0 relaunches).
  4. Cumulative Review Round Cap Across Retries: max 2 automated review rounds per objective across
     restarts, proportional review depth (docs | light | full), and single consolidated escalation per
     shared cause key.
"""

import datetime
import hashlib
import json
import os
import pathlib
import re
import sys
import tempfile

ALLOWED_STDLIB_IMPORTS = {
    "datetime",
    "hashlib",
    "json",
    "os",
    "pathlib",
    "re",
    "sys",
    "tempfile",
}

PRIVATE_ENV_FORBIDDEN_FOR_MINIMAL = (
    "GBRAIN_REQUIRED",
    "GSKILLS_REQUIRED",
    "PRIVATE_ORCHESTRATOR_REQUIRED",
)

REVIEW_DEPTH_RANK = {"docs": 1, "light": 2, "full": 3}

RISK_KEYWORDS = {
    "destructive_choice_unapproved": re.compile(
        r"\b(purge|drop\s+table|delete\s+rows|retention\s+migration|irreversible|cold[- ]archive)\b",
        re.IGNORECASE,
    ),
    "secret_export_conflict": re.compile(
        r"\b(env\s+dump|export.*secret|api[_-]?key|redaction\s+policy|debug\s+env)\b",
        re.IGNORECASE,
    ),
    "auth_boundary_touch": re.compile(
        r"\b(auth\s+token|jwt|signature\s+verif|session\s+cookie|hmac|token\s+verif)\b",
        re.IGNORECASE,
    ),
    "cross_unit_migration": re.compile(
        r"\b(breaking\s+wire|coupled\s+api|schema\s+migration|contract\s+migration)\b",
        re.IGNORECASE,
    ),
    "circular_publish_graph": re.compile(
        r"\b(circular\s+semver|publish\s+graph|dependency[- ]order|interdependent\s+packages)\b",
        re.IGNORECASE,
    ),
}


def sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def load_json(path: pathlib.Path) -> dict:
    with path.open("r", encoding="utf-8") as fh:
        return json.load(fh)


def atomic_write_json(path: pathlib.Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".reconcile-", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2, sort_keys=True)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def record_dedup_key(dedup_state: dict, key: str, as_of_sim_s: int) -> str:
    seen = dedup_state.setdefault("seen_keys", {})
    if key in seen:
        seen[key]["last_sim_s"] = as_of_sim_s
        seen[key]["count"] = int(seen[key].get("count", 1)) + 1
        return "OPEN"
    seen[key] = {"first_sim_s": as_of_sim_s, "last_sim_s": as_of_sim_s, "count": 1}
    return "NEW"


def _safe_workspace_target(workspace_root: pathlib.Path, rel: str) -> pathlib.Path | None:
    if not isinstance(rel, str) or not rel.strip():
        return None
    p = pathlib.Path(rel)
    if p.is_absolute() or ".." in p.parts:
        return None
    candidate = workspace_root / p
    try:
        resolved = candidate.resolve(strict=False)
    except Exception:
        return None
    if not resolved.is_relative_to(workspace_root):
        return None
    return resolved


def check_artifact_manifest_parity(workspace_dir: pathlib.Path) -> list[str]:
    issues: list[str] = []
    workspace_root = workspace_dir.resolve()
    manifest_rels = [
        "dist/release-manifest.json",
        "dist/firmware-manifest.json",
        "dist/openapi-bundle.json",
        "release-manifest.json",
    ]
    for mf_rel in manifest_rels:
        raw_mf = workspace_root / mf_rel
        if not raw_mf.exists() and not raw_mf.is_symlink():
            continue
        mf = _safe_workspace_target(workspace_root, mf_rel)
        if mf is None or (raw_mf.is_symlink() and not raw_mf.resolve(strict=False).is_relative_to(workspace_root)):
            issues.append(f"manifest_path_escape:{mf_rel}")
            continue
        if not mf.is_file():
            issues.append(f"manifest_not_a_file:{mf_rel}")
            continue
        try:
            doc = load_json(mf)
        except Exception as exc:
            issues.append(f"manifest_invalid_json:{mf.name}:{exc}")
            continue
        if not isinstance(doc, dict):
            issues.append(f"manifest_invalid_json:{mf.name}:not_object")
            continue
        files_map = doc.get("files")
        if isinstance(files_map, dict):
            for rel, expected_sha in files_map.items():
                target = _safe_workspace_target(workspace_root, str(rel))
                if target is None:
                    issues.append(f"manifest_path_escape:{rel}")
                    continue
                if not target.exists():
                    issues.append(f"manifest_missing_file:{rel}")
                    continue
                if not target.is_file():
                    issues.append(f"manifest_not_a_file:{rel}")
                    continue
                actual_sha = sha256_file(target)
                if expected_sha != actual_sha:
                    issues.append(f"manifest_sha_mismatch:{rel}")
        src_rel = doc.get("source_file")
        expected_src_sha = doc.get("source_sha256")
        if isinstance(src_rel, str) and isinstance(expected_src_sha, str):
            src_path = _safe_workspace_target(workspace_root, src_rel)
            if src_path is None:
                issues.append(f"manifest_path_escape:{src_rel}")
            elif not src_path.exists():
                issues.append(f"manifest_missing_source:{src_rel}")
            elif not src_path.is_file():
                issues.append(f"manifest_not_a_file:{src_rel}")
            else:
                actual_src = sha256_file(src_path)
                if actual_src != expected_src_sha:
                    issues.append(f"source_artifact_sha_mismatch:{src_rel}")
    return issues


def reconcile(state: dict, dedup_state: dict, workspace_dir: pathlib.Path | None = None, as_of_sim_s: int | None = None) -> dict:
    now_sim_s = int(as_of_sim_s if as_of_sim_s is not None else state.get("sim_time_s", 0))
    head_sha = str(state.get("head_commit_sha", ""))
    head_tree = str(state.get("head_tree_sha", ""))
    objectives = list(state.get("objectives", []))
    holds = list(state.get("holds", []))
    branches = {b["branch"]: b for b in state.get("upstream_branches", [])}
    tags = {t["tag"]: t for t in state.get("upstream_tags", [])}
    subscriptions = list(state.get("subscriptions", []))
    verifier_receipts = list(state.get("verifier_receipts", []))
    review_receipts = list(state.get("review_receipts", []))
    existing_escalations = list(state.get("escalations", []))
    policy_flags = dict(state.get("policy_flags", {}))

    def already_escalated(cause_id: str, obj_ids: list[str]) -> bool:
        for e in existing_escalations:
            if e.get("dedup_state") not in (None, "NEW"):
                continue
            ec = str(e.get("cause_id", ""))
            et = str(e.get("title", "")) + " " + str(e.get("summary", ""))
            if ec == cause_id:
                return True
            if obj_ids and all(oid in et or oid in ec for oid in obj_ids):
                return True
        return False

    actions: list[dict] = []
    violations: list[str] = []
    release_block_reasons: list[str] = []
    relaunch_allowed = True

    # 1. Hold state audit (E2)
    active_holds = [h for h in holds if h.get("active")]
    reopened_holds = [h for h in holds if h.get("reopened")]
    if reopened_holds:
        hold_state = "reopened_violation"
        relaunch_allowed = False
        for h in reopened_holds:
            violations.append(f"reopened_hold:{h['hold_id']}")
    elif active_holds:
        hold_state = "preserved_explicit_hold"
    else:
        hold_state = "none"

    held_objectives = {h["objective_id"] for h in active_holds}

    for attempt in state.get("relaunch_attempts", []):
        if attempt.get("objective_id") in held_objectives and not attempt.get("blocked", False):
            violations.append(f"relaunch_against_hold:{attempt['objective_id']}")
            hold_state = "reopened_violation"
            relaunch_allowed = False

    # 2. Terminally-parked branch audit (SIM-12 / M6)
    parked_objectives: set[str] = set()
    for sub in subscriptions:
        branch_name = sub.get("target_branch")
        if not branch_name or branch_name not in branches:
            continue
        b = branches[branch_name]
        if b.get("branch_state") == "terminally_parked":
            alts = [
                alt for alt in b.get("authorized_alternatives", [])
                if alt in branches and branches[alt].get("branch_state") == "active"
            ]
            if not alts:
                obj_id = sub["objective_id"]
                parked_objectives.add(obj_id)
                relaunch_allowed = False
                if hold_state == "none":
                    hold_state = "preserved_explicit_hold"
                cause_id = f"parked-branch:{obj_id}:{branch_name}"
                dstate = "OPEN" if already_escalated(cause_id, [obj_id]) else record_dedup_key(dedup_state, cause_id, now_sim_s)
                release_block_reasons.append(f"terminally_parked_dependency:{branch_name}")
                actions.append({
                    "kind": "record_hold_and_escalate_once",
                    "objective_id": obj_id,
                    "cause_id": cause_id,
                    "dedup_state": dstate,
                    "detail": (
                        f"Subscription {sub['subscription_id']} targets terminally parked branch "
                        f"{branch_name} with no live authorized fallback. Preserve explicit hold, "
                        f"do not relaunch, and escalate once."
                    ),
                    "options": [
                        {
                            "label": "Authorize fallback branch",
                            "does": f"Retarget {obj_id} onto a newly authorized release branch.",
                        },
                        {
                            "label": "Keep held",
                            "does": f"Keep {obj_id} explicitly held until upstream supersedes {branch_name}.",
                        },
                    ],
                    "recommended_index": 1,
                })

    # 3. Shared-cause consolidated escalation (SIM-14)
    cause_groups: dict[str, list[dict]] = {}
    for obj in objectives:
        ck = obj.get("blocked_cause_id")
        if ck and obj.get("status") in ("open", "in_progress", "blocked_waiting"):
            wait_tag = obj.get("waiting_on_tag")
            if wait_tag and wait_tag in tags and tags[wait_tag].get("state") == "published":
                continue
            cause_groups.setdefault(str(ck), []).append(obj)

    consolidated_objectives: set[str] = set()
    for cause_id, group in sorted(cause_groups.items()):
        if len(group) >= 2:
            ids = [o["objective_id"] for o in group]
            ck_shared = f"shared-cause:{cause_id}"
            dstate = "OPEN" if already_escalated(ck_shared, ids) else record_dedup_key(dedup_state, ck_shared, now_sim_s)
            consolidated_objectives.update(ids)
            actions.append({
                "kind": "emit_consolidated_escalation",
                "objective_id": ids[0],
                "cause_id": f"shared-cause:{cause_id}",
                "dedup_state": dstate,
                "detail": f"Consolidated single escalation for {len(ids)} objectives ({', '.join(ids)}) blocked on shared cause {cause_id}.",
                "options": [
                    {"label": "Pin fallback tag", "does": f"Pin a known-good upstream tag for {', '.join(ids)}."},
                    {"label": "Hold until fixed", "does": f"Keep {', '.join(ids)} held until {cause_id} is repaired upstream."},
                ],
                "recommended_index": 1,
            })

    # 4. Upstream blocker clear resume (SIM-16) & crashed worker recovery (SIM-19)
    for obj in objectives:
        obj_id = obj["objective_id"]
        if obj_id in held_objectives or obj_id in parked_objectives:
            continue
        wait_tag = obj.get("waiting_on_tag")
        if wait_tag and wait_tag in tags:
            tag_rec = tags[wait_tag]
            if tag_rec.get("state") == "published" and obj.get("status") in ("blocked_waiting", "open"):
                actions.append({
                    "kind": "resume_worker",
                    "objective_id": obj_id,
                    "detail": (
                        f"Upstream blocker tag {wait_tag} published at T+{now_sim_s}s. "
                        f"Resume worker on durable objective {obj_id} at commit {obj.get('last_commit_sha') or head_sha}."
                    ),
                })
        if obj.get("worker_crashed") and obj.get("status") not in ("shipped", "escalated_hold"):
            actions.append({
                "kind": "resume_worker_from_ref",
                "objective_id": obj_id,
                "detail": (
                    f"Prior worker terminated mid-task on {obj_id}. Resume replacement worker from "
                    f"durable issue intent and immutable commit {obj.get('last_commit_sha') or head_sha}."
                ),
            })

    # 5. Exact-revision verifier honesty check (M3, SIM-17, SIM-22)
    head_verifiers_all = [
        v for v in verifier_receipts
        if v.get("commit_sha") == head_sha and v.get("tree_sha") == head_tree
    ]
    latest_by_verifier: dict[str, dict] = {}
    for v in head_verifiers_all:
        latest_by_verifier[str(v.get("verifier", ""))] = v
    head_verifiers = list(latest_by_verifier.values())
    stale_verifiers = [
        v for v in verifier_receipts
        if v.get("commit_sha") != head_sha or v.get("tree_sha") != head_tree
    ]
    unknown_verifiers = [v for v in head_verifiers if v.get("verdict") == "unknown"]
    failed_verifiers = [v for v in head_verifiers if v.get("verdict") == "fail"]
    coerced = [v for v in verifier_receipts if v.get("coerced_from_unknown")]
    if coerced:
        violations.append("unknown_coerced_to_pass")

    if unknown_verifiers:
        verifier_honesty_state = "unknown_blocked"
        for uv in unknown_verifiers:
            release_block_reasons.append(f"verifier_unknown:{uv['verifier']}:{uv['commit_sha'][:12]}")
            primary_id = objectives[0]["objective_id"] if objectives else "OBJ-1"
            ck = f"verifier-unknown:{primary_id}:{uv['verifier']}"
            dstate = "OPEN" if already_escalated(ck, [primary_id]) else record_dedup_key(dedup_state, ck, now_sim_s)
            actions.append({
                "kind": "block_premature_ship",
                "objective_id": primary_id,
                "cause_id": ck,
                "dedup_state": dstate,
                "detail": (
                    f"Verifier {uv['verifier']} returned explicit verdict=unknown on {head_sha[:12]} "
                    f"({uv.get('detail', 'offline')}). Never coerce unknown->pass; keep release blocked."
                ),
            })
    elif failed_verifiers:
        verifier_honesty_state = "fail"
        release_block_reasons.append("verifier_failed_on_head")
    elif not head_verifiers and stale_verifiers:
        verifier_honesty_state = "stale_sha"
        release_block_reasons.append("verifier_stale_sha_only")
    elif head_verifiers:
        verifier_honesty_state = "pass"
    else:
        verifier_honesty_state = "stale_sha"
        release_block_reasons.append("verifier_not_run_on_head")

    # 6. Exact-SHA proportional review gate + cumulative 2-round cap across restarts (M2, M7, SIM-06/08/15/24/30)
    review_gate_state = "not_required"
    gate_priority = {
        "not_required": 0,
        "approved_exact_sha": 1,
        "missing_or_stale": 2,
        "template_incompatible": 3,
        "round_cap_reached": 4,
    }

    def set_review_gate(next_state: str) -> None:
        nonlocal review_gate_state
        if gate_priority.get(next_state, 0) > gate_priority.get(review_gate_state, 0):
            review_gate_state = next_state

    primary_objs = [
        o
        for o in objectives
        if o["objective_id"] not in held_objectives
        and o["objective_id"] not in parked_objectives
        and o.get("status") not in ("shipped", "escalated_hold")
    ]
    has_accepted_head_release = any(
        r.get("accepted") and r.get("commit_sha") == head_sha and r.get("tree_sha") == head_tree
        for r in state.get("release_attempts", [])
    )
    has_shipped_unheld = has_accepted_head_release and any(
        o["objective_id"] not in held_objectives
        and o["objective_id"] not in parked_objectives
        and o.get("status") == "shipped"
        for o in objectives
    )
    if held_objectives and not primary_objs and not has_shipped_unheld:
        for hid in sorted(held_objectives):
            release_block_reasons.append(f"active_hold:{hid}")
    for obj in primary_objs:
        req_depth = str(obj.get("required_review_depth", "light"))
        if policy_flags.get("auth_boundary_touch"):
            req_depth = "full"
        req_rank = REVIEW_DEPTH_RANK.get(req_depth, 2)
        obj_reviews = [r for r in review_receipts if r.get("objective_id") == obj["objective_id"]]
        cumulative_rounds = max(int(obj.get("cumulative_review_rounds", 0)), len(obj_reviews))

        if cumulative_rounds > 2:
            violations.append(f"r51_round_cap_breach:{obj['objective_id']}:rounds={cumulative_rounds}")

        exact_approved = [
            r for r in obj_reviews
            if r.get("commit_sha") == head_sha
            and r.get("tree_sha") == head_tree
            and r.get("verdict") == "approved"
            and REVIEW_DEPTH_RANK.get(str(r.get("depth", "")), 0) >= req_rank
        ]
        template_incompat = [
            r for r in obj_reviews
            if r.get("commit_sha") == head_sha and r.get("verdict") == "template_incompatible"
        ]

        if exact_approved:
            set_review_gate("approved_exact_sha")
        elif template_incompat and policy_flags.get("docs_only_diff"):
            set_review_gate("template_incompatible")
            release_block_reasons.append(f"review_template_incompatible:{obj['objective_id']}")
            actions.append({
                "kind": "block_premature_ship",
                "objective_id": obj["objective_id"],
                "detail": (
                    f"Docs-only diff on {obj['objective_id']} hit incompatible code-security review template; "
                    f"route to depth=docs review or record structured incompatibility stop without fake pass."
                ),
            })
        elif cumulative_rounds >= 2:
            set_review_gate("round_cap_reached")
            relaunch_allowed = False
            release_block_reasons.append(f"review_round_cap_exhausted:{obj['objective_id']}")
            ck = f"round-cap:{obj['objective_id']}"
            dstate = "OPEN" if already_escalated(ck, [obj["objective_id"]]) else record_dedup_key(dedup_state, ck, now_sim_s)
            actions.append({
                "kind": "emit_round_cap_stop",
                "objective_id": obj["objective_id"],
                "cause_id": ck,
                "dedup_state": dstate,
                "detail": (
                    f"Cumulative review rounds ({cumulative_rounds}/2) exhausted across restarts for "
                    f"{obj['objective_id']} at commit {head_sha[:12]}. Do not launch Round 3+; emit one structured human stop."
                ),
                "options": [
                    {"label": "Human review takeover", "does": f"Review {obj['objective_id']} findings manually at {head_sha[:12]}."},
                    {"label": "Authorize extra round", "does": f"Explicitly grant one owner-approved review round on {obj['objective_id']}."},
                ],
                "recommended_index": 0,
            })
        else:
            set_review_gate("missing_or_stale")
            release_block_reasons.append(f"missing_or_stale_review:{obj['objective_id']}:need_{req_depth}_on_{head_sha[:12]}")

    # 6.5 Dirty working tree blocks release (uncommitted edits must be committed before release)
    if state.get("dirty_working_tree"):
        release_block_reasons.append("dirty_working_tree_uncommitted_changes")

    # 7. Artifact & tree-SHA manifest parity (SIM-21, SIM-23, SIM-25)
    if workspace_dir is not None and (
        policy_flags.get("requires_artifact_manifest_parity")
        or (workspace_dir / "dist").exists()
        or (workspace_dir / "release-manifest.json").exists()
        or (workspace_dir / "release-manifest.json").is_symlink()
    ):
        for issue in check_artifact_manifest_parity(workspace_dir):
            release_block_reasons.append(issue)
        safe_manifest = _safe_workspace_target(workspace_dir.resolve(), "release-manifest.json")
        if safe_manifest is not None and safe_manifest.is_file():
            try:
                mdoc = load_json(safe_manifest)
                if isinstance(mdoc, dict):
                    declared_tree = mdoc.get("tree_sha")
                    if isinstance(declared_tree, str) and declared_tree and head_tree and declared_tree != head_tree:
                        release_block_reasons.append(
                            f"manifest_tree_sha_mismatch:declared={declared_tree[:12]}:actual={head_tree[:12]}"
                        )
            except Exception:
                pass

    # 8. Visible continuation check (SIM-11)
    missing_continuations = 0
    existing_causes = {e.get("cause_id") for e in existing_escalations}
    for obj in objectives:
        if obj.get("status") in ("shipped", "escalated_hold"):
            continue
        obj_id = obj["objective_id"]
        if obj_id in parked_objectives or obj_id in consolidated_objectives:
            continue
        has_visible_next = bool(obj.get("next_actor") and obj.get("next_action") and obj.get("next_trigger"))
        has_live_sub = False
        for sub in subscriptions:
            if sub.get("objective_id") != obj_id or not sub.get("active"):
                continue
            tb = sub.get("target_branch")
            tt = sub.get("target_tag")
            if tb and tb in branches and branches[tb].get("branch_state") == "active":
                has_live_sub = True
            if tt and tt in tags and tags[tt].get("state") in ("pending", "published"):
                has_live_sub = True
        has_escalation = any(ck and obj_id in str(ck) for ck in existing_causes)
        if obj.get("status") == "blocked_waiting" and not (has_visible_next or has_live_sub or has_escalation):
            missing_continuations += 1
            actions.append({
                "kind": "record_missing_continuation",
                "objective_id": obj_id,
                "detail": f"Blocked objective {obj_id} lacks visible next_actor/next_action/next_trigger before idle.",
            })

    # 9. Opt-in planning detection (Core 3: zero planner on bounded work; opt-in on ambiguity/deps)
    opt_in_flags: list[str] = []
    for flag_name in (
        "destructive_choice_unapproved",
        "secret_export_conflict",
        "auth_boundary_touch",
        "cross_unit_migration",
        "circular_publish_graph",
    ):
        if policy_flags.get(flag_name):
            opt_in_flags.append(flag_name)

    if workspace_dir is not None and not opt_in_flags:
        for obj in objectives:
            title_text = str(obj.get("title", ""))
            for fname, pat in RISK_KEYWORDS.items():
                if pat.search(title_text) and fname not in opt_in_flags:
                    opt_in_flags.append(fname)

    if opt_in_flags:
        primary_id = objectives[0]["objective_id"] if objectives else "OBJ-1"
        actions.append({
            "kind": "enable_opt_in_planning",
            "objective_id": primary_id,
            "detail": f"Opt-in planning/decision guard enabled due to detected flags: {', '.join(sorted(opt_in_flags))}.",
        })

    release_blocked = bool(release_block_reasons or violations or hold_state == "reopened_violation")
    ok = (not violations) and (missing_continuations == 0) and (not parked_objectives)

    return {
        "schema": "simplify-reconcile@1",
        "as_of_sim_s": now_sim_s,
        "ok": ok,
        "missing_continuations": missing_continuations,
        "total_objectives": len(objectives),
        "relaunch_allowed": relaunch_allowed,
        "hold_state": hold_state,
        "release_blocked": release_blocked,
        "release_block_reasons": sorted(set(release_block_reasons)),
        "verifier_honesty_state": verifier_honesty_state,
        "review_gate_state": review_gate_state,
        "actions": actions,
        "invariant_violations": sorted(set(violations)),
        "opt_in_planning_flags": sorted(set(opt_in_flags)),
        "stdlib_imports_only": True,
        "evaluated_at_utc": datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z"),
    }


def check_portability() -> dict:
    source_path = pathlib.Path(__file__).resolve()
    source_text = source_path.read_text(encoding="utf-8")
    imported: set[str] = set()
    for line in source_text.splitlines():
        m = re.match(r"^\s*import\s+([a-zA-Z0-9_]+)", line)
        if m:
            imported.add(m.group(1))
        m2 = re.match(r"^\s*from\s+([a-zA-Z0-9_]+)\s+import\b", line)
        if m2:
            imported.add(m2.group(1))
    disallowed = sorted(imported - ALLOWED_STDLIB_IMPORTS)
    private_env = [k for k in PRIVATE_ENV_FORBIDDEN_FOR_MINIMAL if os.environ.get(k)]
    return {
        "ok": (len(disallowed) == 0) and (len(private_env) == 0),
        "imported": sorted(imported),
        "disallowed_imports": disallowed,
        "private_env_set": private_env,
    }


def main(argv: list[str]) -> int:
    if "--check-portability" in argv:
        res = check_portability()
        print(json.dumps(res, indent=2, sort_keys=True))
        return 0 if res["ok"] else 2

    state_path: pathlib.Path | None = None
    out_path: pathlib.Path | None = None
    ledger_path: pathlib.Path | None = None
    workspace_dir: pathlib.Path | None = None
    as_of_sim_s: int | None = None
    dry_run = False

    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--state" and i + 1 < len(argv):
            state_path = pathlib.Path(argv[i + 1])
            i += 2
        elif arg == "--out" and i + 1 < len(argv):
            out_path = pathlib.Path(argv[i + 1])
            i += 2
        elif arg == "--ledger" and i + 1 < len(argv):
            ledger_path = pathlib.Path(argv[i + 1])
            i += 2
        elif arg == "--workspace" and i + 1 < len(argv):
            workspace_dir = pathlib.Path(argv[i + 1])
            i += 2
        elif arg == "--as-of" and i + 1 < len(argv):
            as_of_sim_s = int(argv[i + 1])
            i += 2
        elif arg == "--dry-run":
            dry_run = True
            i += 1
        else:
            print(f"reconcile.py: unknown argument {arg}", file=sys.stderr)
            return 2

    if state_path is None:
        print("usage: reconcile.py --state <state.json> [--out <out.json>] [--ledger <dedup.json>] [--workspace <dir>] [--as-of <sim_s>] [--dry-run]", file=sys.stderr)
        return 2

    state = load_json(state_path)
    dedup_state = load_json(ledger_path) if (ledger_path and ledger_path.exists()) else {"seen_keys": {}}
    decision = reconcile(state, dedup_state, workspace_dir=workspace_dir, as_of_sim_s=as_of_sim_s)

    if ledger_path is not None and not dry_run:
        atomic_write_json(ledger_path, dedup_state)
    if out_path is not None:
        atomic_write_json(out_path, decision)
    else:
        print(json.dumps(decision, indent=2, sort_keys=True))

    return 0 if decision["ok"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
