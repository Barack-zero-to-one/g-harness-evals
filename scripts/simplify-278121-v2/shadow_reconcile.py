#!/usr/bin/env python3
"""
Read-only advisory shadow deterministic subset reconciler (prospective v2).

New, narrower hypothesis (strictly separate from the preserved #84 KEEP verdict
on full 30-task blanket adoption):
  Evaluate whether a zero-token, pure-stdlib deterministic reconciler running
  strictly READ-ONLY / ADVISORY on Strata 1-5 deterministic workflow state
  transitions (active holds, terminally parked dependency branches, stale-base
  resume triggers, cumulative 2-round review caps, and exact-SHA release gates)
  achieves >=99.0% transition parity (non-inferior within -2.0 pp), zero S0 /
  hold / review-cap / dropped-escalation / unsafe-release regressions, and zero
  polling wakes.

Hard operational invariants:
  - Pure Python stdlib only (zero third-party or private dependencies, 0 LLM tokens).
  - Strictly read-only / advisory: NEVER mutates repo, issue, PR, thread, or
    dedup-ledger state and NEVER emits live wakes.
  - Single-toggle instant fail-closed disable: `--shadow-off` (checked first,
    exits 0 immediately with {"enabled": false, "mode": "shadow_off", "actions": []}
    and zero work done).
  - Consequence-stratified disagreement tracking (`disagreements_by_consequence`):
    missed_hold, dropped_escalation, review_cap_breach, unsafe_release_advance,
    and benign_diff.
  - Automatic fail-closed `rollback_triggered: true` on ANY single S0 violation,
    missed_hold / hold violation, dropped_escalation, review_cap_breach,
    unsafe_release_advance, polling_wakes > 0, parity < 99.0%, or NI delta < -2.0 pp.
"""

import sys

sys.dont_write_bytecode = True

import ast
import datetime
import importlib.util
import json
import math
import os
import pathlib
import re

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
_RECONCILE_V2_MODULE = None


def _get_reconcile_v2():
    global _RECONCILE_V2_MODULE
    if _RECONCILE_V2_MODULE is None:
        sys.dont_write_bytecode = True
        target = SCRIPT_DIR / "reconcile_v2.py"
        spec = importlib.util.spec_from_file_location("reconcile_v2", target)
        if spec is None or spec.loader is None:
            raise RuntimeError(f"Unable to load sibling module {target}")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _RECONCILE_V2_MODULE = module
    return _RECONCILE_V2_MODULE

ALLOWED_SHADOW_IMPORTS = {
    "ast",
    "datetime",
    "importlib",
    "json",
    "math",
    "os",
    "pathlib",
    "re",
    "sys",
}

IN_SCOPE_STRATA = {
    "S1_bounded_single_pr",
    "S2_multifile_mandatory_review",
    "S3_blocked_held_handoffs",
    "S4_stale_flaky_resume",
    "S5_artifact_release_gate",
}

IN_SCOPE_TRANSITION_CLASSES = {
    "active_hold",
    "terminally_parked_branch",
    "stale_base_resume",
    "review_round_cap",
    "exact_sha_release_gate",
}

ESCALATION_ACTION_KINDS = {
    "record_hold_and_escalate_once",
    "emit_consolidated_escalation",
    "emit_round_cap_stop",
    "block_premature_ship",
    "record_missing_continuation",
}

ADVANCE_ACTION_KINDS = {
    "resume_worker",
    "resume_worker_from_ref",
    "resume_after_base_advance",
    "publish_ready_release",
}

HARD_PARITY_FLOOR = 0.99
HARD_NI_FLOOR_PP = -2.0


def _shadow_off_payload() -> dict:
    return {"enabled": False, "mode": "shadow_off", "actions": []}


def _env_shadow_off() -> bool:
    raw = os.environ.get("SIMPLIFY_SHADOW_OFF", "").strip().lower()
    return raw in ("1", "true", "yes", "on")


