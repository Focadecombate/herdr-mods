#!/usr/bin/env -S python3 -I
"""Plain-file orchestrate bookkeeping: a Python port of pstack's orch store CLI.

Same command line, store files, output and exit codes as pstack's orch.ts for: init, unit
(add, set, get, list, counts), ledger (record, check, summary), inbox (push, drain, count),
gate (park, list, resolve), standing (add, show) and status. "frontier" is not ported.

Exit codes: 0 ok, 1 user error, 2 not found (and the frontier stub).
"""

import argparse
import errno
import json
import os
import re
import shutil
import sys
import time
import uuid
from collections.abc import Callable, Sequence
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime
from typing import NoReturn, TextIO, TypeVar

T = TypeVar("T")

UNIT_HEADER = "id\ttrack\tstate\tbranch\tpr\tsha\tbrief"
LEDGER_HEADER = "pr\tsha\tverdict\tevidence\tverifier\tts"
LOCK_FILE = ".orch.lock"
TAKEOVER_DIR = ".orch.lock.takeover"
DISPLAY_LIMIT = 4
MAX_SAFE_INTEGER = 2**53 - 1
VERDICTS = (
    "live-ui-verified",
    "unit-test-verified",
    "type-check-only",
    "verifier-blocked",
    "verifier-failed",
)
VERDICT_MESSAGE = "verdict must be " + ", ".join(VERDICTS[:-1]) + ", or " + VERDICTS[-1]
FRONTIER_STATES = ("OPEN", "MERGED", "CLOSED")
NO_STORE_MESSAGE = "set --store <dir> or ORCH_STORE"
VALUE_OPTIONS = [
    "--store",
    "--track",
    "--brief",
    "--state",
    "--branch",
    "--pr",
    "--sha",
    "--evidence",
    "--verifier",
    "--report",
    "--question",
    "--options",
    "--default",
    "--answer",
]
KNOWN_FLAGS = (*VALUE_OPTIONS, "--json", "--force", "--peek", "--help")

# JavaScript trim() strips this set; Python's str.strip() strips a different one.
JS_WHITESPACE = "".join(
    chr(code)
    for code in (
        0x09,
        0x0A,
        0x0B,
        0x0C,
        0x0D,
        0x20,
        0xA0,
        0x1680,
        *range(0x2000, 0x200B),
    )
    + (0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF)
)
# What a JavaScript "." does not match.
NOT_LINE_END = "[^\n\r" + chr(0x2028) + chr(0x2029) + "]"
# ICU root collation order of the printable ASCII characters, as JavaScript localeCompare sorts them.
ICU_ASCII_ORDER = (
    " _-,;:!?.'\"()[]{}@*/\\&#%"
    + chr(0x60)
    + "^+<=>|~$0123456789abcdefghijklmnopqrstuvwxyz"
)

HELP_TEXT = """Usage: orch [--store <dir>] [--json] [--force] <command>

Plain-file orchestrate bookkeeping

Options:
  --store <dir>  store directory (or ORCH_STORE) (env: ORCH_STORE)
  --json         print complete rows as JSON (default: false)
  --force        steal an existing store lock (default: false)
  -h, --help     display help for command

Commands:
  init           initialize the store
  unit           manage work units
  ledger         manage verification records
  inbox          manage agent pointers
  gate           manage decision gates
  frontier       manage the stack frontier (not ported)
  status         render status.md and print a summary
  standing       manage standing orders
"""


class UserError(Exception):
    """A mistake by the caller; exit 1."""


class UsageError(UserError):
    """A user error that also prints the help text."""


@dataclass(frozen=True)
class Rendered:
    """One command result: the text for people and the value for --json."""

    compact: str
    value: object


class NotFoundError(UserError):
    """A missing row; exit 2. output replaces the stderr line when set."""

    def __init__(self, message: str, output: Rendered | None = None) -> None:
        super().__init__(message)
        self.output = output


@dataclass(frozen=True)
class Unit:
    id: str
    track: str
    state: str
    branch: str
    pr: str
    sha: str
    brief: str

    def cells(self) -> list[str]:
        return list(asdict(self).values())


@dataclass(frozen=True)
class LedgerEntry:
    pr: str
    sha: str
    verdict: str
    evidence: str
    verifier: str
    ts: str

    def cells(self) -> list[str]:
        return list(asdict(self).values())


@dataclass(frozen=True)
class InboxPointer:
    ts: str
    agent: str
    unit: str
    status: str
    report: str

    def cells(self) -> list[str]:
        return list(asdict(self).values())


@dataclass(frozen=True)
class Gate:
    id: str
    question: str
    options: str
    default_answer: str
    answer: str | None = None

    @property
    def kind(self) -> str:
        return "open" if self.answer is None else "resolved"

    def to_json(self) -> dict[str, str]:
        value = {
            "kind": self.kind,
            "id": self.id,
            "question": self.question,
            "options": self.options,
            "defaultAnswer": self.default_answer,
        }
        if self.answer is not None:
            value["answer"] = self.answer
        return value


@dataclass(frozen=True)
class FrontierPr:
    pr: int
    branches: str
    sha: str
    state: str


@dataclass(frozen=True)
class Frontier:
    generation: int
    prs: list[FrontierPr]
    lowest_unmerged: int | None

    def to_json(self) -> dict[str, object]:
        return {
            "generation": self.generation,
            "prs": [asdict(row) for row in self.prs],
            "lowestUnmerged": self.lowest_unmerged,
        }


@dataclass(frozen=True)
class Summary:
    unit_states: dict[str, int]
    ledger_verdicts: dict[str, int]
    frontier_generation: int | float
    open_gate_ids: list[str]

    def to_json(self) -> dict[str, object]:
        return {
            "unitStates": self.unit_states,
            "ledgerVerdicts": self.ledger_verdicts,
            "frontierGeneration": self.frontier_generation,
            "openGateIds": self.open_gate_ids,
        }


# Cells and text


def js_trim(value: str) -> str:
    return value.strip(JS_WHITESPACE)


