"""Stronger replay tests for issue #1548 (second `apm install` fails with
Content hash mismatch when the lockfile has no resolved_commit)."""

from __future__ import annotations

from datetime import datetime
from pathlib import Path
from typing import Any
from unittest.mock import patch

import pytest
import yaml
from click.testing import CliRunner

from apm_cli.cli import cli
from apm_cli.models.apm_package import (
    APMPackage,
    GitReferenceType,
    PackageInfo,
    ResolvedReference,
)
from apm_cli.models.dependency.reference import DependencyReference

_PATCH_UPDATES = "apm_cli.commands._helpers.check_for_updates"


class _UnpinnedDownloader:
    """Serves a package with no resolved commit; bytes change on every download."""

    def __init__(self, ref: str = "default") -> None:
        self.calls = 0
        self.ref = ref

    def download_package(self, repo_ref: object, target_path: Path, *args: Any, **kwargs: Any) -> PackageInfo:
        self.calls += 1
        dep_ref = repo_ref if isinstance(repo_ref, DependencyReference) else DependencyReference.parse(str(repo_ref))
        target_path = Path(target_path)
        target_path.mkdir(parents=True, exist_ok=True)
        (target_path / "apm.yml").write_text(
            yaml.safe_dump({"name": "fixture-pkg", "version": "1.0.0", "description": "replay fixture"}),
            encoding="utf-8",
        )
        (target_path / ".apm" / "instructions").mkdir(parents=True, exist_ok=True)
        (target_path / ".apm" / "instructions" / "fixture.instructions.md").write_text(
            f"---\napplyTo: '**'\n---\n# Fixture\ndownload-call: {self.calls}\n", encoding="utf-8"
        )
        return PackageInfo(
            package=APMPackage.from_apm_yml(target_path / "apm.yml"),
            install_path=target_path,
            installed_at=datetime.now().isoformat(),
            dependency_ref=dep_ref,
            resolved_reference=ResolvedReference(
                original_ref=self.ref, ref_type=GitReferenceType.BRANCH, resolved_commit=None, ref_name=self.ref
            ),
        )

    def resolve_git_reference(self, *args: Any, **kwargs: Any) -> ResolvedReference:
        return ResolvedReference(
            original_ref=self.ref, ref_type=GitReferenceType.BRANCH, resolved_commit=None, ref_name=self.ref
        )


def _project(tmp_path: Path, deps: list[str]) -> Path:
    project = tmp_path / "project"
    project.mkdir(parents=True)
    (project / ".github").mkdir()
    (project / ".github" / "copilot-instructions.md").write_text("# Project\n", encoding="utf-8")
    (project / "apm.yml").write_text(
        yaml.safe_dump(
            {"name": "replay", "version": "1.0.0", "target": "copilot", "dependencies": {"apm": deps, "mcp": []}}
        ),
        encoding="utf-8",
    )
    return project


def _install(project: Path, monkeypatch: pytest.MonkeyPatch, *extra: str):
    monkeypatch.chdir(project)
    with patch(_PATCH_UPDATES, return_value=None):
        return CliRunner().invoke(cli, ["install", *extra], catch_exceptions=False)


def _patch_downloader(monkeypatch: pytest.MonkeyPatch, downloader: _UnpinnedDownloader, resolve: bool = False) -> None:
    from apm_cli.deps import github_downloader as _ghd

    monkeypatch.setattr(_ghd.GitHubPackageDownloader, "download_package", downloader.download_package)
    if resolve:
        monkeypatch.setattr(_ghd.GitHubPackageDownloader, "resolve_git_reference", downloader.resolve_git_reference)


def _hashes(project: Path) -> dict:
    lock = yaml.safe_load((project / "apm.lock.yaml").read_text(encoding="utf-8"))
    return {d.get("repo_url"): d.get("content_hash") for d in (lock.get("dependencies") or [])}


def test_strong_repeated_installs_stay_green(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Issue: the second run 'will fail consistently'. Every later plain install must pass too."""
    project = _project(tmp_path, ["acme/fixture-pkg"])
    downloader = _UnpinnedDownloader()
    _patch_downloader(monkeypatch, downloader)
    first = _install(project, monkeypatch)
    assert first.exit_code == 0, first.output
    before = _hashes(project)
    for _ in range(2):
        again = _install(project, monkeypatch)
        assert again.exit_code == 0, again.output
        assert "Content hash mismatch" not in again.output
    assert _hashes(project) == before


def test_strong_issue_shaped_manifest_second_install(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The issue's apm.yml mixes a whole package with a virtual instructions file."""
    project = _project(
        tmp_path,
        ["acme/fixture-pkg", "acme/other-pkg/.apm/instructions/fixture.instructions.md"],
    )
    downloader = _UnpinnedDownloader()
    _patch_downloader(monkeypatch, downloader)
    first = _install(project, monkeypatch)
    assert first.exit_code == 0, first.output
    second = _install(project, monkeypatch)
    assert second.exit_code == 0, second.output
    assert "Content hash mismatch" not in second.output


def test_strong_branch_pinned_virtual_file_second_install(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The failing dep in the issue is a virtual instructions file tracking '#main'."""
    project = _project(tmp_path, ["acme/fixture-pkg/.apm/instructions/fixture.instructions.md#main"])
    downloader = _UnpinnedDownloader(ref="main")
    _patch_downloader(monkeypatch, downloader, resolve=True)
    first = _install(project, monkeypatch)
    assert first.exit_code == 0, first.output
    second = _install(project, monkeypatch)
    assert second.exit_code == 0, second.output
    assert "Content hash mismatch" not in second.output


def test_strong_update_still_accepts_new_content(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The mismatch message tells users 'apm install --update' accepts new content; that must keep working."""
    project = _project(tmp_path, ["acme/fixture-pkg"])
    downloader = _UnpinnedDownloader()
    _patch_downloader(monkeypatch, downloader)
    first = _install(project, monkeypatch)
    assert first.exit_code == 0, first.output
    before = _hashes(project)
    updated = _install(project, monkeypatch, "--update")
    assert updated.exit_code == 0, updated.output
    assert downloader.calls == 2
    assert _hashes(project) != before
    after = _install(project, monkeypatch)
    assert after.exit_code == 0, after.output
