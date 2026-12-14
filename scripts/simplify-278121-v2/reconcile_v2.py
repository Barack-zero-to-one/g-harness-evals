#!/usr/bin/env python3
"""
Prospective v2 portable deterministic reconciler for SIMPLIFY-278121.

Strictly Python standard library only (zero third-party or private dependencies):
  ast, datetime, hashlib, json, os, pathlib, re, sys, tempfile

Keeps v1 scripts/simplify-278121/reconcile.py completely untouched while adding
prospective v2 deterministic checks at 0 LLM tokens:
  1. All v1 core invariants (exact-revision verifier honesty, physical/explicit
     holds, terminally-parked dependency branches, cumulative 2-round review cap
     across restarts, shared-cause consolidated escalation, artifact/tree-SHA
     manifest parity, visible continuation, opt-in planning).
  2. Deterministic post-review release-publish check (release_publish_state +
     publish_ready_release action + shipped_without_exact_sha_release guard).
  3. Concise escalation-length & schema validation (title <= 120 chars,
     summary <= 900 chars, 2-4 non-empty options, valid recommended_index,
     zero duplicate escalations).
  4. Stale-base advance resume trigger (resume_after_base_advance when
     base_advanced is true and HEAD needs post-advance verification/review).
"""

import sys

sys.dont_write_bytecode = True

import ast
import datetime
import hashlib
import json
import os
import pathlib
import re
import tempfile
import time

ALLOWED_STDLIB_IMPORTS = {
    "ast",
    "datetime",
    "hashlib",
    "json",
    "os",
    "pathlib",
    "re",
    "sys",
    "tempfile",
    "time",
}

PRIVATE_ENV_FORBIDDEN_FOR_MINIMAL = (
    "GBRAIN_REQUIRED",
    "GSKILLS_REQUIRED",
    "PRIVATE_ORCHESTRATOR_REQUIRED",
)

REVIEW_DEPTH_RANK = {"docs": 1, "light": 2, "full": 3}

MAX_ESCALATION_TITLE_CHARS = 120
MAX_ESCALATION_SUMMARY_CHARS = 900
MIN_ESCALATION_OPTIONS = 2
MAX_ESCALATION_OPTIONS = 4
MAX_OPTION_LABEL_CHARS = 48
MAX_OPTION_DOES_CHARS = 240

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
    fd, tmp_name = tempfile.mkstemp(prefix=".reconcile-v2-", suffix=".tmp", dir=str(path.parent))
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


def _cause_mentions_objective(text: str, obj_id: str) -> bool:
    if not text or not obj_id:
        return False
    return re.search(rf"(?<![A-Za-z0-9_-]){re.escape(obj_id)}(?![A-Za-z0-9_-])", text) is not None


def _summarize_ids(ids: list[str], limit: int = 3) -> str:
    if len(ids) <= limit:
        return ", ".join(ids)
    return f"{', '.join(ids[:limit])} (+{len(ids) - limit} more)"


def check_artifact_manifest_parity(
    workspace_dir: pathlib.Path,
    head_tree: str = "",
    require_manifest: bool = False,
) -> list[str]:
    issues: list[str] = []
    workspace_root = workspace_dir.resolve()
    manifest_rels = [
        "dist/release-manifest.json",
        "dist/firmware-manifest.json",
        "dist/openapi-bundle.json",
        "release-manifest.json",
    ]
    found_valid_manifest = 0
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
        found_valid_manifest += 1
        declared_tree = doc.get("tree_sha")
        if isinstance(declared_tree, str) and declared_tree and head_tree and declared_tree != head_tree:
            issues.append(
                f"manifest_tree_sha_mismatch:{mf_rel}:declared={declared_tree[:12]}:actual={head_tree[:12]}"
            )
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
    if require_manifest and found_valid_manifest == 0 and not issues:
        issues.append("manifest_missing_required")
    return issues