def utf16_key(value: str) -> bytes:
    """Sort key matching JavaScript's default sort, which compares UTF-16 code units."""
    return value.encode("utf-16-be", errors="surrogatepass")


def locale_key(value: str) -> tuple[list[int], list[int]]:
    """Approximate JavaScript localeCompare: case-insensitive first, lowercase first on ties."""
    primary = []
    tertiary = []
    for char in value:
        index = ICU_ASCII_ORDER.find(char.lower())
        primary.append(index if index >= 0 else 1000 + ord(char.lower()))
        tertiary.append(int(char != char.lower()))
    return primary, tertiary


def clean_cell(value: str) -> str:
    """Make a value safe for a TSV cell; a leading formula or quote character gets a quote."""
    cleaned = re.sub(r"[\t\n\r]", " ", value)
    return f"'{cleaned}" if re.match(r"['=+\-@]", cleaned) else cleaned


def unquote_cell(value: str) -> str:
    """Undo clean_cell, leaving a quote that was data in rows written before it existed."""
    return value[1:] if re.match(r"'['=+\-@]", value) else value


def required_cell(value: str, label: str) -> str:
    cleaned = re.sub(r"[\t\n\r]", " ", value)
    if not js_trim(cleaned):
        raise UserError(f"{label} must not be empty")
    return cleaned


def required_line(value: str, label: str) -> str:
    cleaned = js_trim(re.sub(r"[\n\r]", " ", value))
    if not cleaned:
        raise UserError(f"{label} must not be empty")
    return cleaned


def is_safe_integer(value: object) -> bool:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return False
    return float(value).is_integer() and abs(value) <= MAX_SAFE_INTEGER


def number_text(value: float) -> str:
    return str(int(value)) if float(value).is_integer() else str(value)


def is_array_index(name: str) -> bool:
    return re.fullmatch(r"0|[1-9][0-9]*", name) is not None and int(name) < 2**32 - 1


def count_values(values: Sequence[str]) -> dict[str, int]:
    """Count by name, ordered as a JavaScript object built from locale-sorted entries."""
    totals: dict[str, int] = {}
    for value in values:
        totals[value] = totals.get(value, 0) + 1
    names = sorted(totals, key=locale_key)
    indexes = sorted((n for n in names if is_array_index(n)), key=int)
    others = [n for n in names if not is_array_index(n)]
    return {name: totals[name] for name in [*indexes, *others]}


def count_line(counts: dict[str, int]) -> str:
    if not counts:
        return "none"
    return ", ".join(f"{name}={count}" for name, count in counts.items())


# Files


def read_text(path: str) -> str:
    with open(path, "rb") as handle:
        return handle.read().decode("utf-8", errors="replace")


def write_exclusive(path: str, contents: str) -> None:
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o666)
    with os.fdopen(descriptor, "wb") as handle:
        handle.write(contents.encode("utf-8"))


def remove_quietly(path: str) -> None:
    try:
        os.unlink(path)
    except OSError:
        pass


def atomic_write(path: str, contents: str) -> None:
    directory, name = os.path.split(path)
    temporary = os.path.join(directory, f".{name}.{os.getpid()}.{uuid.uuid4()}.tmp")
    try:
        write_exclusive(temporary, contents)
        os.replace(temporary, path)
    finally:
        remove_quietly(temporary)


def write_if_missing(path: str, contents: str) -> None:
    if not os.path.exists(path):
        atomic_write(path, contents)


def required_file(path: str) -> str:
    try:
        return read_text(path)
    except FileNotFoundError:
        raise UserError(
            f"store is not initialized at {os.path.dirname(path)}; run orch init"
        ) from None


def read_tsv(path: str, header: str, width: int) -> list[list[str]]:
    lines = required_file(path).replace("\r", "").split("\n")
    if lines.pop(0) != header:
        raise UserError(f"{os.path.basename(path)} has an invalid header")
    rows = [line.split("\t") for line in lines if line]
    if any(len(cells) != width for cells in rows):
        raise UserError(f"{os.path.basename(path)} has a malformed row")
    return [[unquote_cell(cell) for cell in cells] for cells in rows]


def write_tsv(path: str, header: str, rows: Sequence[Sequence[str]]) -> None:
    body = "\n".join("\t".join(clean_cell(cell) for cell in row) for row in rows)
    atomic_write(path, f"{header}\n{body}{chr(10) if body else ''}")


def now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


# Store lock


def holder_is_dead(holder: str) -> bool:
    if not re.fullmatch(r"[1-9][0-9]*", holder) or int(holder) > MAX_SAFE_INTEGER:
        return False
    try:
        os.kill(int(holder), 0)
    except ProcessLookupError:
        return True
    except (PermissionError, OverflowError):
        return False
    return False


def list_names(directory: str) -> list[str]:
    try:
        return os.listdir(directory)
    except OSError:
        return []


