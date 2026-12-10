#!/usr/bin/env -S python3 -I
"""Deterministic check that a branch did not weaken its tests.

test_guard.py <base> [--json]

Compares the merge base of <base> and HEAD with the working tree (committed, staged and
unstaged changes, plus untracked files) in the current repo, for test files only:
test_*.py, *_test.py, *.spec.ts(x), *.test.ts(x), *.spec.js, *.test.js, *.cy.ts, and any
.py, .ts, .tsx or .js file under a tests/, __tests__/ or cypress/ directory. conftest.py
and __init__.py are never test files.

Prints one line per finding, "<kind> <file>[:line] <detail>":
  deleted-test-file     a test file was removed (a rename that stays a test file is not)
  removed-test          a test that existed on base is gone, and no other file in the diff has one with that name
  fewer-assertions      a test that exists on both sides has fewer assertions (times parametrize or each cases)
  new-skip              an added line carries a skip, xfail, todo or focus marker
  loosened-assertion    a hint: an assertion line replaced by an obviously weaker one

Exit 0 with "OK: no weakened tests", 1 when anything fires, 2 on usage or git errors.
--json prints the findings as a list of objects instead.

Limits, so a reviewer knows what to trust:
  Python tests are found with ast: top-level "def test_*" and "test*" methods of Test* classes
  or of classes with a *TestCase base. A file that does not parse is skipped. Parametrize cases
  are counted only for a literal list or tuple; any other argument makes the comparison skip.
  JS and TS tests are found with regexes: it, test (and .only, .skip, .concurrent, x-prefixed)
  with a quoted title, and it.each or test.each with an array or a template table. A test body
  runs until the next test call, so assertions in a trailing afterEach or in a describe block
  after the last test count toward that test. Same-title tests in one file are summed.
  Assertions are counted as lines of code, so a loop or a helper that asserts counts once.
  Moved-test detection matches by name only. loosened-assertion pairs removed and added lines
  of one hunk by position and knows only the obvious rewrites; expect misses and false hits.
"""

import argparse
import ast
import json
import re
import subprocess
import sys
from collections import Counter
from dataclasses import asdict, dataclass
from pathlib import Path, PurePosixPath

PY_NAME = re.compile(r"test_.*\.py|.*_test\.py")
JS_NAME = re.compile(r".*\.(?:spec|test)\.(?:tsx?|js)|.*\.cy\.ts")
NOT_TESTS = {"conftest.py", "__init__.py"}
TEST_DIRS = {"tests", "__tests__", "cypress"}
DIR_SUFFIXES = {".py", ".ts", ".tsx", ".js"}

JS_SKIP = re.compile(
    r"\b(?:it|test|describe)\.skip\(|\bxit\(|\bxdescribe\(|\bit\.todo\(|\.only\("
)
PY_SKIP_ATTR = re.compile(r"pytest\.mark\.(?:skip|skipif|xfail)|unittest\.skip\w*")
PY_SKIP_CALLS = {"pytest.skip", "pytest.xfail", "self.skipTest"}
ASSERT_LINE = {
    "py": re.compile(r"^\s*(?:assert\b|self\.assert|.*\.assert_|.*pytest\.raises)"),
    "js": re.compile(r"\bexpect\(|\.should\(|\bassert\."),
}
LOOSEN = {
    "py": [
        (
            "assertEqual to assertTrue or assertIn",
            r"\bassertEqual\(",
            r"\bassert(?:True|In)\(",
        ),
        (
            "exact count to a lower bound",
            r"==\s*\d+\s*$|\bassertEqual\(.*\b\d+\)",
            r"\bassertGreater(?:Equal)?\(|^\s*assert\s.*>=?\s*\d",
        ),
        ("== to in", r"^\s*assert\s.*==", r"^\s*assert\s(?!.*==).*\sin\s"),
        (
            "== to a bare truthiness check",
            r"^\s*assert\s.*==",
            r"^\s*assert\s+(?!.*(?:==|!=|<|>|\bin\b|\bis\b))",
        ),
    ],
    "js": [
        (
            "exact count to a lower bound",
            r"toHaveLength\(\d+\)|\.toBe\(\d+\)|\.toEqual\(\d+\)",
            r"toBeGreaterThan(?:OrEqual)?\(",
        ),
        (
            "toEqual or toBe to toBeTruthy or toBeDefined",
            r"\.(?:toEqual|toBe|toStrictEqual)\(",
            r"\.(?:toBeTruthy|toBeDefined)\(",
        ),
    ],
}
DROPPED_CHECK = re.compile(r"message|detail|status", re.IGNORECASE)
JS_TEST = re.compile(
    r"""\bx?(?:it|test)(?:\.(?:only|skip|concurrent|todo))*\s*\(\s*(?P<q>['"`])(?P<title>.*?)(?P=q)"""
)
JS_EACH = re.compile(
    r"\bx?(?:it|test)(?:\.(?:only|skip|concurrent))*\.each\s*(?P<open>[(`])"
)
JS_TITLE = re.compile(r"""\s*\(\s*(?P<q>['"`])(?P<title>.*?)(?P=q)""")
HUNK = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)")
QUOTES = "'\"`"
PAIRS = {"(": ")", "[": "]", "{": "}"}