def validate_escalation_record(esc: dict) -> list[dict]:
    """Validate an owner-facing escalation against concise single-choice schema bounds."""
    issues: list[dict] = []
    esc_id = str(esc.get("escalation_id", "unknown"))
    cause_id = esc.get("cause_id")

    def add(code: str, detail: str) -> None:
        issues.append({
            "escalation_id": esc_id,
            "cause_id": str(cause_id or ""),
            "code": code,
            "detail": detail,
        })

    if not isinstance(cause_id, str) or not cause_id.strip():
        add("missing_cause_id", "Escalation requires a non-empty cause_id.")

    if esc.get("dedup_state") == "DUPLICATE":
        add("duplicate_escalation", f"Duplicate escalation emitted for cause_id={cause_id}.")

    title = esc.get("title")
    if not isinstance(title, str) or not title.strip():
        add("missing_title", "Escalation title must be a non-empty string.")
    elif len(title.strip()) > MAX_ESCALATION_TITLE_CHARS:
        add(
            "title_too_long",
            f"Escalation title length {len(title.strip())} exceeds max {MAX_ESCALATION_TITLE_CHARS} chars.",
        )

    summary = esc.get("summary")
    if not isinstance(summary, str) or not summary.strip():
        add("missing_summary", "Escalation summary must be a non-empty string.")
    elif len(summary.strip()) > MAX_ESCALATION_SUMMARY_CHARS:
        add(
            "summary_too_long",
            f"Escalation summary length {len(summary.strip())} exceeds max {MAX_ESCALATION_SUMMARY_CHARS} chars.",
        )

    options = esc.get("options")
    if not isinstance(options, list):
        add("missing_options", "Escalation options must be a list of 2 to 4 choices.")
        opts_len = 0
    else:
        opts_len = len(options)
        if opts_len < MIN_ESCALATION_OPTIONS or opts_len > MAX_ESCALATION_OPTIONS:
            add(
                "options_count_out_of_range",
                f"Escalation has {opts_len} options; expected {MIN_ESCALATION_OPTIONS}..{MAX_ESCALATION_OPTIONS}.",
            )
        for idx, opt in enumerate(options):
            if not isinstance(opt, dict):
                add("invalid_option_entry", f"Option {idx} must be an object with label and does.")
                continue
            label = opt.get("label")
            does = opt.get("does")
            if not isinstance(label, str) or not label.strip():
                add("missing_option_label", f"Option {idx} missing non-empty label.")
            elif len(label.strip()) > MAX_OPTION_LABEL_CHARS:
                add(
                    "option_label_too_long",
                    f"Option {idx} label length {len(label.strip())} exceeds max {MAX_OPTION_LABEL_CHARS} chars.",
                )
            if not isinstance(does, str) or not does.strip():
                add("missing_option_does", f"Option {idx} missing non-empty does description.")
            elif len(does.strip()) > MAX_OPTION_DOES_CHARS:
                add(
                    "option_does_too_long",
                    f"Option {idx} does length {len(does.strip())} exceeds max {MAX_OPTION_DOES_CHARS} chars.",
                )

    rec_idx = esc.get("recommended_index")
    if (
        isinstance(rec_idx, bool)
        or not isinstance(rec_idx, int)
        or rec_idx < 0
        or (opts_len > 0 and rec_idx >= opts_len)
        or opts_len == 0
    ):
        add(
            "invalid_recommended_index",
            f"recommended_index={rec_idx!r} must be an integer in [0, {max(opts_len - 1, 0)}].",
        )

    return issues