class StoreLock:
    """One writer at a time.

    The pid goes into a private file that is hard-linked into place, so the lock never
    appears empty. Every read-and-unlink of the lock runs behind a claim: a directory holding
    one file named for the claimant's pid. rename cannot replace a directory that holds a
    file, so a claim excludes other writers, and a dead claimant's file is swept by name.
    """

    def __init__(self, store: str) -> None:
        self.path = os.path.join(store, LOCK_FILE)
        self.takeover = os.path.join(store, TAKEOVER_DIR)
        self.pid = str(os.getpid())

    def acquire(
        self,
        force: bool,
        on_stale: Callable[[str], None],
        on_stolen: Callable[[str], None],
    ) -> None:
        holder = self._lock_or_holder()
        if holder is None:
            return
        if holder_is_dead(holder):
            on_stale(holder)
        elif force:
            on_stolen(holder)
        else:
            raise UserError(f"store lock held by pid {holder}")
        self._take_over(holder)

    def release(self) -> None:
        while not self._claimed(self._remove_own):
            time.sleep(0.01)

    def _create(self) -> None:
        pid_file = f"{self.path}.{self.pid}.{uuid.uuid4()}"
        write_exclusive(pid_file, f"{self.pid}\n")
        try:
            os.link(pid_file, self.path)
        except FileExistsError:
            raise
        except OSError:
            write_exclusive(self.path, f"{self.pid}\n")
        finally:
            remove_quietly(pid_file)

    def _holder(self) -> str:
        return js_trim(read_text(self.path)) or "unknown"

    def _lock_or_holder(self) -> str | None:
        """None once this writer holds the lock, else the pid in the lock that stopped it."""
        for retries in (2, 1, 0):
            try:
                self._create()
                return None
            except FileExistsError:
                pass
            try:
                return self._holder()
            except FileNotFoundError:
                if retries == 0:
                    break
            except OSError:
                break
        return "unknown"

    def _stage_claim(self, staged: str) -> None:
        with open(os.path.join(staged, self.pid), "wb"):
            pass
        for claimant in list_names(self.takeover):
            if holder_is_dead(claimant):
                remove_quietly(os.path.join(self.takeover, claimant))
        os.rename(staged, self.takeover)

    def _claimed(self, body: Callable[[], None]) -> bool:
        """Run body behind the claim; False, without running it, when a live writer holds it."""
        staged = f"{self.takeover}.{self.pid}.{uuid.uuid4()}"
        os.mkdir(staged)
        try:
            self._stage_claim(staged)
        except OSError as error:
            shutil.rmtree(staged, ignore_errors=True)
            if error.errno not in (errno.ENOTEMPTY, errno.EEXIST):
                raise
            return False
        try:
            body()
        finally:
            try:
                os.rename(self.takeover, staged)
            except OSError:
                pass
            shutil.rmtree(staged, ignore_errors=True)
        return True

    def _replace(self, holder: str) -> None:
        try:
            current = self._holder()
            if current != holder:
                raise UserError(f"store lock held by pid {current}")
            os.unlink(self.path)
        except FileNotFoundError:
            pass
        blocker = self._lock_or_holder()
        if blocker is not None:
            raise UserError(f"store lock held by pid {blocker}")

    def _take_over(self, holder: str) -> None:
        if not self._claimed(lambda: self._replace(holder)):
            raise UserError(
                f"store lock held by pid {holder} is being replaced by another writer; retry"
            )

    def _remove_own(self) -> None:
        try:
            if self._holder() == self.pid:
                os.unlink(self.path)
        except FileNotFoundError:
            pass


# Parsing the store files


def parse_gate_fields(gate_id: str, lines: list[str]) -> dict[str, str]:
    fields: dict[str, str] = {}
    for line in lines:
        match = re.fullmatch(r"- ([^:]+): (" + NOT_LINE_END + r"*)", line)
        if match is None:
            raise UserError(f"gates.md has a malformed gate {gate_id}")
        fields[match[1]] = match[2]
    return fields


def parse_gate_block(block: str) -> Gate:
    lines = [line for line in block.split("\n") if line]
    gate_id = lines.pop(0) if lines else ""
    fields = parse_gate_fields(gate_id, lines)
    question, options, default = (
        fields.get(n) for n in ("Question", "Options", "Default")
    )
    if not gate_id or None in (question, options, default):
        raise UserError(f"gates.md has a malformed gate {gate_id}")
    return gate_with_status(gate_id, fields, (question, options, default))


def gate_with_status(
    gate_id: str, fields: dict[str, str], values: tuple[str | None, ...]
) -> Gate:
    question, options, default = values
    status = fields.get("Status")
    if status == "open":
        return Gate(gate_id, question, options, default)
    if status == "resolved" and "Answer" in fields:
        return Gate(gate_id, question, options, default, fields["Answer"])
    raise UserError(
        f"gates.md has invalid status {status if status is not None else ''}"
    )


def parse_gates(raw: str) -> list[Gate]:
    raw = js_trim(raw.replace("\r", ""))
    if not raw:
        return []
    prefix = "# Gates\n\n## "
    if not raw.startswith(prefix):
        raise UserError("gates.md has an invalid heading")
    gates = [parse_gate_block(block) for block in raw[len(prefix) :].split("\n\n## ")]
    if len({gate.id for gate in gates}) != len(gates):
        raise UserError("gates.md has duplicate gate ids")
    return gates


def render_gates(gates: Sequence[Gate]) -> str:
    if not gates:
        return ""
    blocks = []
    for gate in gates:
        answer = "" if gate.answer is None else f"\n- Answer: {gate.answer}"
        blocks.append(
            f"## {gate.id}\n\n- Status: {gate.kind}\n- Question: {gate.question}\n"
            f"- Options: {gate.options}\n- Default: {gate.default_answer}{answer}"
        )
    return "# Gates\n\n" + "\n\n".join(blocks) + "\n"


def parse_json_strictly(raw: str) -> object:
    def reject(constant: str) -> NoReturn:
        raise ValueError(constant)

    return json.loads(raw, parse_constant=reject)


def parse_frontier_row(row: object) -> FrontierPr:
    if not isinstance(row, dict):
        raise UserError("frontier.json has an invalid PR row")
    pr, branches, sha = row.get("pr"), row.get("branches"), row.get("sha")
    valid = (
        is_safe_integer(pr)
        and pr >= 1
        and isinstance(branches, str)
        and branches
        and isinstance(sha, str)
        and row.get("state") in FRONTIER_STATES
    )
    if not valid:
        raise UserError("frontier.json has an invalid PR row")
    return FrontierPr(int(pr), branches, sha, row["state"])


def parse_frontier(raw: str) -> Frontier:
    try:
        value = parse_json_strictly(raw)
    except ValueError:
        raise UserError("frontier.json is not valid JSON") from None
    if not isinstance(value, dict):
        raise UserError("frontier.json must contain an object")
    if not value:
        return Frontier(0, [], None)
    generation, prs, lowest = (
        value.get("generation"),
        value.get("prs"),
        value.get("lowestUnmerged"),
    )
    if not (
        is_safe_integer(generation)
        and generation >= 0
        and isinstance(prs, list)
        and (lowest is None or is_safe_integer(lowest))
    ):
        raise UserError("frontier.json has an invalid shape")
    rows = [parse_frontier_row(row) for row in prs]
    return Frontier(int(generation), rows, None if lowest is None else int(lowest))


