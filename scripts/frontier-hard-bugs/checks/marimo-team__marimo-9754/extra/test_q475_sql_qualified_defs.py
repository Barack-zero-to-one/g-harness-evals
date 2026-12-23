"""Stronger tests for marimo-team/marimo#9754: SQL tables with the same leaf name in different schemas are not redefinitions."""

from __future__ import annotations

import pytest

from marimo._ast import compiler
from marimo._dependencies.dependencies import DependencyManager
from marimo._lint.validate_graph import check_for_errors
from marimo._messaging.errors import MultipleDefinitionError
from marimo._runtime import dataflow
from marimo._types.ids import CellId_t

pytestmark = pytest.mark.skipif(not DependencyManager.duckdb.has(), reason="duckdb is required")


def _cell(cid: str, code: str):
    return compiler.compile_cell(code, cell_id=CellId_t(cid))


def _sql(stmt: str) -> str:
    return f'mo.sql("{stmt}")'


def _graph(*cells: tuple[str, str]) -> dataflow.DirectedGraph:
    g = dataflow.DirectedGraph()
    for cid, code in cells:
        g.register_cell(CellId_t(cid), _cell(cid, code))
    return g


def _multi_def_errors(errors) -> dict[str, set[str]]:
    out: dict[str, set[str]] = {}
    for cid, errs in errors.items():
        for e in errs:
            if isinstance(e, MultipleDefinitionError):
                out.setdefault(str(cid), set()).update(str(c) for c in e.cells)
    return out


def test_q475_issue_repro_reports_no_redefinition():
    g = _graph(
        ("0", _sql("CREATE TABLE finance.datalake.xx (id INT)")),
        ("1", _sql("CREATE TABLE finance.information_layer.xx (id INT)")),
    )
    assert g.get_multiply_defined() == []
    assert _multi_def_errors(check_for_errors(g)) == {}


def test_q475_schema_only_vs_catalog_schema_qualified_do_not_conflict():
    g = _graph(
        ("0", _sql("CREATE TABLE datalake.xx (id INT)")),
        ("1", _sql("CREATE TABLE finance.information_layer.xx (id INT)")),
        ("2", _sql("CREATE TABLE other_schema.xx (id INT)")),
    )
    assert g.get_multiply_defined() == []
    assert _multi_def_errors(check_for_errors(g)) == {}


def test_q475_delete_and_readd_tracks_exact_qualified_conflicts():
    g = _graph(
        ("0", _sql("CREATE TABLE a.xx (id INT)")),
        ("1", _sql("CREATE TABLE b.xx (id INT)")),
        ("2", _sql("CREATE TABLE b.xx (id INT)")),
    )
    assert _multi_def_errors(check_for_errors(g)) == {"1": {"2"}, "2": {"1"}}
    g.delete_cell(CellId_t("2"))
    assert g.get_multiply_defined() == []
    g.register_cell(CellId_t("3"), _cell("3", _sql("CREATE TABLE a.xx (id INT)")))
    assert g.get_multiply_defined() == ["xx"]
    assert _multi_def_errors(check_for_errors(g)) == {"0": {"3"}, "3": {"0"}}
    # The issue's Interface: the registry returns each conflicting name with its cells.
    pairs = g.definition_registry.get_multiply_defined()
    assert [(name, {str(c) for c in cells}) for name, cells in pairs] == [("xx", {"0", "3"})]


def test_q475_deleting_one_schema_table_keeps_the_other_owned():
    g = _graph(
        ("0", _sql("CREATE TABLE finance.datalake.xx (id INT)")),
        ("1", _sql("CREATE TABLE finance.information_layer.xx (id INT)")),
    )
    assert g.get_multiply_defined() == []
    assert g.get_defining_cells("xx") == {CellId_t("0"), CellId_t("1")}
    g.delete_cell(CellId_t("1"))
    assert g.get_defining_cells("xx") == {CellId_t("0")}
    assert g.get_multiply_defined() == []


def test_q475_guard_python_and_unqualified_sql_same_name_still_conflict():
    g = _graph(
        ("0", "xx = 1"),
        ("1", _sql("CREATE TABLE xx (id INT)")),
    )
    assert g.get_multiply_defined() == ["xx"]
    assert _multi_def_errors(check_for_errors(g)) == {"0": {"1"}, "1": {"0"}}