class GitError(Exception):
    pass


@dataclass
class Finding:
    kind: str
    file: str
    line: int | None
    detail: str

    def text(self) -> str:
        where = self.file if self.line is None else f"{self.file}:{self.line}"
        return f"{self.kind} {where} {self.detail}"


@dataclass
class CaseInfo:
    line: int
    assertions: int
    cases: int | None

    def total(self) -> int | None:
        return None if self.cases is None else self.assertions * self.cases


@dataclass
class Hunk:
    start: int
    removed: list[str]
    added: list[str]


def is_test_file(path: str) -> bool:
    p = PurePosixPath(path)
    if p.name in NOT_TESTS:
        return False
    if PY_NAME.fullmatch(p.name) or JS_NAME.fullmatch(p.name):
        return True
    return p.suffix in DIR_SUFFIXES and bool(TEST_DIRS & set(p.parts[:-1]))


def language(path: str) -> str:
    return "py" if path.endswith(".py") else "js"


def git(*args: str) -> str:
    done = subprocess.run(
        ["git", "-c", "core.quotepath=off", *args],
        capture_output=True,
        text=True,
        check=False,
    )
    if done.returncode != 0:
        raise GitError(done.stderr.strip() or f"git {args[0]} failed")
    return done.stdout


# Python


def is_function(node: ast.AST) -> bool:
    return isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef)


def is_test_class(node: ast.AST) -> bool:
    if not isinstance(node, ast.ClassDef):
        return False
    bases = [
        b.attr if isinstance(b, ast.Attribute) else getattr(b, "id", "")
        for b in node.bases
    ]
    return node.name.startswith("Test") or any(b.endswith("TestCase") for b in bases)


def is_assertion(node: ast.AST) -> bool:
    if isinstance(node, ast.Assert):
        return True
    if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)):
        return False
    return node.func.attr.startswith("assert") or node.func.attr == "raises"


def parametrize_cases(node: ast.FunctionDef | ast.AsyncFunctionDef) -> int | None:
    cases: int | None = 1
    for deco in node.decorator_list:
        is_param = (
            isinstance(deco, ast.Call)
            and isinstance(deco.func, ast.Attribute)
            and deco.func.attr == "parametrize"
        )
        if not is_param:
            continue
        values = deco.args[1] if len(deco.args) > 1 else None
        if not isinstance(values, ast.List | ast.Tuple):
            return None
        cases = len(values.elts) * (cases or 1)
    return cases


def python_info(node: ast.FunctionDef | ast.AsyncFunctionDef) -> CaseInfo:
    count = sum(is_assertion(n) for n in ast.walk(node))
    return CaseInfo(node.lineno, count, parametrize_cases(node))


def class_tests(node: ast.ClassDef) -> dict[str, CaseInfo]:
    return {
        f"{node.name}.{item.name}": python_info(item)
        for item in node.body
        if is_function(item) and item.name.startswith("test")
    }


def python_tests(source: str) -> dict[str, CaseInfo]:
    found: dict[str, CaseInfo] = {}
    for node in ast.parse(source).body:
        if is_function(node) and node.name.startswith("test_"):
            found[node.name] = python_info(node)
        elif is_test_class(node):
            found.update(class_tests(node))
    return found