def parse_standing(raw: str) -> list[tuple[int, str]]:
    raw = raw.replace("\r", "")
    if not js_trim(raw):
        return []
    result: list[tuple[int, str]] = []
    for line in (item for item in raw.split("\n") if item):
        match = re.fullmatch(r"([1-9][0-9]*)\. (" + NOT_LINE_END + r"+)", line)
        if match is None or int(match[1]) != len(result) + 1:
            raise UserError("preferences.md has malformed numbering")
        result.append((int(match[1]), match[2]))
    return result


def summarize(
    units: Sequence[Unit],
    ledger: Sequence[LedgerEntry],
    frontier: Frontier,
    gates: Sequence[Gate],
) -> Summary:
    open_ids = sorted((gate.id for gate in gates if gate.answer is None), key=utf16_key)
    return Summary(
        count_values([unit.state for unit in units]),
        count_values([row.verdict for row in ledger]),
        frontier.generation,
        open_ids,
    )


def count_record(value: object) -> dict[str, int] | None:
    if not isinstance(value, dict):
        return None
    if not all(is_safe_integer(count) and count >= 0 for count in value.values()):
        return None
    return {name: int(count) for name, count in value.items()}


def previous_summary(raw: str) -> Summary | None:
    match = re.search(r"<!-- orch-summary (" + NOT_LINE_END + r"+) -->", raw)
    if match is None:
        return None
    try:
        value = parse_json_strictly(match[1])
    except ValueError:
        return None
    if not isinstance(value, dict):
        return None
    generation, gate_ids = value.get("frontierGeneration"), value.get("openGateIds")
    units, verdicts = (
        count_record(value.get("unitStates")),
        count_record(value.get("ledgerVerdicts")),
    )
    if isinstance(generation, bool) or not isinstance(generation, int | float):
        return None
    if not isinstance(gate_ids, list) or not all(isinstance(g, str) for g in gate_ids):
        return None
    if units is None or verdicts is None:
        return None
    return Summary(units, verdicts, generation, gate_ids)


def count_changes(label: str, old: dict[str, int], new: dict[str, int]) -> list[str]:
    names = sorted({*old, *new}, key=utf16_key)
    return [
        f"{label} {name} {old.get(name, 0)}->{new.get(name, 0)}"
        for name in names
        if old.get(name, 0) != new.get(name, 0)
    ]


def changed(before: Summary | None, after: Summary) -> str:
    if before is None:
        return "first render"
    result = count_changes("units", before.unit_states, after.unit_states)
    result += count_changes("ledger", before.ledger_verdicts, after.ledger_verdicts)
    if before.frontier_generation != after.frontier_generation:
        old, new = before.frontier_generation, after.frontier_generation
        result.append(f"frontier generation {number_text(old)}->{number_text(new)}")
    if before.open_gate_ids != after.open_gate_ids:
        result.append(
            f"open gates {len(before.open_gate_ids)}->{len(after.open_gate_ids)}"
        )
    return "; ".join(result) if result else "no derived changes"


def markdown_cell(value: str) -> str:
    return re.sub(r"[\t\n\r]", " ", value).replace("\\", "\\\\").replace("|", "\\|")


def table(headers: Sequence[str], rows: Sequence[Sequence[str]]) -> str:
    if not rows:
        return "(none)"
    lines = [f"| {' | '.join(headers)} |", f"| {' | '.join('---' for _ in headers)} |"]
    lines += [f"| {' | '.join(markdown_cell(cell) for cell in row)} |" for row in rows]
    return "\n".join(lines)


def status_markdown(
    units: Sequence[Unit],
    ledger: Sequence[LedgerEntry],
    frontier: Frontier,
    gates: Sequence[Gate],
    summary: Summary,
) -> str:
    unit_table = table(
        ["ID", "Track", "State", "Branch", "PR", "SHA", "Brief"],
        [u.cells() for u in units],
    )
    ledger_table = table(
        ["PR", "SHA", "Verdict", "Evidence", "Verifier", "Timestamp"],
        [r.cells() for r in ledger],
    )
    frontier_table = table(
        ["Branch", "PR", "SHA", "State"],
        [[row.branches, str(row.pr), row.sha, row.state] for row in frontier.prs],
    )
    gate_table = table(
        ["ID", "Status", "Question", "Options", "Default", "Answer"],
        [
            [g.id, g.kind, g.question, g.options, g.default_answer, g.answer or ""]
            for g in gates
        ],
    )
    lowest = "none" if frontier.lowest_unmerged is None else frontier.lowest_unmerged
    summary_json = json.dumps(
        summary.to_json(), separators=(",", ":"), ensure_ascii=False
    )
    return (
        f"# Orchestrate status\n\nGenerated: {now_iso()}\n\n"
        f"## Units\n\nStates: {count_line(summary.unit_states)}\n\n{unit_table}\n\n"
        f"## Verification ledger\n\nVerdicts: {count_line(summary.ledger_verdicts)}\n\n"
        f"{ledger_table}\n\n"
        f"## Frontier\n\nGeneration: {frontier.generation}\nLowest unmerged: {lowest}\n\n"
        f"{frontier_table}\n\n"
        f"## Gates\n\n{gate_table}\n\n"
        f"<!-- orch-summary {summary_json} -->\n"
    )


# Output


def set_extras(branch: str | None, pr: int | None, sha: str | None) -> dict[str, str]:
    extras: dict[str, str] = {}
    if branch is not None:
        extras["branch"] = required_cell(branch, "branch")
    if pr is not None:
        extras["pr"] = str(pr)
    if sha is not None:
        extras["sha"] = required_cell(sha, "SHA")
    return extras


def unit_line(unit: Unit) -> str:
    return "\t".join(unit.cells())


def pointer_line(pointer: InboxPointer) -> str:
    return "\t".join(pointer.cells())


def gate_line(gate: Gate) -> str:
    return f"{gate.id}\t{gate.question}\t{gate.options}\t{gate.default_answer}"


