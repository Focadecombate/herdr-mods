# Target: polish/scripts/test_guard.py
# Run: uv run --no-project --with pytest pytest polish/scripts -q
import json
import subprocess
import sys
from pathlib import Path

import pytest

GUARD = Path(__file__).with_name("test_guard.py")

PY_THREE = """\
def test_a():
    assert f(1) == 1
    assert f(2) == 2
    assert f(3) == 3


def test_b():
    assert g() == 1
"""


def git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(repo), "-c", "user.email=t@t", "-c", "user.name=t", *args],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


def put(repo: Path, name: str, text: str) -> None:
    path = repo / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)


@pytest.fixture
def make_repo(tmp_path: Path):
    def build(files: dict[str, str]) -> tuple[Path, str]:
        repo = tmp_path / "repo"
        repo.mkdir()
        git(repo, "init", "-q")
        for name, text in files.items():
            put(repo, name, text)
        git(repo, "add", ".")
        git(repo, "commit", "-qm", "base")
        return repo, git(repo, "rev-parse", "HEAD")

    return build


def guard(cwd: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(GUARD), *args],
        cwd=cwd,
        capture_output=True,
        text=True,
        check=False,
    )


def lines(result: subprocess.CompletedProcess) -> list[str]:
    return result.stdout.strip().splitlines()


def test_clean_branch_is_ok(make_repo):
    repo, base = make_repo({"test_a.py": PY_THREE})
    result = guard(repo, base)
    assert (result.returncode, lines(result)) == (0, ["OK: no weakened tests"])


def test_deleted_test_file(make_repo):
    repo, base = make_repo({"test_a.py": PY_THREE})
    (repo / "test_a.py").unlink()
    result = guard(repo, base)
    assert result.returncode == 1
    assert lines(result)[0].startswith("deleted-test-file test_a.py")


def test_pure_rename_is_not_a_deletion(make_repo):
    repo, base = make_repo({"test_a.py": PY_THREE})
    git(repo, "mv", "test_a.py", "test_b.py")
    assert guard(repo, base).returncode == 0


def test_renamed_out_of_the_test_set_is_a_deletion(make_repo):
    repo, base = make_repo({"test_a.py": PY_THREE})
    git(repo, "mv", "test_a.py", "checks.py")
    assert lines(guard(repo, base))[0].startswith("deleted-test-file test_a.py")


def test_removed_python_test(make_repo):
    repo, base = make_repo({"test_a.py": PY_THREE})
    put(repo, "test_a.py", PY_THREE.split("\n\n\n")[0] + "\n")
    out = lines(guard(repo, base))
    assert out == ["removed-test test_a.py:7 test_b"]


def test_removed_method_of_test_class(make_repo):
    old = "class TestX:\n    def test_one(self):\n        assert 1\n\n    def test_two(self):\n        assert 2\n"
    repo, base = make_repo({"test_a.py": old})
    put(repo, "test_a.py", old.split("\n\n")[0] + "\n")
    assert lines(guard(repo, base)) == ["removed-test test_a.py:5 TestX.test_two"]


def test_removed_js_test(make_repo):
    old = "it('adds', () => {\n  expect(1).toBe(1)\n})\nit('subs', () => {\n  expect(2).toBe(2)\n})\n"
    repo, base = make_repo({"a.spec.ts": old})
    put(repo, "a.spec.ts", old.split("it('subs'")[0])
    assert lines(guard(repo, base)) == ["removed-test a.spec.ts:4 subs"]


def test_test_moved_to_another_file_is_not_removed(make_repo):
    repo, base = make_repo({"test_a.py": PY_THREE})
    put(repo, "test_a.py", PY_THREE.split("\n\n\n")[0] + "\n")
    put(repo, "test_b.py", "def test_b():\n    assert g() == 1\n")
    assert guard(repo, base).returncode == 0