# JS and TS


def skip_string(text: str, i: int) -> int:
    quote = text[i]
    i += 1
    while i < len(text) and text[i] != quote:
        i += 2 if text[i] == "\\" else 1
    return i


def match_close(text: str, start: int) -> int:
    depth = 0
    i = start
    while i < len(text):
        ch = text[i]
        if ch in QUOTES:
            i = skip_string(text, i)
        elif ch in PAIRS:
            depth += 1
        elif ch in ")]}":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def count_items(inner: str) -> int:
    depth = items = i = 0
    pending = False
    while i < len(inner):
        ch = inner[i]
        if ch in QUOTES:
            i = skip_string(inner, i)
            pending = True
        elif ch in PAIRS:
            depth += 1
            pending = True
        elif ch in ")]}":
            depth -= 1
        elif ch == "," and depth == 0:
            items += pending
            pending = False
        elif not ch.isspace():
            pending = True
        i += 1
    return items + pending


def each_cases(text: str, open_at: int) -> tuple[int | None, int]:
    """Row count of an each call and the index just after its argument."""
    if text[open_at] == "`":
        end = skip_string(text, open_at)
        rows = [r for r in text[open_at + 1 : end].splitlines() if r.strip()]
        return max(len(rows) - 1, 0), end + 1
    close = match_close(text, open_at)
    inner = text[open_at + 1 : close].strip()
    array_end = match_close(inner, 0) if inner.startswith("[") else -1
    return (count_items(inner[1:array_end]) if array_end > 0 else None), close + 1


def js_calls(text: str) -> list[tuple[int, int, str, int | None]]:
    """(start, body start, title, cases) for each test call, in file order."""
    calls = [(m.start(), m.end(), m["title"], 1) for m in JS_TEST.finditer(text)]
    for m in JS_EACH.finditer(text):
        cases, after = each_cases(text, m.end() - 1)
        title = JS_TITLE.match(text, after)
        if title:
            calls.append((m.start(), title.end(), title["title"], cases))
    return sorted(calls, key=lambda c: c[0])


def js_tests(text: str) -> dict[str, CaseInfo]:
    calls = js_calls(text)
    found: dict[str, CaseInfo] = {}
    for n, (start, body_at, title, cases) in enumerate(calls):
        stop = calls[n + 1][0] if n + 1 < len(calls) else len(text)
        count = len(ASSERT_LINE["js"].findall(text[body_at:stop]))
        info = CaseInfo(text.count("\n", 0, start) + 1, count, cases)
        found[title] = merge(found[title], info) if title in found else info
    return found


def merge(a: CaseInfo, b: CaseInfo) -> CaseInfo:
    parts = (a.total(), b.total())
    total = None if None in parts else sum(p for p in parts if p is not None)
    return CaseInfo(a.line, total or 0, None if total is None else 1)


def parse_tests(path: str, text: str) -> dict[str, CaseInfo] | None:
    if language(path) == "js":
        return js_tests(text)
    try:
        return python_tests(text)
    except SyntaxError:
        return None


# Git inputs


Entry = tuple[str, str | None, str | None]


def name_status_entry(status: str, paths: list[str]) -> Entry:
    if status == "R":
        return status, paths[0], paths[1]
    if status == "A":
        return status, None, paths[0]
    return status, paths[0], None if status == "D" else paths[0]


def parse_name_status(raw: str) -> list[Entry]:
    tokens = raw.split("\0")
    out: list[Entry] = []
    i = 0
    while i < len(tokens) and tokens[i]:
        status = tokens[i][0]
        width = 3 if status == "R" else 2
        out.append(name_status_entry(status, tokens[i + 1 : i + width]))
        i += width
    return out


def name_status(fork: str) -> list[Entry]:
    """(status letter, old path, new path) from base to the working tree, untracked included."""
    out = parse_name_status(git("diff", "-z", "-M", "--name-status", fork))
    untracked = git("ls-files", "-z", "--others", "--exclude-standard").split("\0")
    return out + [("A", None, path) for path in untracked if path]