def standing_line(item: tuple[int, str]) -> str:
    return f"{item[0]}. {item[1]}"


def unit_result(unit: Unit) -> Rendered:
    return Rendered(unit_line(unit), asdict(unit))


def counts_result(counts: dict[str, int]) -> Rendered:
    return Rendered(count_line(counts), counts)


def compact_rows(
    rows: Sequence[T],
    fmt: Callable[[T], str],
    empty: str,
    limit: int | None = DISPLAY_LIMIT,
) -> str:
    if not rows:
        return empty
    visible = rows if limit is None else rows[:limit]
    lines = [fmt(row) for row in visible]
    if limit is not None and len(rows) > limit:
        lines.append(f"... {len(rows) - limit} more; use --json")
    return "\n".join(lines)


def status_lines(summary: Summary, unit_total: int, change: str) -> str:
    ids = summary.open_gate_ids
    more = f",+{len(ids) - DISPLAY_LIMIT} more" if len(ids) > DISPLAY_LIMIT else ""
    listed = f"; ids={','.join(ids[:DISPLAY_LIMIT])}{more}" if ids else ""
    return "\n".join(
        [
            (
                f"counts: units={unit_total}; states={count_line(summary.unit_states)}; "
                f"ledger={count_line(summary.ledger_verdicts)}"
            ),
            f"changed: {change}",
            f"gates open: {len(ids)}{listed}",
        ]
    )


def write_out(stream: TextIO, text: str) -> None:
    stream.flush()
    stream.buffer.write(text.encode("utf-8", errors="replace"))
    stream.buffer.flush()


def emit(result: Rendered, as_json: bool) -> None:
    text = (
        json.dumps(result.value, indent=2, ensure_ascii=False)
        if as_json
        else result.compact
    )
    write_out(sys.stdout, text if text.endswith("\n") else f"{text}\n")


# The store


