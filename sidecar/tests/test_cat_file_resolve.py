"""J2T / F10: sidecar cat-file path resolution boundary parity tests."""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
HOST_PATH = REPO_ROOT / "sidecar" / "cats_host.py"
FIXTURE_PATH = REPO_ROOT / "tests" / "fixtures" / "pathIdentityCases.json"
HOST_FAMILY = "win32" if os.name == "nt" else "posix"


def _load_host():
    spec = importlib.util.spec_from_file_location("cats_host_cat_file_resolve_under_test", HOST_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


host = _load_host()
FIXTURE = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
BOUNDARY_CASES = [
    case
    for case in FIXTURE["boundaryCases"]
    if not case.get("platform") or case.get("platform") == HOST_FAMILY
]


def _norm(path: str) -> str:
    return os.path.normcase(os.path.abspath(path))


def _setup_root(tmp_path: Path) -> Path:
    root = (tmp_path / "root").resolve()
    root.mkdir(parents=True, exist_ok=True)
    (root / "SOUL.md").write_text("soul", encoding="utf-8")
    memory = root / "memory"
    memory.mkdir(exist_ok=True)
    (memory / "notes.md").write_text("notes", encoding="utf-8")
    return root


def _cleanup_partial_link(link: Path) -> None:
    if not os.path.lexists(link):
        return
    try:
        os.rmdir(link)
    except OSError:
        try:
            os.unlink(link)
        except OSError:
            pass


def _make_dir_link(link: Path, target: Path) -> None:
    try:
        link.symlink_to(target, target_is_directory=True)
        return
    except (OSError, NotImplementedError) as exc:
        if os.name == "nt":
            _cleanup_partial_link(link)
            proc = subprocess.run(
                ["cmd", "/c", "mklink", "/J", str(link), str(target)],
                capture_output=True,
                text=True,
                check=False,
            )
            if proc.returncode == 0 and os.path.lexists(link):
                return
            pytest.skip(f"directory symlink/junction unavailable on this host: {exc}")
        pytest.skip(f"directory symlink unavailable on this host: {exc}")


@pytest.fixture
def boundary_tmp(tmp_path: Path) -> Path:
    (tmp_path / "workspace").mkdir(parents=True, exist_ok=True)
    return tmp_path


@pytest.mark.parametrize("case", BOUNDARY_CASES, ids=lambda case: case["name"])
def test_shared_boundary_fixture_cases(case, boundary_tmp):
    def expand(value: str) -> str:
        return value.replace("${TMP}", str(boundary_tmp))

    policy = case["policy"]
    result = host._resolve_path_boundary(
        expand(case["base"]),
        expand(case["target"]),
        reject_unc=policy.get("rejectUnc", True),
        allow_root=policy.get("allowRoot", False),
        trim=policy.get("trim", False),
        realpath=policy.get("realpath", "none"),
    )
    if case["expect"] == "allow":
        assert result["ok"] is True, result
        if "expectedPath" in case:
            assert _norm(result["path"]) == _norm(expand(case["expectedPath"])), result
        if "expectedExisted" in case:
            assert result.get("existed") is case["expectedExisted"], result
    else:
        assert result["ok"] is False, result
        if "reason" in case:
            assert result["reason"] == case["reason"], result


def test_resolve_normal_existing_nested_and_root(tmp_path):
    root = _setup_root(tmp_path)

    candidate, rel, error = host._cat_file_resolve(root, "SOUL.md")
    assert error is None
    assert rel == "SOUL.md"
    assert candidate is not None
    assert _norm(str(candidate)) == _norm(str(root / "SOUL.md"))

    candidate, rel, error = host._cat_file_resolve(root, "memory/notes.md")
    assert error is None
    assert rel == "memory/notes.md"
    assert candidate is not None
    assert _norm(str(candidate)) == _norm(str(root / "memory" / "notes.md"))

    candidate, rel, error = host._cat_file_resolve(root, "new/sub/file.txt")
    assert error is None
    assert rel == "new/sub/file.txt"
    assert candidate is not None
    assert not candidate.exists()
    assert _norm(str(candidate)) == _norm(str(root / "new" / "sub" / "file.txt"))

    for raw in ("", ".", None):
        candidate, rel, error = host._cat_file_resolve(root, raw)
        assert error is None
        assert rel == ""
        assert candidate == root


@pytest.mark.parametrize(
    ("raw", "expected_error"),
    [
        ("src\\a.ts", "backslash path is not allowed"),
        ("memory\\notes.md", "backslash path is not allowed"),
        ("C:\\Work\\Repo\\a.ts", "absolute path is not allowed"),
        ("C:relative.txt", "absolute path is not allowed"),
        ("/etc/passwd", "absolute path is not allowed"),
        ("//server/share/file.txt", "absolute path is not allowed"),
        ("\\\\server\\share\\file.txt", "absolute path is not allowed"),
        ("memory/a:b.txt", "invalid path character"),
        ("bad\x00name.txt", "path contains NUL byte"),
        (" leading.txt", "path must not contain leading or trailing whitespace"),
        ("trailing.txt ", "path must not contain leading or trailing whitespace"),
        ("\tSOUL.md", "path must not contain leading or trailing whitespace"),
        ("../outside.txt", "path traversal is not allowed"),
        ("memory/../../outside.txt", "path traversal is not allowed"),
        ("memory/./notes.md", "path traversal is not allowed"),
        ("memory//notes.md", "path traversal is not allowed"),
        ("memory/", "path traversal is not allowed"),
    ],
)
def test_python_stricter_input_rejections(tmp_path, raw, expected_error):
    root = _setup_root(tmp_path)
    candidate, rel, error = host._cat_file_resolve(root, raw)
    assert candidate is None
    assert rel == ""
    assert error == expected_error


def test_non_string_and_non_directory_ancestor_rejected(tmp_path):
    root = _setup_root(tmp_path)
    candidate, rel, error = host._cat_file_resolve(root, 123)
    assert candidate is None and rel == "" and error == "path must be a string"

    candidate, rel, error = host._cat_file_resolve(root, "SOUL.md/child.txt")
    assert candidate is None and rel == ""
    assert error == "path could not be resolved"


def test_parent_fallback_symlink_escape(tmp_path):
    root = (tmp_path / "root").resolve()
    root.mkdir()
    outside = (tmp_path / "outside").resolve()
    outside.mkdir()
    (outside / "leak.txt").write_text("OUTSIDE-LEAK", encoding="utf-8")
    link = root / "escape-link"
    _make_dir_link(link, outside)

    for raw in ("escape-link/leak.txt", "escape-link/new/sub/file.txt"):
        candidate, rel, error = host._cat_file_resolve(root, raw)
        assert candidate is None, raw
        assert rel == "", raw
        assert error == "path escapes cat home", (raw, error)


def test_dangling_symlink_fails_closed(tmp_path):
    root = (tmp_path / "root").resolve()
    root.mkdir()
    link = root / "dangling.txt"
    target = (tmp_path / "missing-target.txt").resolve()
    created = False
    try:
        link.symlink_to(target)
        created = True
    except (OSError, NotImplementedError) as exc:
        if os.name == "nt":
            _cleanup_partial_link(link)
            proc = subprocess.run(
                ["cmd", "/c", "mklink", "/J", str(link), str(target)],
                capture_output=True,
                text=True,
                check=False,
            )
            created = proc.returncode == 0 and os.path.lexists(link)
        if not created:
            pytest.skip(f"dangling symlink/junction unavailable on this host: {exc}")

    candidate, rel, error = host._cat_file_resolve(root, "dangling.txt")
    assert candidate is None
    assert rel == ""
    assert error == "path could not be resolved"

    existing_mode = host._resolve_path_boundary(
        str(root),
        "dangling.txt",
        reject_unc=True,
        allow_root=False,
        trim=False,
        realpath="existing",
    )
    assert existing_mode["ok"] is False
    assert existing_mode["reason"] == "io_error"

    parent_mode = host._resolve_path_boundary(
        str(root),
        "dangling.txt",
        reject_unc=True,
        allow_root=False,
        trim=False,
        realpath="parent-fallback",
    )
    assert parent_mode["ok"] is False
    assert parent_mode["reason"] == "io_error"


def test_prefix_sibling_boundary_and_case_rules(tmp_path):
    base = str(tmp_path / "ws")
    sibling = str(tmp_path / "ws-sibling")

    assert host._path_within_boundary(base, os.path.join(base, "a.txt"), allow_root=False) is True
    assert host._path_within_boundary(base, os.path.join(sibling, "a.txt"), allow_root=False) is False
    assert host._path_within_boundary(base, base, allow_root=False) is False
    assert host._path_within_boundary(base, base, allow_root=True) is True

    escaped = host._resolve_path_boundary(
        base,
        "../ws-sibling/a.txt",
        reject_unc=True,
        allow_root=False,
        trim=False,
        realpath="none",
    )
    assert escaped["ok"] is False
    assert escaped["reason"] == "escape"

    if os.name == "nt":
        assert host._path_within_boundary(base, base.upper(), allow_root=True) is True
        assert host._path_within_boundary(
            base, os.path.join(sibling, "a.txt").upper(), allow_root=False
        ) is False
    else:
        assert host._path_within_boundary(base, base.upper(), allow_root=True) is False
        assert host._path_within_boundary(
            base, os.path.join(base, "a.txt").upper(), allow_root=False
        ) is False


@pytest.mark.skipif(os.name != "nt", reason="Windows case-insensitive filesystem semantics")
def test_windows_case_insensitive_resolution(tmp_path):
    root = _setup_root(tmp_path)
    candidate, rel, error = host._cat_file_resolve(root, "soul.md")
    assert error is None
    assert rel == "soul.md"
    assert candidate is not None
    assert candidate.exists()


def test_existing_realpath_policy_allows_inside_and_rejects_missing(tmp_path):
    root = _setup_root(tmp_path)
    ok = host._resolve_path_boundary(
        str(root),
        "SOUL.md",
        reject_unc=True,
        allow_root=False,
        trim=False,
        realpath="existing",
    )
    assert ok["ok"] is True
    assert ok["existed"] is True
    assert _norm(ok["path"]) == _norm(str(root / "SOUL.md"))

    missing = host._resolve_path_boundary(
        str(root),
        "missing.txt",
        reject_unc=True,
        allow_root=False,
        trim=False,
        realpath="existing",
    )
    assert missing["ok"] is False
    assert missing["reason"] == "not_found"