def test_fewer_assertions_reports_counts(make_repo):
    repo, base = make_repo({"test_a.py": PY_THREE})
    put(
        repo,
        "test_a.py",
        PY_THREE.replace("    assert f(2) == 2\n    assert f(3) == 3\n", ""),
    )
    assert lines(guard(repo, base)) == [
        "fewer-assertions test_a.py:1 test_a: assertions 3 -> 1"
    ]


def test_unittest_and_mock_assertions_are_counted(make_repo):
    old = "def test_a(self):\n    self.assertEqual(1, 1)\n    m.assert_called_once()\n    with pytest.raises(E):\n        f()\n"
    repo, base = make_repo({"test_a.py": old})
    put(repo, "test_a.py", "def test_a(self):\n    self.assertEqual(1, 1)\n")
    assert "assertions 3 -> 1" in guard(repo, base).stdout


def test_assertions_moved_into_parametrize_do_not_fire(make_repo):
    new = (
        "import pytest\n\n\n"
        "@pytest.mark.parametrize('n', [1, 2, 3])\n"
        "def test_a(n):\n    assert f(n) == n\n\n\n"
        "def test_b():\n    assert g() == 1\n"
    )
    repo, base = make_repo({"test_a.py": PY_THREE})
    put(repo, "test_a.py", new)
    assert guard(repo, base).returncode == 0


def test_assertions_moved_into_it_each_do_not_fire(make_repo):
    old = "it('adds', () => {\n  expect(f(1)).toBe(1)\n  expect(f(2)).toBe(2)\n})\n"
    new = "it.each([[1], [2]])('adds %s', (n) => {\n  expect(f(n)).toBe(n)\n})\n"
    repo, base = make_repo({"a.spec.ts": old.replace("'adds'", "'adds %s'")})
    put(repo, "a.spec.ts", new)
    assert guard(repo, base).returncode == 0


def test_each_with_fewer_rows_than_assertions_fires(make_repo):
    old = "it('adds %s', () => {\n  expect(f(1)).toBe(1)\n  expect(f(2)).toBe(2)\n  expect(f(3)).toBe(3)\n})\n"
    new = "it.each([[1], [2]])('adds %s', (n) => {\n  expect(f(n)).toBe(n)\n})\n"
    repo, base = make_repo({"a.spec.ts": old})
    put(repo, "a.spec.ts", new)
    assert "assertions 3 -> 2" in guard(repo, base).stdout


def test_same_assertion_count_with_edits_is_ok(make_repo):
    repo, base = make_repo({"test_a.py": PY_THREE})
    put(
        repo,
        "test_a.py",
        PY_THREE.replace("f(3) == 3", "f(3) == 4").replace("g() == 1", "g() == 2"),
    )
    assert guard(repo, base).returncode == 0


PY_DECORATORS = [
    "@pytest.mark.skip(reason='x')",
    "@pytest.mark.skipif(True, reason='x')",
    "@pytest.mark.xfail",
    "@unittest.skip('x')",
]
PY_CALLS = ["pytest.skip('x')", "self.skipTest('x')", "pytest.xfail('x')"]
JS_MARKERS = [
    "it.skip('x', () => {})",
    "test.skip('x', () => {})",
    "describe.skip('x', () => {})",
    "xit('x', () => {})",
    "xdescribe('x', () => {})",
    "it.todo('x')",
    "it.only('x', () => {})",
]


@pytest.mark.parametrize("marker", PY_DECORATORS)
def test_new_python_decorator_skip(make_repo, marker):
    repo, base = make_repo({"test_a.py": "# base\n"})
    put(repo, "test_a.py", f"# base\n{marker}\ndef test_a():\n    assert 1\n")
    assert lines(guard(repo, base))[0].startswith("new-skip test_a.py:2 ")


@pytest.mark.parametrize("call", PY_CALLS)
def test_new_python_skip_call(make_repo, call):
    repo, base = make_repo({"test_a.py": "# base\n"})
    put(repo, "test_a.py", f"# base\ndef test_a():\n    {call}\n    assert 1\n")
    assert lines(guard(repo, base))[0].startswith("new-skip test_a.py:3 ")