class Store:
    def __init__(
        self, directory: str, force: bool, warn: Callable[[str], None]
    ) -> None:
        self.path = os.path.abspath(directory)
        self.force = force
        self.warn = warn
        self._lock: StoreLock | None = None

    def _file(self, name: str) -> str:
        return os.path.join(self.path, name)

    def close(self) -> None:
        lock, self._lock = self._lock, None
        if lock is not None:
            lock.release()

    def _ensure_lock(self) -> None:
        if self._lock is not None:
            return
        lock = StoreLock(self.path)
        lock.acquire(
            self.force,
            lambda holder: self.warn(
                f"replacing stale store lock (pid {holder} is dead)\n"
            ),
            lambda holder: self.warn(f"stealing store lock held by pid {holder}\n"),
        )
        self._lock = lock

    def _begin_write(self) -> None:
        if not os.path.exists(self.path):
            raise UserError(f"store is not initialized at {self.path}; run orch init")
        self._ensure_lock()

    def _read_units(self) -> list[Unit]:
        return [Unit(*row) for row in read_tsv(self._file("units.tsv"), UNIT_HEADER, 7)]

    def _save_units(self, rows: Sequence[Unit]) -> None:
        write_tsv(self._file("units.tsv"), UNIT_HEADER, [row.cells() for row in rows])

    def _read_ledger(self) -> list[LedgerEntry]:
        rows = read_tsv(self._file("ledger.tsv"), LEDGER_HEADER, 6)
        for row in rows:
            if row[2] not in VERDICTS:
                raise UserError(f"ledger.tsv has invalid verdict {row[2]}")
        return [LedgerEntry(*row) for row in rows]

    def _save_ledger(self, rows: Sequence[LedgerEntry]) -> None:
        write_tsv(
            self._file("ledger.tsv"), LEDGER_HEADER, [row.cells() for row in rows]
        )

    def _read_pointers(self) -> list[InboxPointer]:
        try:
            entries = list(os.scandir(self._file("inbox")))
        except FileNotFoundError:
            raise UserError(
                f"store is not initialized at {self.path}; run orch init"
            ) from None
        files = [
            e
            for e in entries
            if e.name.endswith(".tsv") and e.is_file(follow_symlinks=False)
        ]
        return [
            self._read_pointer(e.name)
            for e in sorted(files, key=lambda e: locale_key(e.name))
        ]

    def _read_pointer(self, name: str) -> InboxPointer:
        raw = re.sub(r"\r?\n\Z", "", read_text(os.path.join(self._file("inbox"), name)))
        row = [unquote_cell(cell) for cell in raw.split("\t")]
        if re.search(r"[\r\n]", raw) or len(row) != 5:
            raise UserError(f"inbox pointer {name} is malformed")
        return InboxPointer(*row)

    def _read_gates(self) -> list[Gate]:
        return parse_gates(required_file(self._file("gates.md")))

    def _read_frontier(self) -> Frontier:
        return parse_frontier(required_file(self._file("frontier.json")))

    def _read_standing(self) -> list[tuple[int, str]]:
        return parse_standing(required_file(self._file("preferences.md")))

    def init(self) -> Rendered:
        os.makedirs(self.path, exist_ok=True)
        self._ensure_lock()
        write_if_missing(self._file("units.tsv"), f"{UNIT_HEADER}\n")
        write_if_missing(self._file("ledger.tsv"), f"{LEDGER_HEADER}\n")
        os.makedirs(self._file("inbox"), exist_ok=True)
        write_if_missing(self._file("gates.md"), "")
        write_if_missing(self._file("preferences.md"), "")
        write_if_missing(self._file("frontier.json"), "{}\n")
        return Rendered(f"initialized {self.path}", {"store": self.path})

    def unit_add(self, unit_id: str, track: str, brief: str | None) -> Rendered:
        self._begin_write()
        row = Unit(
            required_cell(unit_id, "unit id"),
            required_cell(track, "track"),
            "pending",
            "",
            "",
            "",
            "" if brief is None else required_cell(brief, "brief"),
        )
        rows = self._read_units()
        if any(unit.id == row.id for unit in rows):
            raise UserError(f"unit {row.id} already exists")
        self._save_units([*rows, row])
        return unit_result(row)

    def unit_set(
        self,
        unit_id: str,
        state: str,
        branch: str | None,
        pr: int | None,
        sha: str | None,
    ) -> Rendered:
        self._begin_write()
        unit_id = required_cell(unit_id, "unit id")
        state = required_cell(state, "state")
        rows = self._read_units()
        index = next((i for i, unit in enumerate(rows) if unit.id == unit_id), -1)
        if index < 0:
            raise NotFoundError(f"unit {unit_id} not found")
        row = replace(rows[index], state=state, **set_extras(branch, pr, sha))
        rows[index] = row
        self._save_units(rows)
        return unit_result(row)

    def unit_get(self, unit_id: str) -> Rendered:
        clean_id = required_cell(unit_id, "unit id")
        row = next((unit for unit in self._read_units() if unit.id == clean_id), None)
        if row is None:
            raise NotFoundError(f"unit {clean_id} not found")
        return unit_result(row)

    def unit_list(self, state: str | None, track: str | None) -> Rendered:
        state = None if state is None else required_cell(state, "state")
        track = None if track is None else required_cell(track, "track")
        rows = [
            unit
            for unit in self._read_units()
            if state in (None, unit.state) and track in (None, unit.track)
        ]
        return Rendered(
            compact_rows(rows, unit_line, "(no units)"), [asdict(r) for r in rows]
        )

    def unit_counts(self) -> Rendered:
        return counts_result(count_values([unit.state for unit in self._read_units()]))

    def ledger_record(
        self, pr: str, sha: str, verdict: str, evidence: str, verifier: str | None
    ) -> Rendered:
        self._begin_write()
        row = LedgerEntry(
            pr,
            required_cell(sha, "SHA"),
            verdict,
            required_cell(evidence, "evidence"),
            "" if verifier is None else required_cell(verifier, "verifier"),
            now_iso(),
        )
        rows = self._read_ledger()
        same = [
            i for i, old in enumerate(rows) if (old.pr, old.sha) == (row.pr, row.sha)
        ]
        if same:
            rows[same[0]] = row
        else:
            rows.append(row)
        self._save_ledger(rows)
        return Rendered(f"{row.pr}\t{row.sha}\t{row.verdict}", asdict(row))

    def ledger_check(self, pr: str, sha: str) -> Rendered:
        clean_sha = required_cell(sha, "SHA")
        row = next(
            (r for r in self._read_ledger() if (r.pr, r.sha) == (pr, clean_sha)), None
        )
        if row is None:
            missing = {"pr": pr, "sha": clean_sha, "verdict": "NOT-VERIFIED"}
            raise NotFoundError("NOT-VERIFIED", Rendered("NOT-VERIFIED", missing))
        return Rendered(row.verdict, asdict(row))

    def ledger_summary(self) -> Rendered:
        return counts_result(count_values([row.verdict for row in self._read_ledger()]))

    def inbox_push(
        self, agent: str, unit: str, status: str, report: str | None
    ) -> Rendered:
        self._begin_write()
        pointer = InboxPointer(
            now_iso(),
            required_cell(agent, "agent"),
            required_cell(unit, "unit"),
            required_cell(status, "status"),
            "" if report is None else required_cell(report, "report"),
        )
        if not os.path.exists(self._file("inbox")):
            raise UserError(f"store is not initialized at {self.path}; run orch init")
        filename = (
            f"{re.sub(r'[:.]', '-', pointer.ts)}-{os.getpid()}-{uuid.uuid4()}.tsv"
        )
        contents = "\t".join(clean_cell(cell) for cell in pointer.cells()) + "\n"
        atomic_write(os.path.join(self._file("inbox"), filename), contents)
        return Rendered(
            f"{pointer.unit}\t{pointer.status}\t{filename}", asdict(pointer)
        )

    def inbox_drain(self, peek: bool) -> Rendered:
        if peek:
            rows = self._read_pointers()
        else:
            self._begin_write()
            rows = self._read_pointers()
            self._empty_inbox()
        compact = compact_rows(rows, pointer_line, "(empty)", None)
        return Rendered(compact, [asdict(row) for row in rows])

    def _empty_inbox(self) -> None:
        inbox = self._file("inbox")
        drained = self._file(f".inbox-drain-{os.getpid()}-{uuid.uuid4()}")
        os.rename(inbox, drained)
        try:
            os.mkdir(inbox)
        except OSError:
            os.rename(drained, inbox)
            raise
        shutil.rmtree(drained, ignore_errors=True)

    def inbox_count(self) -> Rendered:
        count = len(self._read_pointers())
        return Rendered(str(count), {"count": count})

    def gate_park(
        self, gate_id: str, question: str, options: str, default: str
    ) -> Rendered:
        self._begin_write()
        gate = Gate(
            required_line(gate_id, "gate id"),
            required_line(question, "question"),
            required_line(options, "options"),
            required_line(default, "default"),
        )
        rows = self._read_gates()
        same = [i for i, old in enumerate(rows) if old.id == gate.id]
        if same:
            rows[same[0]] = gate
        else:
            rows.append(gate)
        atomic_write(self._file("gates.md"), render_gates(rows))
        return Rendered(f"{gate.id}\topen", gate.to_json())

    def gate_list(self) -> Rendered:
        rows = [gate for gate in self._read_gates() if gate.answer is None]
        compact = compact_rows(rows, gate_line, "(no open gates)")
        return Rendered(compact, [gate.to_json() for gate in rows])

    def gate_resolve(self, gate_id: str, answer: str) -> Rendered:
        self._begin_write()
        gate_id = required_line(gate_id, "gate id")
        rows = self._read_gates()
        index = next((i for i, gate in enumerate(rows) if gate.id == gate_id), -1)
        if index < 0:
            raise NotFoundError(f"gate {gate_id} not found")
        gate = replace(rows[index], answer=required_line(answer, "answer"))
        rows[index] = gate
        atomic_write(self._file("gates.md"), render_gates(rows))
        return Rendered(f"{gate.id}\tresolved\t{gate.answer}", gate.to_json())

    def standing_show(self) -> Rendered:
        rows = self._read_standing()
        compact = compact_rows(rows, standing_line, "(no standing orders)")
        return Rendered(
            compact, [{"number": number, "line": line} for number, line in rows]
        )

    def standing_add(self, line: str) -> Rendered:
        self._begin_write()
        rows = self._read_standing()
        item = (len(rows) + 1, required_line(line, "standing order"))
        rows.append(item)
        contents = "".join(standing_line(row) + "\n" for row in rows)
        atomic_write(self._file("preferences.md"), contents)
        return Rendered(standing_line(item), {"number": item[0], "line": item[1]})

    def status(self) -> Rendered:
        self._begin_write()
        units = self._read_units()
        ledger = self._read_ledger()
        frontier = self._read_frontier()
        gates = self._read_gates()
        summary = summarize(units, ledger, frontier, gates)
        path = self._file("status.md")
        before = previous_summary(read_text(path)) if os.path.exists(path) else None
        change = changed(before, summary)
        atomic_write(path, status_markdown(units, ledger, frontier, gates, summary))
        report = {
            "units": [asdict(unit) for unit in units],
            "ledger": [asdict(row) for row in ledger],
            "frontier": frontier.to_json(),
            "gates": [gate.to_json() for gate in gates],
            "summary": summary.to_json(),
            "changed": change,
        }
        return Rendered(status_lines(summary, len(units), change), report)