def section_path(rows: list[str]) -> str | None:
    for row in rows:
        if row.startswith("@@"):
            return None
        if row.startswith("+++ "):
            return None if row.endswith("/dev/null") else row[6:].rstrip("\t")
    return None


def section_hunks(rows: list[str]) -> list[Hunk]:
    hunks: list[Hunk] = []
    for row in rows:
        match = HUNK.match(row)
        if match:
            hunks.append(Hunk(int(match[1]), [], []))
        elif hunks and row[:1] in ("-", "+"):
            (hunks[-1].removed if row[0] == "-" else hunks[-1].added).append(row[1:])
    return hunks


def parse_hunks(diff: str) -> dict[str, list[Hunk]]:
    hunks: dict[str, list[Hunk]] = {}
    for section in re.split(r"^(?=diff --git)", diff, flags=re.MULTILINE):
        rows = section.splitlines()
        path = section_path(rows)
        if path:
            hunks[path] = section_hunks(rows)
    return hunks


def old_text(fork: str, path: str) -> str:
    return git("show", f"{fork}:{path}")


# Checks


def changed_assertion_counts(old: CaseInfo, new: CaseInfo) -> tuple[int, int] | None:
    before, after = old.total(), new.total()
    if before is None or after is None or after >= before:
        return None
    return before, after


def compare_tests(
    path: str, old: dict[str, CaseInfo], new: dict[str, CaseInfo], elsewhere: set[str]
) -> list[Finding]:
    found = []
    for name, info in old.items():
        if name not in new:
            if name.split(".")[-1] not in elsewhere:
                found.append(Finding("removed-test", path, info.line, name))
            continue
        counts = changed_assertion_counts(info, new[name])
        if counts:
            detail = f"{name}: assertions {counts[0]} -> {counts[1]}"
            found.append(Finding("fewer-assertions", path, new[name].line, detail))
    return found


def inert_prefix(prefix: str) -> bool:
    """True when a marker after this text on its line is in a string or a // comment."""
    return "//" in prefix or any(prefix.count(q) % 2 for q in QUOTES)


def js_skip_findings(path: str, added: list[tuple[int, str]]) -> list[Finding]:
    found = []
    for no, line in added:
        match = JS_SKIP.search(line)
        if match and not inert_prefix(line[: match.start()]):
            found.append(Finding("new-skip", path, no, line.strip()))
    return found


def skip_marker(node: ast.AST) -> str | None:
    if isinstance(node, ast.Attribute):
        text = ast.unparse(node)
        return text if PY_SKIP_ATTR.fullmatch(text) else None
    if isinstance(node, ast.Call) and ast.unparse(node.func) in PY_SKIP_CALLS:
        return ast.unparse(node.func)
    return None


def python_skips(node: ast.AST, scope: str = "") -> list[tuple[tuple[str, str], int]]:
    """((enclosing def or class, marker), line) for every skip marker in the code."""
    if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef | ast.ClassDef):
        scope = f"{scope}.{node.name}"
    found = []
    marker = skip_marker(node)
    if marker:
        found.append(((scope, marker), node.lineno))
    for child in ast.iter_child_nodes(node):
        found += python_skips(child, scope)
    return found


def python_skip_findings(path: str, before: str | None, after: str) -> list[Finding]:
    try:
        now = python_skips(ast.parse(after))
        was = (
            Counter(k for k, _ in python_skips(ast.parse(before)))
            if before
            else Counter()
        )
    except SyntaxError:
        return []
    found = []
    for key, line in now:
        if was[key] > 0:
            was[key] -= 1
        else:
            found.append(Finding("new-skip", path, line, key[1]))
    return sorted(found, key=lambda f: f.line or 0)


def weaker_pair(lang: str, old: str, new: str) -> str | None:
    if not ASSERT_LINE[lang].search(old):
        return None
    for label, before, after in LOOSEN[lang]:
        if re.search(before, old) and re.search(after, new):
            return label
    return None


def assertion_lines(lang: str, rows: list[str]) -> list[str]:
    return [r for r in rows if ASSERT_LINE[lang].search(r)]


def kept_status_check(lang: str, lines: list[str], start: int) -> bool:
    window = lines[max(start - 4, 0) : start + 3]
    return any("status" in r and ASSERT_LINE[lang].search(r) for r in window)