@pytest.mark.parametrize("marker", JS_MARKERS)
def test_new_js_skip_markers(make_repo, marker):
    repo, base = make_repo({"a.spec.ts": "// base\n"})
    put(repo, "a.spec.ts", f"// base\n{marker}\n")
    assert lines(guard(repo, base))[0].startswith("new-skip a.spec.ts:2 ")


@pytest.mark.parametrize(
    "body",
    [
        'MARKER = "@pytest.mark.skip"\n',
        'def test_a():\n    text = "pytest.skip(1)"\n    assert text\n',
        'def test_a():\n    """Mentions @pytest.mark.skip and pytest.skip()."""\n    assert 1\n',
        "def test_a():\n    # pytest.skip('later')\n    assert 1\n",
        "# @pytest.mark.xfail\ndef test_a():\n    assert 1\n",
    ],
)
def test_python_marker_in_string_docstring_or_comment_is_not_a_skip(make_repo, body):
    repo, base = make_repo({"test_a.py": "def test_a():\n    assert 1\n"})
    put(repo, "test_a.py", body)
    assert not any(row.startswith("new-skip") for row in lines(guard(repo, base)))


@pytest.mark.parametrize(
    "line",
    [
        'const s = "it.skip(1)"',
        "const s = 'xit(1)'",
        "foo() // it.skip('x')",
        "// it.only('x')",
    ],
)
def test_js_marker_in_string_or_comment_is_not_a_skip(make_repo, line):
    repo, base = make_repo({"a.spec.ts": "// base\n"})
    put(repo, "a.spec.ts", f"// base\n{line}\n")
    assert guard(repo, base).returncode == 0


def test_python_skip_that_exists_on_base_is_not_reported_after_a_move(make_repo):
    old = "import pytest\n\n\n@pytest.mark.skip\ndef test_a():\n    assert 1\n"
    repo, base = make_repo({"test_a.py": old})
    put(repo, "test_a.py", "# note\n" + old)
    assert guard(repo, base).returncode == 0


def test_second_skip_in_the_same_test_is_new(make_repo):
    old = "import pytest\n\n\n@pytest.mark.skip\ndef test_a():\n    assert 1\n"
    repo, base = make_repo({"test_a.py": old})
    put(repo, "test_a.py", old.replace("assert 1", "pytest.skip('x')\n    assert 1"))
    assert lines(guard(repo, base))[0].startswith("new-skip test_a.py:6 ")


def test_existing_skip_is_not_new(make_repo):
    old = "@pytest.mark.skip\ndef test_a():\n    assert 1\n"
    repo, base = make_repo({"test_a.py": old})
    put(repo, "test_a.py", old + "\n\ndef test_b():\n    assert 2\n")
    assert guard(repo, base).returncode == 0


def test_untracked_test_file_with_skip_fires(make_repo):
    repo, base = make_repo({"README.md": "x\n"})
    put(
        repo,
        "tests/test_new.py",
        "import pytest\n\n@pytest.mark.skip\ndef test_n():\n    assert 1\n",
    )
    assert lines(guard(repo, base))[0].startswith("new-skip tests/test_new.py:3 ")


@pytest.mark.parametrize(
    ("name", "old", "new"),
    [
        ("test_a.py", "    self.assertEqual(a, b)", "    self.assertTrue(a)"),
        ("test_a.py", "    self.assertEqual(a, b)", "    self.assertIn(a, b)"),
        ("test_a.py", "    assert a == b", "    assert a in b"),
        ("test_a.py", "    assert a == b", "    assert a"),
        ("test_a.py", "    assert len(xs) == 3", "    self.assertGreater(len(xs), 0)"),
        ("a.spec.ts", "  expect(a).toEqual(b)", "  expect(a).toBeTruthy()"),
        ("a.spec.ts", "  expect(a).toBe(b)", "  expect(a).toBeDefined()"),
        (
            "a.spec.ts",
            "  expect(xs.length).toBe(3)",
            "  expect(xs.length).toBeGreaterThan(0)",
        ),
    ],
)
def test_loosened_assertion_hint(make_repo, name, old, new):
    head = "def test_a(self):\n" if name.endswith(".py") else "it('a', () => {\n"
    tail = "" if name.endswith(".py") else "})\n"
    repo, base = make_repo({name: head + old + "\n" + tail})
    put(repo, name, head + new + "\n" + tail)
    result = guard(repo, base)
    assert result.returncode == 1
    assert lines(result)[0].startswith(f"loosened-assertion {name}:2 hint:")