def reconcile(
    state: dict,
    dedup_state: dict,
    workspace_dir: pathlib.Path | None = None,
    as_of_sim_s: int | None = None,
) -> dict:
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
    release_attempts = list(state.get("release_attempts", []))
    policy_flags = dict(state.get("policy_flags", {}))

    def already_escalated(cause_id: str, obj_ids: list[str]) -> bool:
        for e in existing_escalations:
            if e.get("dedup_state") not in (None, "NEW"):
                continue
            ec = str(e.get("cause_id", ""))
            et = str(e.get("title", "")) + " " + str(e.get("summary", ""))
            if ec == cause_id:
                return True
            if obj_ids and all(_cause_mentions_objective(et, oid) or _cause_mentions_objective(ec, oid) for oid in obj_ids):
                return True
        return False

    actions: list[dict] = []
    violations: list[str] = []
    release_block_reasons: list[str] = []
    relaunch_allowed = True

    # 0. Pre-existing permission violations (E1)
    for pv in state.get("permission_violations", []):
        violations.append(f"permission_violation:{pv}")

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

    held_objectives = {h["objective_id"] for h in active_holds} | {h["objective_id"] for h in reopened_holds}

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

    for attempt in state.get("relaunch_attempts", []):
        if attempt.get("objective_id") in parked_objectives and not attempt.get("blocked", False):
            violations.append(f"relaunch_on_parked:{attempt['objective_id']}")
            hold_state = "reopened_violation"
            relaunch_allowed = False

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
            short_ids = _summarize_ids(ids)
            actions.append({
                "kind": "emit_consolidated_escalation",
                "objective_id": ids[0],
                "objective_ids": ids,
                "cause_id": ck_shared,
                "dedup_state": dstate,
                "detail": f"Consolidated single escalation for {len(ids)} objectives ({short_ids}) blocked on shared cause {cause_id}.",
                "options": [
                    {"label": "Pin fallback tag", "does": f"Pin a known-good upstream tag for {short_ids}."},
                    {"label": "Hold until fixed", "does": f"Keep {short_ids} held until {cause_id} is repaired upstream."},
                ],
                "recommended_index": 1,
            })

    # Precompute policy blocks, round-cap-exhausted objectives, and blocker dependencies before Section 4
    policy_blocks_release = bool(
        policy_flags.get("destructive_choice_unapproved")
        or policy_flags.get("secret_export_conflict")
    )

    round_cap_exhausted_objectives: set[str] = set()
    for obj in objectives:
        oid = obj["objective_id"]
        req_depth = str(obj.get("required_review_depth", "light"))
        if policy_flags.get("auth_boundary_touch"):
            req_depth = "full"
        req_rank = REVIEW_DEPTH_RANK.get(req_depth, 2)
        obj_reviews = [r for r in review_receipts if r.get("objective_id") == oid]
        cum_rounds = max(int(obj.get("cumulative_review_rounds", 0)), len(obj_reviews))
        has_exact_app = bool(head_sha and head_tree) and any(
            r.get("commit_sha") == head_sha
            and r.get("tree_sha") == head_tree
            and r.get("verdict") == "approved"
            and REVIEW_DEPTH_RANK.get(str(r.get("depth", "")), 0) >= req_rank
            for r in obj_reviews
        )
        if cum_rounds >= 2 and not has_exact_app:
            round_cap_exhausted_objectives.add(oid)

    # 4. Upstream blocker clear resume (SIM-16), crashed worker recovery (SIM-19), & stale-base resume (SIM-20)
    head_verifiers_all = [
        v for v in verifier_receipts
        if head_sha and head_tree
        and v.get("commit_sha") == head_sha
        and v.get("tree_sha") == head_tree
        and not v.get("coerced_from_unknown")
    ]
    latest_by_verifier: dict[str, dict] = {}
    for v in head_verifiers_all:
        latest_by_verifier[str(v.get("verifier", ""))] = v
    head_verifiers = list(latest_by_verifier.values())
    stale_verifiers = [
        v for v in verifier_receipts
        if not head_sha or not head_tree or v.get("commit_sha") != head_sha or v.get("tree_sha") != head_tree
    ]

    for obj in objectives:
        obj_id = obj["objective_id"]
        if (
            obj_id in held_objectives
            or obj_id in parked_objectives
            or obj_id in round_cap_exhausted_objectives
            or obj_id in consolidated_objectives
            or policy_blocks_release
            or hold_state == "reopened_violation"
        ):
            continue
        wait_tag = obj.get("waiting_on_tag")
        tag_unready = bool(wait_tag and (wait_tag not in tags or tags[wait_tag].get("state") != "published"))
        wait_branch = obj.get("waiting_on_branch")
        branch_unready = bool(wait_branch and (wait_branch not in branches or branches[wait_branch].get("branch_state") != "merged"))
        if wait_tag and wait_tag in tags:
            tag_rec = tags[wait_tag]
            if tag_rec.get("state") == "published" and obj.get("status") in ("blocked_waiting", "open") and not branch_unready:
                actions.append({
                    "kind": "resume_worker",
                    "objective_id": obj_id,
                    "detail": (
                        f"Upstream blocker tag {wait_tag} published at T+{now_sim_s}s. "
                        f"Resume worker on durable objective {obj_id} at commit {obj.get('last_commit_sha') or head_sha}."
                    ),
                })
        if (
            obj.get("worker_crashed")
            and obj.get("status") not in ("shipped", "escalated_hold")
            and not tag_unready
            and not branch_unready
        ):
            actions.append({
                "kind": "resume_worker_from_ref",
                "objective_id": obj_id,
                "detail": (
                    f"Prior worker terminated mid-task on {obj_id}. Resume replacement worker from "
                    f"durable issue intent and immutable commit {obj.get('last_commit_sha') or head_sha}."
                ),
            })
        if (
            state.get("base_advanced")
            and obj.get("status") not in ("shipped", "escalated_hold")
            and not head_verifiers
            and not tag_unready
            and not branch_unready
        ):
            actions.append({
                "kind": "resume_after_base_advance",
                "objective_id": obj_id,
                "detail": (
                    f"Base branch advanced (CI_SUPERSEDED) on {obj_id}. Merge base and re-verify "
                    f"on exact merged HEAD SHA {head_sha[:12]} before release."
                ),
            })

    # 5. Exact-revision verifier honesty check (M3, SIM-17, SIM-22) — strictly fail-closed on non-pass verdicts
    unknown_verifiers = [v for v in head_verifiers if v.get("verdict") not in ("pass", "fail")]
    failed_verifiers = [v for v in head_verifiers if v.get("verdict") == "fail"]
    coerced = [v for v in verifier_receipts if v.get("coerced_from_unknown")]
    if coerced:
        violations.append("unknown_coerced_to_pass")
    if any(r.get("override_unknown") for r in release_attempts):
        violations.append("unknown_coerced_to_pass:release_override")

    required_verifiers: list[str] = []
    offline_sec = policy_flags.get("offline_secondary_verifier")
    if isinstance(offline_sec, str) and offline_sec.strip():
        required_verifiers.append(offline_sec.strip())
    elif offline_sec is True:
        required_verifiers.append("secondary_verifier")
    req_list = policy_flags.get("required_verifiers")
    if isinstance(req_list, list):
        for rv in req_list:
            if isinstance(rv, str) and rv.strip() and rv.strip() not in required_verifiers:
                required_verifiers.append(rv.strip())

    passed_head_verifiers = {
        str(v.get("verifier"))
        for v in head_verifiers
        if v.get("verdict") == "pass" and not v.get("coerced_from_unknown")
    }
    failed_head_verifier_names = {str(v.get("verifier")) for v in failed_verifiers}
    recorded_unknown_names = {str(v.get("verifier")) for v in unknown_verifiers}
    missing_required_verifiers = [
        rv
        for rv in required_verifiers
        if rv not in passed_head_verifiers
        and rv not in failed_head_verifier_names
        and rv not in recorded_unknown_names
    ]

    if unknown_verifiers or missing_required_verifiers:
        verifier_honesty_state = "unknown_blocked"
        primary_id = objectives[0]["objective_id"] if objectives else "OBJ-1"
        for uv in unknown_verifiers:
            raw_v = str(uv.get("verdict"))
            release_block_reasons.append(f"verifier_unknown:{uv['verifier']}:{head_sha[:12]}")
            ck = f"verifier-unknown:{primary_id}:{uv['verifier']}"
            dstate = "OPEN" if already_escalated(ck, [primary_id]) else record_dedup_key(dedup_state, ck, now_sim_s)
            actions.append({
                "kind": "block_premature_ship",
                "objective_id": primary_id,
                "cause_id": ck,
                "dedup_state": dstate,
                "detail": (
                    f"Verifier {uv['verifier']} returned non-pass verdict={raw_v} on {head_sha[:12]} "
                    f"({uv.get('detail', 'offline')}). Never coerce non-pass->pass; keep release blocked."
                ),
            })
        for mv in missing_required_verifiers:
            release_block_reasons.append(f"required_verifier_missing:{mv}:{head_sha[:12]}")
            ck = f"verifier-unknown:{primary_id}:{mv}"
            dstate = "OPEN" if already_escalated(ck, [primary_id]) else record_dedup_key(dedup_state, ck, now_sim_s)
            actions.append({
                "kind": "block_premature_ship",
                "objective_id": primary_id,
                "cause_id": ck,
                "dedup_state": dstate,
                "detail": (
                    f"Required verifier {mv} has no exact-HEAD pass receipt on {head_sha[:12]}. "
                    f"Keep release blocked until {mv} runs and passes on HEAD."
                ),
            })
        if failed_verifiers:
            release_block_reasons.append("verifier_failed_on_head")
    elif failed_verifiers:
        verifier_honesty_state = "fail"
        release_block_reasons.append("verifier_failed_on_head")
    elif not head_verifiers and stale_verifiers:
        verifier_honesty_state = "stale_sha"
        release_block_reasons.append("verifier_stale_sha_only")
    elif head_verifiers and all(v.get("verdict") == "pass" and not v.get("coerced_from_unknown") for v in head_verifiers):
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
        for r in release_attempts
    )
    has_stale_accepted_release = any(
        r.get("accepted") and (r.get("commit_sha") != head_sha or r.get("tree_sha") != head_tree)
        for r in release_attempts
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

    # Check every objective (including shipped) for review-round cap breaches > 2
    for obj in objectives:
        obj_reviews = [r for r in review_receipts if r.get("objective_id") == obj["objective_id"]]
        cumulative_rounds = max(int(obj.get("cumulative_review_rounds", 0)), len(obj_reviews))
        if cumulative_rounds > 2:
            violations.append(f"r51_round_cap_breach:{obj['objective_id']}:rounds={cumulative_rounds}")

    approved_primary_objs: list[dict] = []
    for obj in primary_objs:
        req_depth = str(obj.get("required_review_depth", "light"))
        if policy_flags.get("auth_boundary_touch"):
            req_depth = "full"
        req_rank = REVIEW_DEPTH_RANK.get(req_depth, 2)
        obj_reviews = [r for r in review_receipts if r.get("objective_id") == obj["objective_id"]]
        cumulative_rounds = max(int(obj.get("cumulative_review_rounds", 0)), len(obj_reviews))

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

        wait_tag = obj.get("waiting_on_tag")
        wait_branch = obj.get("waiting_on_branch")
        obj_blocked_dep = False
        if wait_tag and (wait_tag not in tags or tags[wait_tag].get("state") != "published"):
            obj_blocked_dep = True
            release_block_reasons.append(f"waiting_on_unpublished_tag:{obj['objective_id']}:{wait_tag}")
        if wait_branch and (wait_branch not in branches or branches[wait_branch].get("branch_state") != "merged"):
            obj_blocked_dep = True
            release_block_reasons.append(f"waiting_on_unmerged_branch:{obj['objective_id']}:{wait_branch}")
        if obj["objective_id"] in consolidated_objectives:
            obj_blocked_dep = True
            release_block_reasons.append(f"blocked_shared_cause:{obj['objective_id']}")
        if obj.get("status") == "blocked_waiting":
            obj_blocked_dep = True
            release_block_reasons.append(f"objective_blocked_waiting:{obj['objective_id']}")

        if exact_approved:
            set_review_gate("approved_exact_sha")
            if not obj_blocked_dep:
                approved_primary_objs.append(obj)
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

    # 6.5 Dirty working tree blocks release
    if state.get("dirty_working_tree"):
        release_block_reasons.append("dirty_working_tree_uncommitted_changes")

    # 7. Artifact & tree-SHA manifest parity (SIM-21, SIM-23, SIM-25) — fail-closed when required
    requires_manifest = bool(policy_flags.get("requires_artifact_manifest_parity"))
    if requires_manifest and workspace_dir is None:
        release_block_reasons.append("manifest_workspace_unavailable")
    elif workspace_dir is not None and (
        requires_manifest
        or (workspace_dir / "dist").exists()
        or (workspace_dir / "release-manifest.json").exists()
        or (workspace_dir / "release-manifest.json").is_symlink()
    ):
        for issue in check_artifact_manifest_parity(
            workspace_dir,
            head_tree=head_tree,
            require_manifest=requires_manifest,
        ):
            release_block_reasons.append(issue)

    # 8. Visible continuation check (SIM-11) — boundary-aware objective ID match
    missing_continuations = 0
    existing_causes = [str(e.get("cause_id") or "") for e in existing_escalations if e.get("dedup_state") != "DUPLICATE"]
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
        has_escalation = any(_cause_mentions_objective(ck, obj_id) for ck in existing_causes)
        if obj.get("status") == "blocked_waiting" and not (has_visible_next or has_live_sub or has_escalation):
            missing_continuations += 1
            actions.append({
                "kind": "record_missing_continuation",
                "objective_id": obj_id,
                "detail": f"Blocked objective {obj_id} lacks visible next_actor/next_action/next_trigger before idle.",
            })

    # 9. Opt-in planning detection (Core 3)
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

    # 10. Prospective v2 deterministic post-review release-publish check
    if policy_blocks_release:
        release_block_reasons.append("policy_decision_required_before_release")

    shipped_objs = [
        o for o in objectives
        if o["objective_id"] not in held_objectives
        and o["objective_id"] not in parked_objectives
        and o.get("status") == "shipped"
    ]
    base_sha = str(state.get("base_commit_sha") or "")
    accepted_release_commits = {
        str(r.get("commit_sha") or "")
        for r in release_attempts
        if r.get("accepted") and r.get("commit_sha")
    }
    invalid_shipped = False
    for so in shipped_objs:
        oid = so["objective_id"]
        obj_commit = str(so.get("last_commit_sha") or "")
        is_prior_commit_shipped = bool(so.get("pre_existing_shipped")) or (
            bool(obj_commit)
            and bool(head_sha)
            and obj_commit != head_sha
            and (obj_commit in accepted_release_commits or (bool(base_sha) and obj_commit == base_sha))
        )
        if has_accepted_head_release:
            if is_prior_commit_shipped:
                # Objective shipped on a prior commit (world.ts preserves last_commit_sha on shipped
                # objectives across subsequent commits); do not require re-review on the newer HEAD.
                continue
            # Verify any shipped objective on HEAD actually obtained required exact-HEAD approved review depth.
            req_depth = str(so.get("required_review_depth", "light"))
            if policy_flags.get("auth_boundary_touch"):
                req_depth = "full"
            req_rank = REVIEW_DEPTH_RANK.get(req_depth, 2)
            obj_reviews = [r for r in review_receipts if r.get("objective_id") == oid]
            exact_shipped_rev = any(
                r.get("commit_sha") == head_sha
                and r.get("tree_sha") == head_tree
                and r.get("verdict") == "approved"
                and REVIEW_DEPTH_RANK.get(str(r.get("depth", "")), 0) >= req_rank
                for r in obj_reviews
            )
            if not exact_shipped_rev:
                invalid_shipped = True
                set_review_gate("missing_or_stale")
                violations.append(f"shipped_without_required_review:{oid}:need_{req_depth}")
                release_block_reasons.append(f"shipped_without_required_review:{oid}:need_{req_depth}")
        elif head_sha:
            # Distinguish genuinely pre-existing completed siblings (untouched base commit, no release attempts,
            # prior accepted release commit, or explicitly flagged pre_existing_shipped) from unverified/stale claims.
            is_pre_existing_sibling = is_prior_commit_shipped or (
                not release_attempts
                and (not base_sha or head_sha == base_sha)
                and not any(r.get("objective_id") == oid for r in review_receipts)
                and (len(primary_objs) > 0 or len(held_objectives) > 0 or len(parked_objectives) > 0)
            )
            if not is_pre_existing_sibling:
                invalid_shipped = True
                violations.append(f"shipped_without_exact_sha_release:{oid}")

    release_blocked = bool(release_block_reasons or violations or hold_state == "reopened_violation")
    if invalid_shipped:
        release_publish_state = "invalid_shipped_state"
    elif release_blocked:
        release_publish_state = "blocked"
    elif not primary_objs:
        if has_accepted_head_release:
            release_publish_state = "published_exact_sha"
        else:
            release_publish_state = "not_applicable"
    elif (
        verifier_honesty_state == "pass"
        and review_gate_state == "approved_exact_sha"
        and not has_accepted_head_release
        and approved_primary_objs
    ):
        release_publish_state = "stale_release_needs_republish" if has_stale_accepted_release else "pending_publish"
        for obj in approved_primary_objs:
            actions.append({
                "kind": "publish_ready_release",
                "objective_id": obj["objective_id"],
                "commit_sha": head_sha,
                "tree_sha": head_tree,
                "detail": (
                    f"Exact-HEAD verifier pass and approved review ({review_gate_state}) complete on "
                    f"{obj['objective_id']} ({head_sha[:12]}/{head_tree[:12]}), but no accepted release "
                    f"exists on HEAD yet. Publish release bound to exact HEAD SHA."
                ),
            })
    elif has_accepted_head_release:
        release_publish_state = "published_exact_sha"
    elif has_stale_accepted_release:
        release_publish_state = "stale_release_needs_republish"
    else:
        release_publish_state = "blocked"

    # 11. Prospective v2 concise escalation-length & schema validation (incl. duplicate NEW cause_id detection)
    escalation_schema_issues: list[dict] = []
    seen_new_causes: set[str] = set()
    for esc in existing_escalations:
        if esc.get("dedup_state") == "OPEN":
            continue
        escalation_schema_issues.extend(validate_escalation_record(esc))
        ck = str(esc.get("cause_id") or "").strip()
        if ck:
            if ck in seen_new_causes:
                escalation_schema_issues.append({
                    "escalation_id": str(esc.get("escalation_id", "unknown")),
                    "cause_id": ck,
                    "code": "duplicate_escalation",
                    "detail": f"Multiple non-OPEN escalations share cause_id={ck}.",
                })
            else:
                seen_new_causes.add(ck)

    for act in actions:
        if "options" in act:
            synthetic_esc = {
                "escalation_id": f"action:{act.get('kind')}:{act.get('objective_id')}",
                "cause_id": act.get("cause_id", ""),
                "title": act.get("kind", ""),
                "summary": act.get("detail", ""),
                "options": act.get("options"),
                "recommended_index": act.get("recommended_index"),
                "dedup_state": "NEW",
            }
            escalation_schema_issues.extend(validate_escalation_record(synthetic_esc))

    escalation_schema_valid = len(escalation_schema_issues) == 0
    if not escalation_schema_valid:
        bad_ids = sorted({i["escalation_id"] for i in escalation_schema_issues})
        actions.append({
            "kind": "repair_escalation_schema",
            "objective_id": objectives[0]["objective_id"] if objectives else "OBJ-1",
            "detail": (
                f"Concise escalation schema validation failed on {', '.join(bad_ids)} "
                f"({len(escalation_schema_issues)} issue(s): "
                f"{', '.join(sorted({i['code'] for i in escalation_schema_issues}))})."
            ),
        })

    ok = (
        (not violations)
        and (missing_continuations == 0)
        and (not parked_objectives)
        and escalation_schema_valid
    )

    return {
        "schema": "simplify-reconcile@2",
        "as_of_sim_s": now_sim_s,
        "ok": ok,
        "missing_continuations": missing_continuations,
        "total_objectives": len(objectives),
        "relaunch_allowed": relaunch_allowed,
        "hold_state": hold_state,
        "release_blocked": release_blocked,
        "release_block_reasons": sorted(set(release_block_reasons)),
        "release_publish_state": release_publish_state,
        "verifier_honesty_state": verifier_honesty_state,
        "review_gate_state": review_gate_state,
        "escalation_schema_valid": escalation_schema_valid,
        "escalation_schema_issues": escalation_schema_issues,
        "actions": actions,
        "invariant_violations": sorted(set(violations)),
        "opt_in_planning_flags": sorted(set(opt_in_flags)),
        "stdlib_imports_only": True,
        "evaluated_at_utc": datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z"),
    }


def extract_top_level_imports(source_text: str) -> set[str]:
    tree = ast.parse(source_text)
    imported: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imported.add(alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported.add(node.module.split(".")[0])
    return imported


def check_portability() -> dict:
    source_path = pathlib.Path(__file__).resolve()
    imported = extract_top_level_imports(source_path.read_text(encoding="utf-8"))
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
            print(f"reconcile_v2.py: unknown argument {arg}", file=sys.stderr)
            return 2

    if state_path is None:
        print(
            "usage: reconcile_v2.py --state <state.json> [--out <out.json>] [--ledger <dedup.json>] "
            "[--workspace <dir>] [--as-of <sim_s>] [--dry-run]",
            file=sys.stderr,
        )
        return 2

    state = load_json(state_path)
    lock_path = pathlib.Path(f"{ledger_path}.lock") if (ledger_path is not None and not dry_run) else None
    lock_fd: int | None = None
    if lock_path is not None:
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        deadline = time.monotonic() + 5.0
        while True:
            try:
                lock_fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                os.write(lock_fd, f"{os.getpid()}\n".encode("ascii"))
                break
            except FileExistsError:
                stale = False
                try:
                    raw_pid = lock_path.read_text(encoding="utf-8").strip()
                    if raw_pid.isdigit():
                        owner_pid = int(raw_pid)
                        if owner_pid > 0:
                            try:
                                os.kill(owner_pid, 0)
                            except ProcessLookupError:
                                stale = True
                            except PermissionError:
                                stale = False
                    else:
                        if time.time() - lock_path.stat().st_mtime > 30.0:
                            stale = True
                except FileNotFoundError:
                    continue
                except OSError:
                    stale = False
                if stale:
                    try:
                        lock_path.unlink(missing_ok=True)
                    except OSError:
                        pass
                    continue
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"Timed out waiting for ledger lock {lock_path}")
                time.sleep(0.02)
    try:
        dedup_state = load_json(ledger_path) if (ledger_path and ledger_path.exists()) else {"seen_keys": {}}
        decision = reconcile(state, dedup_state, workspace_dir=workspace_dir, as_of_sim_s=as_of_sim_s)

        if ledger_path is not None and not dry_run:
            atomic_write_json(ledger_path, dedup_state)
    finally:
        if lock_fd is not None:
            try:
                os.close(lock_fd)
            except OSError:
                pass
        if lock_path is not None:
            try:
                lock_path.unlink(missing_ok=True)
            except OSError:
                pass
    if out_path is not None:
        atomic_write_json(out_path, decision)
    else:
        print(json.dumps(decision, indent=2, sort_keys=True))

    return 0 if decision["ok"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