def dropped_check(lang: str, hunk: Hunk, lines: list[str]) -> bool:
    gone = assertion_lines(lang, hunk.removed)
    if len(gone) <= len(assertion_lines(lang, hunk.added)):
        return False
    return any(DROPPED_CHECK.search(r) for r in gone) and kept_status_check(
        lang, lines, hunk.start
    )


def loosened_findings(
    path: str, hunks: list[Hunk], new_lines: list[str]
) -> list[Finding]:
    lang = language(path)
    found = []
    for hunk in hunks:
        for offset, (old, new) in enumerate(
            zip(hunk.removed, hunk.added, strict=False)
        ):
            label = weaker_pair(lang, old, new)
            if label:
                found.append(
                    Finding(
                        "loosened-assertion",
                        path,
                        hunk.start + offset,
                        f"hint: {label}",
                    )
                )
        if dropped_check(lang, hunk, new_lines):
            detail = "hint: a message or status assertion was removed next to a kept status check"
            found.append(Finding("loosened-assertion", path, hunk.start, detail))
    return found


def added_lines(hunks: list[Hunk], whole: str | None) -> list[tuple[int, str]]:
    if whole is not None:
        return list(enumerate(whole.splitlines(), 1))
    return [(h.start + i, row) for h in hunks for i, row in enumerate(h.added)]


@dataclass
class SourceFile:
    path: str
    whole: str | None
    text: str
    old_source: str | None
    before: dict[str, CaseInfo] | None
    after: dict[str, CaseInfo] | None


def deleted_finding(old: str | None, new: str | None) -> Finding | None:
    if not (old and is_test_file(old)) or (new and is_test_file(new)):
        return None
    detail = "removed" if new is None else f"renamed to {new}"
    return Finding("deleted-test-file", old, None, detail)


def load_file(root: Path, fork: str, entry: Entry) -> SourceFile | None:
    status, old, new = entry
    if not (new and is_test_file(new)):
        return None
    text = (root / new).read_text(errors="replace")
    was_test = bool(old and is_test_file(old))
    source = old_text(fork, old) if old and was_test else None
    before = parse_tests(old, source) if old and source is not None else None
    whole = text if status == "A" else None
    return SourceFile(new, whole, text, source, before, parse_tests(new, text))


def skip_findings(f: SourceFile, hunks: list[Hunk]) -> list[Finding]:
    if language(f.path) == "py":
        return python_skip_findings(f.path, f.old_source, f.text)
    return js_skip_findings(f.path, added_lines(hunks, f.whole))


def file_findings(
    f: SourceFile, hunks: list[Hunk], elsewhere: set[str]
) -> list[Finding]:
    found: list[Finding] = []
    if f.before is not None and f.after is not None:
        found += compare_tests(f.path, f.before, f.after, elsewhere)
    found += skip_findings(f, hunks)
    return found + loosened_findings(f.path, hunks, f.text.splitlines())


def other_names(files: list[SourceFile], path: str) -> set[str]:
    return {
        name.split(".")[-1] for o in files if o.path != path for name in o.after or {}
    }


def analyse(root: Path, fork: str) -> list[Finding]:
    hunks = parse_hunks(git("diff", "-U0", "-M", "--no-color", fork))
    entries = name_status(fork)
    findings = list(filter(None, (deleted_finding(e[1], e[2]) for e in entries)))
    files = list(filter(None, (load_file(root, fork, e) for e in entries)))
    for f in files:
        findings += file_findings(f, hunks.get(f.path, []), other_names(files, f.path))
    return findings


def run(base: str) -> list[Finding]:
    root = Path(git("rev-parse", "--show-toplevel").strip())
    fork = git("merge-base", base, "HEAD").strip()
    return analyse(root, fork)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Check that a branch did not weaken its tests"
    )
    parser.add_argument("base")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    try:
        findings = run(args.base)
    except (GitError, OSError) as err:
        print(f"test_guard: {err}", file=sys.stderr)
        return 2
    if args.json:
        print(json.dumps([asdict(f) for f in findings], indent=2))
    elif findings:
        print("\n".join(f.text() for f in findings))
    else:
        print("OK: no weakened tests")
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