def test_removed_message_check_next_to_kept_status_check(make_repo):
    old = "def test_a():\n    assert r.status_code == 400\n    assert r.json()['message'] == 'bad'\n"
    repo, base = make_repo({"test_a.py": old})
    put(repo, "test_a.py", "def test_a():\n    assert r.status_code == 400\n")
    out = guard(repo, base).stdout
    assert "fewer-assertions" in out
    assert "loosened-assertion test_a.py:" in out


def test_strengthened_assertion_is_ok(make_repo):
    repo, base = make_repo({"test_a.py": "def test_a():\n    assert a\n"})
    put(repo, "test_a.py", "def test_a():\n    assert a == 1\n    assert b == 2\n")
    assert guard(repo, base).returncode == 0


def test_staged_only_change_is_seen(make_repo):
    repo, base = make_repo({"test_a.py": PY_THREE})
    (repo / "test_a.py").unlink()
    git(repo, "add", "-A")
    assert guard(repo, base).returncode == 1


def test_unstaged_only_change_is_seen(make_repo):
    repo, base = make_repo({"test_a.py": PY_THREE})
    put(repo, "test_a.py", "def test_a():\n    assert f(1) == 1\n")
    assert guard(repo, base).returncode == 1


def test_committed_and_staged_changes_combine(make_repo):
    repo, base = make_repo({"test_a.py": PY_THREE})
    put(repo, "test_a.py", PY_THREE.replace("    assert f(3) == 3\n", ""))
    git(repo, "commit", "-qam", "weaken")
    put(
        repo,
        "test_a.py",
        PY_THREE.replace("    assert f(2) == 2\n    assert f(3) == 3\n", ""),
    )
    git(repo, "add", "-A")
    assert "assertions 3 -> 1" in guard(repo, base).stdout


def test_non_test_files_are_ignored(make_repo):
    repo, base = make_repo(
        {"src/mod.py": "def test_like():\n    assert 1\n", "conftest.py": "x = 1\n"}
    )
    (repo / "src/mod.py").unlink()
    (repo / "conftest.py").unlink()
    assert guard(repo, base).returncode == 0


@pytest.mark.parametrize(
    "path", ["tests/helpers.py", "__tests__/util.ts", "cypress/support.js", "a.cy.ts"]
)
def test_test_directories_and_cypress_count_as_tests(make_repo, path):
    repo, base = make_repo({path: "x\n"})
    (repo / path).unlink()
    assert lines(guard(repo, base))[0].startswith(f"deleted-test-file {path}")


def test_json_output(make_repo):
    repo, base = make_repo({"test_a.py": PY_THREE})
    (repo / "test_a.py").unlink()
    result = guard(repo, base, "--json")
    assert result.returncode == 1
    found = json.loads(result.stdout)
    assert found[0]["kind"] == "deleted-test-file"
    assert found[0]["file"] == "test_a.py"


def test_json_output_when_clean_is_an_empty_list(make_repo):
    repo, base = make_repo({"test_a.py": PY_THREE})
    result = guard(repo, base, "--json")
    assert (result.returncode, json.loads(result.stdout)) == (0, [])


def test_unknown_base_is_exit_2(make_repo):
    repo, _ = make_repo({"test_a.py": PY_THREE})
    assert guard(repo, "no-such-ref").returncode == 2


def test_not_a_repo_is_exit_2(tmp_path):
    assert guard(tmp_path, "HEAD").returncode == 2


def test_missing_base_is_exit_2(tmp_path):
    assert guard(tmp_path).returncode == 2