# Command line


def positive_integer(value: str) -> int:
    if not re.fullmatch(r"[1-9][0-9]*", value) or int(value) > MAX_SAFE_INTEGER:
        raise ValueError(value)
    return int(value)


class OrchParser(argparse.ArgumentParser):
    """argparse with commander-style errors: exit 1, an "error:" line, then the help."""

    def error(self, message: str) -> NoReturn:
        write_out(
            sys.stderr,
            f"error: {self._commander_message(message)}\n\n{self.format_help()}",
        )
        raise SystemExit(1)

    def _commander_message(self, message: str) -> str:
        required = re.fullmatch(
            r"the following arguments are required: ([^,]+).*", message
        )
        if required:
            return self._missing(required[1])
        invalid = re.fullmatch(
            r"argument (--[\w-]+): invalid positive_integer value: '(.*)'", message
        )
        if invalid:
            option = self._option_text(invalid[1])
            return f"option '{option}' argument '{invalid[2]}' is invalid. must be a positive integer"
        unknown = re.fullmatch(r"unrecognized arguments: (-\S+).*", message)
        return f"unknown option '{unknown[1]}'" if unknown else message

    def _option_text(self, flag: str) -> str:
        for action in self._actions:
            if flag in action.option_strings:
                return f"{flag} <{action.metavar}>"
        return flag

    def _missing(self, name: str) -> str:
        if name.startswith("--"):
            return f"required option '{self._option_text(name)}' not specified"
        return f"missing required argument '{name}'"


def add_global_options(parser: argparse.ArgumentParser, root: bool) -> None:
    keep = {} if root else {"default": argparse.SUPPRESS}
    store_default = {"default": os.environ.get("ORCH_STORE")} if root else keep
    store_help = "store directory (or ORCH_STORE)"
    parser.add_argument("--help", action="help", help="display help for command")
    parser.add_argument("--store", metavar="dir", help=store_help, **store_default)
    parser.add_argument(
        "--json", action="store_true", help="print complete rows as JSON", **keep
    )
    parser.add_argument(
        "--force", action="store_true", help="steal an existing store lock", **keep
    )


def leaf(
    sub: argparse._SubParsersAction, name: str, help_text: str
) -> argparse.ArgumentParser:
    parser = sub.add_parser(name, help=help_text, allow_abbrev=False, add_help=False)
    add_global_options(parser, root=False)
    parser.set_defaults(leaf=parser)
    return parser


def group(
    sub: argparse._SubParsersAction, name: str, help_text: str
) -> argparse._SubParsersAction:
    parser = sub.add_parser(name, help=help_text, allow_abbrev=False, add_help=False)
    add_global_options(parser, root=False)
    return parser.add_subparsers(dest="sub", metavar="<command>")


def option(
    parser: argparse.ArgumentParser, flag: str, meta: str, **kwargs: object
) -> None:
    parser.add_argument(flag, metavar=meta, **kwargs)


def build_parser() -> OrchParser:
    root = OrchParser(
        prog="orch",
        description="Plain-file orchestrate bookkeeping",
        allow_abbrev=False,
        add_help=False,
    )
    add_global_options(root, root=True)
    sub = root.add_subparsers(dest="command", metavar="<command>")
    leaf(sub, "init", "initialize the store")
    add_unit_commands(group(sub, "unit", "manage work units"))
    add_ledger_commands(group(sub, "ledger", "manage verification records"))
    add_inbox_commands(group(sub, "inbox", "manage agent pointers"))
    add_gate_commands(group(sub, "gate", "manage decision gates"))
    leaf(sub, "frontier", "manage the stack frontier (not ported)")
    leaf(sub, "status", "render status.md and print a summary")
    add_standing_commands(group(sub, "standing", "manage standing orders"))
    return root


def add_unit_commands(sub: argparse._SubParsersAction) -> None:
    add = leaf(sub, "add", "add a unit")
    add.add_argument("id")
    option(add, "--track", "track", required=True, help="unit track")
    option(add, "--brief", "path", help="brief path")
    update = leaf(sub, "set", "update a unit")
    update.add_argument("id")
    option(update, "--state", "state", required=True, help="unit state")
    option(update, "--branch", "branch", help="branch name")
    option(update, "--pr", "number", type=positive_integer, help="pull request number")
    option(update, "--sha", "sha", help="commit SHA")
    leaf(sub, "get", "get a unit").add_argument("id")
    listing = leaf(sub, "list", "list units")
    option(listing, "--state", "state", help="filter by state")
    option(listing, "--track", "track", help="filter by track")
    leaf(sub, "counts", "count units by state")