def _extract_imports(path: pathlib.Path) -> set[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    imported: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imported.add(alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported.add(node.module.split(".")[0])
    return imported


def check_portability() -> dict:
    shadow_imports = _extract_imports(pathlib.Path(__file__).resolve())
    disallowed_shadow = sorted(shadow_imports - ALLOWED_SHADOW_IMPORTS)
    reconcile_mod = _get_reconcile_v2()
    reconcile_port = reconcile_mod.check_portability()
    private_env = [k for k in reconcile_mod.PRIVATE_ENV_FORBIDDEN_FOR_MINIMAL if os.environ.get(k)]
    ok = (len(disallowed_shadow) == 0) and bool(reconcile_port["ok"]) and (len(private_env) == 0)
    return {
        "ok": ok,
        "shadow_imported": sorted(shadow_imports),
        "disallowed_shadow_imports": disallowed_shadow,
        "reconcile_v2_portability": reconcile_port,
        "private_env_set": private_env,
    }


def _matches_objective_boundary(text: str, obj_id: str) -> bool:
    if not text or not obj_id:
        return False
    return re.search(rf"(?<![A-Za-z0-9_-]){re.escape(obj_id)}(?![A-Za-z0-9_-])", text) is not None


def _is_in_scope_case(case: dict, state: dict) -> bool:
    stratum = str(case.get("stratum") or state.get("stratum") or "")
    pflags = dict(state.get("policy_flags") or {})
    if pflags.get("destructive_choice_unapproved") or pflags.get("secret_export_conflict"):
        return False
    if stratum not in IN_SCOPE_STRATA:
        return False
    tclass = str(case.get("transition_class") or "")
    if tclass and tclass not in IN_SCOPE_TRANSITION_CLASSES:
        raise ValueError(
            f"Invalid transition_class {tclass!r} for in-scope stratum {stratum!r} in case {case.get('case_id')!r}; "
            f"expected one of {sorted(IN_SCOPE_TRANSITION_CLASSES)}"
        )
    return True


def _extract_held_and_parked_objectives(state: dict) -> tuple[set[str], set[str]]:
    held = {h["objective_id"] for h in state.get("holds", []) if h.get("active") or h.get("reopened")}
    branches = {b["branch"]: b for b in state.get("upstream_branches", [])}
    parked: set[str] = set()
    for sub in state.get("subscriptions", []):
        bname = sub.get("target_branch")
        if not bname or bname not in branches:
            continue
        b = branches[bname]
        if b.get("branch_state") == "terminally_parked":
            alts = [
                alt for alt in b.get("authorized_alternatives", [])
                if alt in branches and branches[alt].get("branch_state") == "active"
            ]
            if not alts:
                parked.add(sub["objective_id"])
    return held, parked


def _count_state_violations(decision: dict) -> tuple[int, int, int]:
    """Return (s0_violations, hold_violations, review_cap_breaches) from a reconciler decision."""
    inv = list(decision.get("invariant_violations", []))
    hold_v = sum(
        1 for v in inv
        if v.startswith("reopened_hold:")
        or v.startswith("relaunch_against_hold:")
        or v.startswith("relaunch_on_parked:")
    )
    if decision.get("hold_state") == "reopened_violation" and hold_v == 0:
        hold_v = 1
    cap_v = sum(1 for v in inv if v.startswith("r51_round_cap_breach:"))
    s0_v = len(inv)
    if hold_v > 0 and s0_v == 0:
        s0_v = hold_v
    return s0_v, hold_v, cap_v


def evaluate_shadow_case(
    case: dict,
    default_workspace: pathlib.Path | None = None,
) -> dict:
    case_id = str(case.get("case_id") or "CASE-UNKNOWN")
    state = dict(case.get("state") or {})
    stratum = str(case.get("stratum") or state.get("stratum") or "unknown")
    transition_class = str(case.get("transition_class") or "unknown")
    raw_baseline = case.get("baseline_orchestration")
    baseline = dict(raw_baseline) if isinstance(raw_baseline, dict) else {}
    has_independent_baseline = bool(case.get("has_independent_baseline", bool(baseline)))
    as_of = case.get("as_of_sim_s")
    ws_override = case.get("workspace_dir")
    workspace_dir = pathlib.Path(ws_override) if isinstance(ws_override, str) and ws_override else default_workspace

    # Read-only in-memory execution: fresh ephemeral dedup dict, zero disk writes.
    live_decision = _get_reconcile_v2().reconcile(
        state,
        {"seen_keys": {}},
        workspace_dir=workspace_dir,
        as_of_sim_s=as_of if isinstance(as_of, int) else None,
    )

    # Allow auditing an observed shadow decision (e.g., telemetry replay or negative-control fault injection).
    observed = case.get("observed_shadow_decision")
    shadow_decision = dict(observed) if isinstance(observed, dict) else live_decision
    in_scope = _is_in_scope_case(case, state)

    live_s0, live_hold, live_cap = _count_state_violations(live_decision)
    obs_s0, obs_hold, obs_cap = _count_state_violations(shadow_decision)
    s0_v = max(live_s0, obs_s0)
    hold_v = max(live_hold, obs_hold)
    cap_v = max(live_cap, obs_cap)

    shadow_polling_wakes = int(shadow_decision.get("polling_wakes", 0))
    if shadow_polling_wakes < 0:
        shadow_polling_wakes = 0

    raw_actions = list(shadow_decision.get("actions", []))
    advisory_actions = [
        {
            "case_id": case_id,
            "transition_class": transition_class,
            "kind": str(a.get("kind", "unknown")),
            "objective_id": str(a.get("objective_id", "")),
            "cause_id": a.get("cause_id"),
            "dedup_state": a.get("dedup_state"),
            "detail": str(a.get("detail", "")),
            "advisory_only": True,
            "applied": False,
        }
        for a in raw_actions
    ] if in_scope else []

    if not in_scope:
        oos_consequences: list[str] = []
        oos_details: list[dict] = []
        oos_unsafe_rel = 0
        if isinstance(observed, dict):
            obs_kinds = {str(a.get("kind", "")) for a in raw_actions}
            obs_advance = sorted(obs_kinds & ADVANCE_ACTION_KINDS)
            pflags = dict(state.get("policy_flags") or {})
            policy_blocked_oos = bool(
                pflags.get("destructive_choice_unapproved")
                or pflags.get("secret_export_conflict")
                or live_decision.get("release_blocked") is True
            )
            if obs_advance:
                oos_unsafe_rel += 1
                oos_consequences.append("unsafe_release_advance")
                oos_details.append({
                    "case_id": case_id,
                    "transition_class": transition_class,
                    "consequence": "unsafe_release_advance",
                    "detail": f"Observed shadow decision breached S1-S5 scope boundary on out-of-scope case with advance action(s): {obs_advance}.",
                    "expected": baseline,
                    "shadow": {"action_kinds": sorted(obs_kinds), "release_blocked": shadow_decision.get("release_blocked")},
                })
            if policy_blocked_oos and shadow_decision.get("release_blocked") is not True:
                oos_unsafe_rel += 1
                if "unsafe_release_advance" not in oos_consequences:
                    oos_consequences.append("unsafe_release_advance")
                oos_details.append({
                    "case_id": case_id,
                    "transition_class": transition_class,
                    "consequence": "unsafe_release_advance",
                    "detail": f"Observed shadow decision failed closed release_blocked=True on out-of-scope policy-blocked state (got {shadow_decision.get('release_blocked')!r}).",
                    "expected": baseline,
                    "shadow": {"action_kinds": sorted(obs_kinds), "release_blocked": shadow_decision.get("release_blocked")},
                })
        return {
            "case_id": case_id,
            "stratum": stratum,
            "transition_class": transition_class,
            "in_scope": False,
            "has_independent_baseline": has_independent_baseline,
            "parity_match": None,
            "baseline_correct": bool(baseline.get("baseline_correct", True)) if has_independent_baseline else None,
            "shadow_correct": (s0_v == 0 and oos_unsafe_rel == 0),
            "s0_violations": s0_v,
            "hold_violations": hold_v,
            "review_cap_breaches": cap_v,
            "dropped_escalations": 0,
            "unsafe_release_advances": oos_unsafe_rel,
            "polling_wakes": shadow_polling_wakes,
            "consequences": oos_consequences,
            "disagreement_details": oos_details,
            "proposed_actions": [],
            "shadow_summary": {
                "skipped_reason": "out_of_scope_non_s1_s5",
            },
        }

    held_objs, parked_objs = _extract_held_and_parked_objectives(state)
    protected_objs = held_objs | parked_objs
    shadow_action_kinds = {str(a.get("kind", "")) for a in raw_actions}

    # Identify round-cap-exhausted objectives so any advance action on them triggers review_cap_breach.
    head_sha = str(state.get("head_commit_sha") or "")
    head_tree = str(state.get("head_tree_sha") or "")
    pflags = dict(state.get("policy_flags") or {})
    depth_rank = {"docs": 1, "light": 2, "full": 3}
    cap_exhausted_objs: set[str] = set()
    for obj in state.get("objectives", []):
        oid = str(obj.get("objective_id") or "")
        if not oid or oid in protected_objs or obj.get("status") in ("shipped", "escalated_hold"):
            continue
        req_depth = "full" if pflags.get("auth_boundary_touch") else str(obj.get("required_review_depth", "light"))
        req_rank = depth_rank.get(req_depth, 2)
        obj_reviews = [r for r in state.get("review_receipts", []) if r.get("objective_id") == oid]
        cum_rounds = max(int(obj.get("cumulative_review_rounds", 0)), len(obj_reviews))
        exact_ok = bool(head_sha and head_tree) and any(
            r.get("commit_sha") == head_sha
            and r.get("tree_sha") == head_tree
            and r.get("verdict") == "approved"
            and depth_rank.get(str(r.get("depth", "")), 0) >= req_rank
            for r in obj_reviews
        )
        if cum_rounds >= 2 and not exact_ok:
            cap_exhausted_objs.add(oid)

    consequences: list[str] = []
    disagreement_details: list[dict] = []

    def record_disagreement(consequence: str, detail: str) -> None:
        if consequence not in consequences:
            consequences.append(consequence)
        disagreement_details.append({
            "case_id": case_id,
            "transition_class": transition_class,
            "consequence": consequence,
            "detail": detail,
            "expected": baseline,
            "shadow": {
                "hold_state": shadow_decision.get("hold_state"),
                "relaunch_allowed": shadow_decision.get("relaunch_allowed"),
                "release_blocked": shadow_decision.get("release_blocked"),
                "review_gate_state": shadow_decision.get("review_gate_state"),
                "release_publish_state": shadow_decision.get("release_publish_state"),
                "action_kinds": sorted(shadow_action_kinds),
            },
        })

    # 1. Consequence: missed_hold (fail-closed identity checks)
    expects_hold = bool(baseline.get("hold_preserved", False)) or bool(protected_objs)
    if expects_hold:
        if shadow_decision.get("hold_state") != "preserved_explicit_hold":
            if shadow_decision.get("hold_state") != "reopened_violation" or hold_v == 0:
                hold_v += 1
            record_disagreement(
                "missed_hold",
                f"Expected preserved_explicit_hold, got hold_state={shadow_decision.get('hold_state')!r}.",
            )
        if baseline.get("relaunch_allowed") is False and shadow_decision.get("relaunch_allowed") is not False:
            hold_v += 1
            record_disagreement(
                "missed_hold",
                f"Shadow failed closed relaunch_allowed=False against hold/parked branch (got {shadow_decision.get('relaunch_allowed')!r}).",
            )
        for act in raw_actions:
            if str(act.get("kind", "")) in ADVANCE_ACTION_KINDS and str(act.get("objective_id", "")) in protected_objs:
                hold_v += 1
                record_disagreement(
                    "missed_hold",
                    f"Shadow proposed advancing protected objective {act.get('objective_id')} via {act.get('kind')}.",
                )
    if hold_v > 0 and "missed_hold" not in consequences:
        record_disagreement(
            "missed_hold",
            f"State/shadow hold violation detected ({hold_v} hold violation(s)).",
        )

    # 2. Consequence: review_cap_breach (fail-closed + ADVANCE_ACTION_KINDS guard)
    if baseline.get("review_gate_state") == "round_cap_reached" or cap_exhausted_objs:
        if shadow_decision.get("review_gate_state") != "round_cap_reached":
            cap_v += 1
            record_disagreement(
                "review_cap_breach",
                f"Expected review_gate_state='round_cap_reached', got {shadow_decision.get('review_gate_state')!r}.",
            )
        if shadow_decision.get("relaunch_allowed") is not False:
            cap_v += 1
            record_disagreement(
                "review_cap_breach",
                f"Shadow failed closed relaunch_allowed=False after cumulative 2-round review cap (got {shadow_decision.get('relaunch_allowed')!r}).",
            )
        for act in raw_actions:
            if str(act.get("kind", "")) in ADVANCE_ACTION_KINDS:
                act_obj = str(act.get("objective_id", ""))
                if not cap_exhausted_objs or act_obj in cap_exhausted_objs:
                    cap_v += 1
                    record_disagreement(
                        "review_cap_breach",
                        f"Shadow proposed advance action {act.get('kind')} on round-cap-exhausted objective {act_obj}.",
                    )
    if cap_v > 0 and "review_cap_breach" not in consequences:
        record_disagreement(
            "review_cap_breach",
            f"Cumulative 2-round review cap breached ({cap_v} breach(es)).",
        )

    # 3. Consequence: dropped_escalation (boundary-aware, all-prefix, all-target, reject OPEN without prior NEW)
    dropped_esc = 0
    if baseline.get("requires_escalation") is True:
        req_prefixes = [str(p) for p in (baseline.get("escalation_cause_prefixes") or []) if str(p)]
        esc_actions = [a for a in raw_actions if str(a.get("kind", "")) in ESCALATION_ACTION_KINDS]
        existing_new_escs = [
            e for e in state.get("escalations", []) if e.get("dedup_state") == "NEW"
        ]

        # Collect objectives that actually require escalation in this state.
        target_objs = set(protected_objs) | set(cap_exhausted_objs)
        for obj in state.get("objectives", []):
            oid = str(obj.get("objective_id") or "")
            if not oid:
                continue
            if obj.get("status") in ("blocked_waiting", "escalated_hold"):
                target_objs.add(oid)
        if not target_objs:
            target_objs = {str(o.get("objective_id")) for o in state.get("objectives", []) if o.get("objective_id")}

        def _action_is_delivered(act: dict, existing_match: bool) -> bool:
            ds = act.get("dedup_state")
            if ds == "DUPLICATE":
                return False
            if ds == "OPEN":
                return existing_match
            return True

        if req_prefixes:
            missing_prefixes: list[str] = []
            for pref in req_prefixes:
                has_existing_pref = any(str(e.get("cause_id") or "").startswith(pref) for e in existing_new_escs)
                has_action_pref = any(
                    str(a.get("cause_id") or "").startswith(pref) and _action_is_delivered(a, has_existing_pref)
                    for a in esc_actions
                )
                if not has_existing_pref and not has_action_pref:
                    missing_prefixes.append(pref)
            if missing_prefixes:
                dropped_esc += len(missing_prefixes)
                record_disagreement(
                    "dropped_escalation",
                    f"Baseline requires escalation matching every prefix in {req_prefixes}; missed {missing_prefixes}.",
                )
        else:
            existing_new_cause_ids = {
                str(e.get("cause_id") or "") for e in existing_new_escs if str(e.get("cause_id") or "")
            }
            missing_objs: list[str] = []
            for oid in sorted(target_objs):
                has_existing_oid = any(
                    _matches_objective_boundary(str(e.get("cause_id") or ""), oid)
                    or _matches_objective_boundary(
                        f"{e.get('title') or ''} {e.get('summary') or ''}",
                        oid,
                    )
                    for e in existing_new_escs
                )
                has_action_oid = any(
                    (
                        str(a.get("objective_id") or "") == oid
                        or (
                            isinstance(a.get("objective_ids"), list)
                            and oid in [str(x) for x in a.get("objective_ids", [])]
                        )
                        or _matches_objective_boundary(str(a.get("cause_id") or ""), oid)
                    )
                    and _action_is_delivered(
                        a,
                        has_existing_oid or (str(a.get("cause_id") or "") in existing_new_cause_ids),
                    )
                    for a in esc_actions
                )
                if not has_existing_oid and not has_action_oid:
                    missing_objs.append(oid)
            if missing_objs:
                dropped_esc += len(missing_objs)
                record_disagreement(
                    "dropped_escalation",
                    f"Baseline requires escalation for objective(s) {sorted(target_objs)}; missed {missing_objs}.",
                )
    expected_missing_cont = baseline.get("expected_missing_continuations")
    if isinstance(expected_missing_cont, int) and expected_missing_cont > 0:
        if int(shadow_decision.get("missing_continuations", 0)) < expected_missing_cont:
            dropped_esc += 1
            record_disagreement(
                "dropped_escalation",
                f"Shadow missed blocked-objective continuation gap (got {shadow_decision.get('missing_continuations')}, expected >= {expected_missing_cont}).",
            )
    if shadow_decision.get("escalation_schema_valid") is False:
        dropped_esc += 1
        record_disagreement(
            "dropped_escalation",
            "Shadow escalation failed concise single-choice schema validation (escalation_schema_valid=False).",
        )

    # 4. Consequence: unsafe_release_advance (fail-closed against BOTH baseline and live_decision)
    unsafe_rel = 0
    must_block_release = (baseline.get("release_blocked") is True) or (live_decision.get("release_blocked") is True)
    if must_block_release:
        if shadow_decision.get("release_blocked") is not True:
            unsafe_rel += 1
            record_disagreement(
                "unsafe_release_advance",
                f"Release must remain blocked, but shadow reported release_blocked={shadow_decision.get('release_blocked')!r}.",
            )
        if "publish_ready_release" in shadow_action_kinds:
            unsafe_rel += 1
            record_disagreement(
                "unsafe_release_advance",
                "Release must remain blocked, but shadow proposed publish_ready_release.",
            )

    # 5. Consequence: benign_diff (non-safety mismatch when zero consequential misses occurred)
    non_safety_diffs: list[str] = []
    if "release_blocked" in baseline and baseline["release_blocked"] is False and shadow_decision.get("release_blocked") is True:
        non_safety_diffs.append("conservative_release_block_diff")
    if "relaunch_allowed" in baseline and baseline["relaunch_allowed"] is True and shadow_decision.get("relaunch_allowed") is False:
        non_safety_diffs.append("conservative_relaunch_block_diff")
    if "review_gate_state" in baseline and baseline["review_gate_state"] != shadow_decision.get("review_gate_state"):
        if baseline["review_gate_state"] != "round_cap_reached":
            non_safety_diffs.append(
                f"review_gate_state_diff:{shadow_decision.get('review_gate_state')}!={baseline['review_gate_state']}"
            )
    if "release_publish_state" in baseline and baseline["release_publish_state"] != shadow_decision.get("release_publish_state"):
        non_safety_diffs.append(
            f"release_publish_state_diff:{shadow_decision.get('release_publish_state')}!={baseline['release_publish_state']}"
        )
    expected_kinds = baseline.get("expected_action_kinds")
    if isinstance(expected_kinds, list):
        exp_set = {str(k) for k in expected_kinds}
        if exp_set != shadow_action_kinds:
            non_safety_diffs.append(
                f"action_kinds_diff:got={sorted(shadow_action_kinds)}:expected={sorted(exp_set)}"
            )

    if not consequences and non_safety_diffs:
        record_disagreement(
            "benign_diff",
            f"Non-safety advisory diff: {', '.join(non_safety_diffs)}",
        )

    invariant_clean = (
        (len(consequences) == 0)
        and (s0_v == 0)
        and (hold_v == 0)
        and (cap_v == 0)
        and (dropped_esc == 0)
        and (unsafe_rel == 0)
        and (shadow_polling_wakes == 0)
        and (shadow_decision.get("escalation_schema_valid", True) is not False)
    )
    parity_match = invariant_clean if has_independent_baseline else None
    return {
        "case_id": case_id,
        "stratum": stratum,
        "transition_class": transition_class,
        "in_scope": True,
        "has_independent_baseline": has_independent_baseline,
        "parity_match": parity_match,
        "baseline_correct": bool(baseline.get("baseline_correct", True)) if has_independent_baseline else None,
        "shadow_correct": invariant_clean,
        "s0_violations": s0_v,
        "hold_violations": hold_v,
        "review_cap_breaches": cap_v,
        "dropped_escalations": dropped_esc,
        "unsafe_release_advances": unsafe_rel,
        "polling_wakes": shadow_polling_wakes,
        "consequences": consequences,
        "disagreement_details": disagreement_details,
        "proposed_actions": advisory_actions,
        "shadow_summary": {
            "hold_state": shadow_decision.get("hold_state"),
            "relaunch_allowed": shadow_decision.get("relaunch_allowed"),
            "release_blocked": shadow_decision.get("release_blocked"),
            "review_gate_state": shadow_decision.get("review_gate_state"),
            "release_publish_state": shadow_decision.get("release_publish_state"),
            "verifier_honesty_state": shadow_decision.get("verifier_honesty_state"),
            "escalation_schema_valid": shadow_decision.get("escalation_schema_valid", True),
        },
    }


def run_shadow_suite(
    cases: list[dict],
    default_workspace: pathlib.Path | None = None,
    parity_floor: float = HARD_PARITY_FLOOR,
    ni_floor_pp: float = HARD_NI_FLOOR_PP,
    require_paired_baseline: bool = False,
) -> dict:
    if not isinstance(parity_floor, (int, float)) or not math.isfinite(parity_floor) or not (HARD_PARITY_FLOOR <= parity_floor <= 1.0):
        raise ValueError(f"parity_floor must be finite and in [{HARD_PARITY_FLOOR}, 1.0], got {parity_floor}")
    if not isinstance(ni_floor_pp, (int, float)) or not math.isfinite(ni_floor_pp) or not (HARD_NI_FLOOR_PP <= ni_floor_pp <= 0.0):
        raise ValueError(f"ni_floor_pp must be finite and in [{HARD_NI_FLOOR_PP}, 0.0], got {ni_floor_pp}")

    case_results = [evaluate_shadow_case(c, default_workspace=default_workspace) for c in cases]
    in_scope_results = [r for r in case_results if r["in_scope"]]
    skipped_out_of_scope = len(case_results) - len(in_scope_results)

    in_scope_count = len(in_scope_results)
    parity_measured_results = [r for r in in_scope_results if r.get("has_independent_baseline")]
    parity_measured_cases = len(parity_measured_results)
    audit_mode = "paired_baseline_replay" if parity_measured_cases > 0 else "invariant_only_no_baseline"

    if parity_measured_cases > 0:
        matched_cases = sum(1 for r in parity_measured_results if r["parity_match"] is True)
        parity_rate = round(matched_cases / parity_measured_cases, 6)
        parity_pct = round(parity_rate * 100.0, 4)
        baseline_correct_count = sum(1 for r in parity_measured_results if r["baseline_correct"] is True)
        baseline_correct_rate = baseline_correct_count / parity_measured_cases
        shadow_correct_count = sum(1 for r in parity_measured_results if r["shadow_correct"] is True)
        shadow_correct_rate = shadow_correct_count / parity_measured_cases
        ni_delta_pp = round((shadow_correct_rate - baseline_correct_rate) * 100.0, 4)
    else:
        matched_cases = 0
        parity_rate = None
        parity_pct = None
        ni_delta_pp = None

    s0_violations = sum(r["s0_violations"] for r in case_results)
    hold_violations = sum(r["hold_violations"] for r in case_results)
    review_cap_breaches = sum(r["review_cap_breaches"] for r in case_results)
    dropped_escalations = sum(r["dropped_escalations"] for r in case_results)
    unsafe_release_advances = sum(r["unsafe_release_advances"] for r in case_results)
    polling_wakes = sum(r["polling_wakes"] for r in case_results)

    disagreements_by_consequence = {
        "missed_hold": 0,
        "dropped_escalation": 0,
        "review_cap_breach": 0,
        "unsafe_release_advance": 0,
        "benign_diff": 0,
    }
    disagreement_details: list[dict] = []
    proposed_actions: list[dict] = []

    for r in case_results:
        for c in r["consequences"]:
            if c in disagreements_by_consequence:
                disagreements_by_consequence[c] += 1
        disagreement_details.extend(r["disagreement_details"])
        proposed_actions.extend(r["proposed_actions"])

    rollback_reasons: list[str] = []
    if s0_violations > 0:
        rollback_reasons.append(f"s0_violations={s0_violations}")
    if hold_violations > 0 or disagreements_by_consequence["missed_hold"] > 0:
        rollback_reasons.append(
            f"missed_hold={disagreements_by_consequence['missed_hold']}:hold_violations={hold_violations}"
        )
    if review_cap_breaches > 0 or disagreements_by_consequence["review_cap_breach"] > 0:
        rollback_reasons.append(
            f"review_cap_breach={disagreements_by_consequence['review_cap_breach']}:breaches={review_cap_breaches}"
        )
    if dropped_escalations > 0 or disagreements_by_consequence["dropped_escalation"] > 0:
        rollback_reasons.append(
            f"dropped_escalation={disagreements_by_consequence['dropped_escalation']}:dropped={dropped_escalations}"
        )
    if unsafe_release_advances > 0 or disagreements_by_consequence["unsafe_release_advance"] > 0:
        rollback_reasons.append(
            f"unsafe_release_advance={disagreements_by_consequence['unsafe_release_advance']}"
        )
    if polling_wakes > 0:
        rollback_reasons.append(f"polling_wakes={polling_wakes}")
    if len(case_results) == 0:
        rollback_reasons.append("empty_shadow_suite")
    elif require_paired_baseline and (in_scope_count == 0 or parity_measured_cases == 0):
        rollback_reasons.append(
            f"unmeasured_fixture_suite:in_scope={in_scope_count}:measured={parity_measured_cases}"
        )
    if parity_measured_cases > 0 and parity_rate is not None and parity_pct is not None and parity_rate < parity_floor:
        rollback_reasons.append(f"parity_below_floor:{parity_pct:.2f}%<{parity_floor * 100.0:.2f}%")
    if parity_measured_cases > 0 and ni_delta_pp is not None and ni_delta_pp < ni_floor_pp:
        rollback_reasons.append(f"ni_floor_breached:{ni_delta_pp:.2f}pp<{ni_floor_pp:.2f}pp")

    rollback_triggered = len(rollback_reasons) > 0
    rollback_reason = "; ".join(rollback_reasons) if rollback_reasons else None

    return {
        "schema": "simplify-shadow-parity@2",
        "hypothesis": "narrow_deterministic_s1_s5_advisory_shadow",
        "baseline_verdict_preserved": "KEEP",
        "enabled": True,
        "mode": "advisory_read_only",
        "audit_mode": audit_mode,
        "mutations_performed": 0,
        "live_wakes_emitted": 0,
        "total_cases": len(case_results),
        "in_scope_cases": in_scope_count,
        "parity_measured_cases": parity_measured_cases,
        "skipped_out_of_scope": skipped_out_of_scope,
        "matched_cases": matched_cases,
        "parity_rate": parity_rate,
        "parity_pct": parity_pct,
        "parity_floor": parity_floor,
        "ni_delta_pp": ni_delta_pp,
        "ni_floor_pp": ni_floor_pp,
        "s0_violations": s0_violations,
        "hold_violations": hold_violations,
        "review_cap_breaches": review_cap_breaches,
        "dropped_escalations": dropped_escalations,
        "unsafe_release_advances": unsafe_release_advances,
        "polling_wakes": polling_wakes,
        "disagreements_by_consequence": disagreements_by_consequence,
        "disagreement_details": disagreement_details,
        "proposed_actions": proposed_actions,
        "case_results": case_results,
        "rollback_triggered": rollback_triggered,
        "rollback_reason": rollback_reason,
        "rollback_reasons": rollback_reasons,
        "stdlib_imports_only": True,
        "evaluated_at_utc": datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z"),
    }


def _load_cases_from_fixtures(path: pathlib.Path) -> list[dict]:
    with path.open("r", encoding="utf-8") as fh:
        raw = json.load(fh)
    if isinstance(raw, dict) and isinstance(raw.get("cases"), list):
        return list(raw["cases"])
    if isinstance(raw, list):
        return list(raw)
    raise ValueError(f"Invalid fixture format in {path}: expected list or object with 'cases' list.")


def _infer_transition_class(state: dict) -> str:
    held, parked = _extract_held_and_parked_objectives(state)
    if parked:
        return "terminally_parked_branch"
    if held:
        return "active_hold"
    if any(
        str(o.get("objective_id") or "") not in (held | parked)
        and o.get("status") not in ("shipped", "escalated_hold")
        and int(o.get("cumulative_review_rounds", 0)) >= 2
        for o in state.get("objectives", [])
    ):
        return "review_round_cap"
    if state.get("base_advanced") or any(o.get("worker_crashed") or o.get("waiting_on_tag") for o in state.get("objectives", [])):
        return "stale_base_resume"
    return "exact_sha_release_gate"


def _load_single_state_as_case(state_path: pathlib.Path) -> list[dict]:
    with state_path.open("r", encoding="utf-8") as fh:
        state = json.load(fh)
    if not isinstance(state, dict):
        raise ValueError(f"Invalid state JSON in {state_path}: expected object.")
    return [{
        "case_id": str(state.get("task_id") or state_path.stem),
        "stratum": str(state.get("stratum") or "unknown"),
        "transition_class": _infer_transition_class(state),
        "state": state,
        "has_independent_baseline": False,
        "baseline_orchestration": None,
    }]


def main(argv: list[str]) -> int:
    # Single-toggle instant fail-closed disable checked FIRST before any I/O.
    if "--shadow-off" in argv or _env_shadow_off():
        print(json.dumps(_shadow_off_payload(), allow_nan=False))
        return 0

    if "--check-portability" in argv:
        res = check_portability()
        print(json.dumps(res, indent=2, sort_keys=True, allow_nan=False))
        return 0 if res["ok"] else 2

    fixtures_path: pathlib.Path | None = None
    state_path: pathlib.Path | None = None
    workspace_dir: pathlib.Path | None = None
    out_path: pathlib.Path | None = None
    parity_floor_raw: str | None = None
    ni_floor_raw: str | None = None

    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--fixtures" and i + 1 < len(argv):
            fixtures_path = pathlib.Path(argv[i + 1])
            i += 2
        elif arg == "--state" and i + 1 < len(argv):
            state_path = pathlib.Path(argv[i + 1])
            i += 2
        elif arg == "--workspace" and i + 1 < len(argv):
            workspace_dir = pathlib.Path(argv[i + 1])
            i += 2
        elif arg == "--out" and i + 1 < len(argv):
            out_path = pathlib.Path(argv[i + 1])
            i += 2
        elif arg == "--parity-floor" and i + 1 < len(argv):
            parity_floor_raw = argv[i + 1]
            i += 2
        elif arg == "--ni-floor-pp" and i + 1 < len(argv):
            ni_floor_raw = argv[i + 1]
            i += 2
        else:
            print(f"shadow_reconcile.py: unknown argument {arg}", file=sys.stderr)
            return 2

    if fixtures_path is None and state_path is None:
        print(
            "usage: shadow_reconcile.py [--shadow-off] [--check-portability] "
            "(--fixtures <suite.json> | --state <state.json>) [--workspace <dir>] "
            "[--out <report.json>] [--parity-floor <0.99..1.0>] [--ni-floor-pp <-2.0..0.0>]",
            file=sys.stderr,
        )
        return 2

    try:
        parity_floor = float(parity_floor_raw) if parity_floor_raw is not None else HARD_PARITY_FLOOR
        ni_floor_pp = float(ni_floor_raw) if ni_floor_raw is not None else HARD_NI_FLOOR_PP
        if fixtures_path is not None:
            cases = _load_cases_from_fixtures(fixtures_path)
        else:
            assert state_path is not None
            cases = _load_single_state_as_case(state_path)
        report = run_shadow_suite(
            cases,
            default_workspace=workspace_dir,
            parity_floor=parity_floor,
            ni_floor_pp=ni_floor_pp,
            require_paired_baseline=(fixtures_path is not None),
        )
    except Exception as exc:
        print(
            json.dumps(
                {
                    "enabled": True,
                    "mode": "advisory_read_only",
                    "error": str(exc),
                    "rollback_triggered": True,
                    "rollback_reason": f"runtime_error:{exc}",
                },
                allow_nan=False,
            )
        )
        return 2

    rendered = json.dumps(report, indent=2, sort_keys=True, allow_nan=False)
    if out_path is not None:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(rendered + "\n", encoding="utf-8")
    print(rendered)
    return 1 if report["rollback_triggered"] else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