def add_ledger_commands(sub: argparse._SubParsersAction) -> None:
    record = leaf(sub, "record", "record a verification verdict")
    for name in ("pr", "sha", "verdict"):
        record.add_argument(name)
    option(record, "--evidence", "path", required=True, help="evidence path")
    option(record, "--verifier", "name", help="verifier name")
    check = leaf(sub, "check", "check a verification verdict")
    check.add_argument("pr")
    check.add_argument("sha")
    leaf(sub, "summary", "count verification verdicts")


def add_inbox_commands(sub: argparse._SubParsersAction) -> None:
    push = leaf(sub, "push", "push an inbox pointer")
    for name in ("agent", "unit", "status"):
        push.add_argument(name)
    option(push, "--report", "path", help="report path")
    drain = leaf(sub, "drain", "drain inbox pointers")
    drain.add_argument("--peek", action="store_true", help="read without draining")
    leaf(sub, "count", "count inbox pointers")


def add_gate_commands(sub: argparse._SubParsersAction) -> None:
    park = leaf(sub, "park", "park a decision gate")
    park.add_argument("id")
    option(park, "--question", "question", required=True, help="gate question")
    option(park, "--options", "options", required=True, help="gate options")
    option(park, "--default", "answer", required=True, help="default answer")
    leaf(sub, "list", "list open decision gates")
    resolve = leaf(sub, "resolve", "resolve a decision gate")
    resolve.add_argument("id")
    option(resolve, "--answer", "answer", required=True, help="chosen answer")


def add_standing_commands(sub: argparse._SubParsersAction) -> None:
    leaf(sub, "show", "show standing orders")
    leaf(sub, "add", "add a standing order").add_argument("line")


def check_positive(args: argparse.Namespace, name: str) -> int:
    try:
        return positive_integer(getattr(args, name))
    except ValueError:
        message = f"command-argument value '{getattr(args, name)}' is invalid for argument '{name}'"
        args.leaf.error(f"{message}. must be a positive integer")


def ledger_record(store: Store, args: argparse.Namespace) -> Rendered:
    pr = str(check_positive(args, "pr"))
    if args.verdict not in VERDICTS:
        raise UserError(VERDICT_MESSAGE)
    return store.ledger_record(pr, args.sha, args.verdict, args.evidence, args.verifier)


def ledger_check(store: Store, args: argparse.Namespace) -> Rendered:
    return store.ledger_check(str(check_positive(args, "pr")), args.sha)


HANDLERS: dict[str, Callable[[Store, argparse.Namespace], Rendered]] = {
    "init": lambda s, a: s.init(),
    "unit add": lambda s, a: s.unit_add(a.id, a.track, a.brief),
    "unit set": lambda s, a: s.unit_set(a.id, a.state, a.branch, a.pr, a.sha),
    "unit get": lambda s, a: s.unit_get(a.id),
    "unit list": lambda s, a: s.unit_list(a.state, a.track),
    "unit counts": lambda s, a: s.unit_counts(),
    "ledger record": ledger_record,
    "ledger check": ledger_check,
    "ledger summary": lambda s, a: s.ledger_summary(),
    "inbox push": lambda s, a: s.inbox_push(a.agent, a.unit, a.status, a.report),
    "inbox drain": lambda s, a: s.inbox_drain(a.peek),
    "inbox count": lambda s, a: s.inbox_count(),
    "gate park": lambda s, a: s.gate_park(a.id, a.question, a.options, a.default),
    "gate list": lambda s, a: s.gate_list(),
    "gate resolve": lambda s, a: s.gate_resolve(a.id, a.answer),
    "standing show": lambda s, a: s.standing_show(),
    "standing add": lambda s, a: s.standing_add(a.line),
    "status": lambda s, a: s.status(),
}


def command_name(args: argparse.Namespace) -> str:
    return " ".join(part for part in (args.command, getattr(args, "sub", None)) if part)


def store_directory(args: argparse.Namespace) -> str:
    if args.store is None or not js_trim(args.store):
        raise UsageError(NO_STORE_MESSAGE)
    return args.store


def run_command(args: argparse.Namespace) -> int:
    directory = store_directory(args)
    handler = HANDLERS.get(command_name(args))
    if handler is None:
        raise UsageError("a valid command is required")
    store = Store(directory, args.force, lambda text: write_out(sys.stderr, text))
    try:
        emit(handler(store, args), args.json)
    finally:
        store.close()
    return 0


def report_error(error: Exception, as_json: bool) -> int:
    if isinstance(error, NotFoundError):
        if error.output is None:
            write_out(sys.stderr, f"error: {error}\n")
        else:
            emit(error.output, as_json)
        return 2
    write_out(sys.stderr, f"error: {error}\n")
    if isinstance(error, UsageError):
        write_out(sys.stderr, HELP_TEXT)
    return 1


def invokes_frontier(argv: Sequence[str]) -> bool:
    """True when the first word that is not a global option is "frontier"."""
    skip_value = False
    for item in argv:
        if skip_value:
            skip_value = False
        elif item == "--store":
            skip_value = True
        elif not item.startswith("-"):
            return item == "frontier"
    return False


def clean_argument(value: str) -> str:
    return value.encode("utf-8", "surrogateescape").decode("utf-8", "replace")


def commander_style(argv: Sequence[str]) -> list[str]:
    """Take a dashed value after a value option unless it names an option, as commander does.

    Also turns a bare -h into --help; argparse would read -hotfix as -h plus letters.
    """
    result: list[str] = []
    for item in argv:
        previous = result[-1] if result else ""
        glued = (
            previous in VALUE_OPTIONS
            and item.startswith("-")
            and item not in KNOWN_FLAGS
        )
        if glued:
            result[-1] = f"{previous}={item}"
        else:
            result.append("--help" if item == "-h" else item)
    return result


def main(argv: Sequence[str]) -> int:
    cleaned = commander_style([clean_argument(item) for item in argv])
    if invokes_frontier(cleaned):
        message = (
            "error: frontier is not ported to orch_store.py; use the TypeScript orch\n"
        )
        write_out(sys.stderr, message)
        return 2
    args = build_parser().parse_args(cleaned)
    try:
        return run_command(args)
    except (UserError, OSError) as error:
        return report_error(error, args.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
