# Target: herdr-orchestrate/scripts/test_needs.py
# Run: uv run --no-project --with pytest pytest herdr-orchestrate/scripts/test_needs.py -q
import json
import subprocess
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import needs
from needs import PullRequest, Review

NOW = datetime(2026, 12, 1, 12, tzinfo=UTC)


def pr(**kw) -> PullRequest:
    base = {
        "repo": "Acme/backend",
        "number": 6443,
        "title": "t",
        "state": "OPEN",
        "draft": False,
        "head_sha": "a" * 40,
        "ci": "SUCCESS",
        "unresolved_threads": 0,
        "reviews": (),
        "requested": ("kirill",),
        "ticket": "ACME-1442",
    }
    return PullRequest(**{**base, **kw})


def kinds(found) -> set[str]:
    return {n.kind for n in found}


@pytest.fixture
def store(tmp_path: Path) -> Path:
    s = tmp_path / "prog"
    s.mkdir()
    (s / "repos").write_text("Acme/backend\n")
    return s


def test_comment_without_approval_names_the_reviewer():
    found = needs.pr_needs(
        pr(reviews=(Review("kirill", "COMMENTED"),), requested=()), lambda sha: True
    )
    hit = [n for n in found if n.kind == "commented-no-approval"]
    assert hit and "kirill" in hit[0].text
    approved = needs.pr_needs(
        pr(reviews=(Review("kirill", "APPROVED"),), requested=()), lambda sha: True
    )
    assert "commented-no-approval" not in kinds(approved)


def test_ready_pr_with_nobody_asked_is_a_need_but_a_draft_is_not():
    assert "nobody-asked" in kinds(needs.pr_needs(pr(requested=()), lambda sha: True))
    assert "nobody-asked" not in kinds(
        needs.pr_needs(pr(requested=(), draft=True), lambda sha: True)
    )


def test_ready_unpolished_pr_is_a_need_and_approved_green_pr_waits_for_merge():
    assert "not-polished" in kinds(needs.pr_needs(pr(), lambda sha: False))
    assert "not-polished" not in kinds(
        needs.pr_needs(pr(draft=True), lambda sha: False)
    )
    done = needs.pr_needs(
        pr(reviews=(Review("kirill", "APPROVED"),), requested=()), lambda sha: True
    )
    assert "ready-to-merge" in kinds(done)
    red = needs.pr_needs(
        pr(reviews=(Review("kirill", "APPROVED"),), requested=(), ci="FAILURE"),
        lambda sha: True,
    )
    assert {"ci-red"} <= kinds(red) and "ready-to-merge" not in kinds(red)


def test_card_behind_the_pr_is_drift_and_ahead_is_not():
    merged = pr(state="MERGED")
    drift = needs.card_drift(merged, "In review")
    assert drift and "ACME-1442" in drift.text and "QA" in drift.text
    assert needs.card_drift(merged, "Done") is None
    assert needs.card_drift(pr(draft=True), "In Progress") is None
    assert needs.card_drift(pr(ticket=None), None) is None


def test_a_card_someone_else_owns_has_no_status_so_no_drift():
    mine = {"status": {"name": "In review"}, "assignee": {"emailAddress": "Me@x.com"}}
    theirs = {
        "status": {"name": "In review"},
        "assignee": {"emailAddress": "vlad@x.com"},
    }
    unassigned = {"status": {"name": "In review"}, "assignee": None}
    assert needs.own_card_status(mine, "me@x.com") == "In review"
    assert needs.own_card_status(theirs, "me@x.com") is None
    assert needs.own_card_status(unassigned, "me@x.com") is None
    assert (
        needs.card_drift(pr(state="MERGED"), needs.own_card_status(theirs, "me@x.com"))
        is None
    )


def test_answer_records_the_users_words_and_closes_the_ask(store):
    needs.ask(
        store,
        "merge-6443",
        "Merge #6443 now?",
        {"a": "merge now", "b": "wait for review"},
    )
    got = needs.refresh(store, lambda repos: [], lambda t: None, lambda s: True, NOW)
    assert [n["kind"] for n in got["needs"]] == ["ask-open"]
    needs.answer(store, "merge-6443", "a, merge it")
    got = needs.refresh(store, lambda repos: [], lambda t: None, lambda s: True, NOW)
    assert got["needs"] == []
    assert "a, merge it" in (store / "decisions.tsv").read_text()
    assert any("a, merge it" in json.dumps(d) for d in got["decisions"])


def test_todo_stays_open_until_done_and_blocks_close(store):
    tid = needs.todo_add(store, "job cost seed", source="ralph")
    cli = [
        sys.executable,
        str(Path(needs.__file__)),
        "open-todos",
        "--store",
        str(store),
    ]
    first = needs.refresh(store, lambda repos: [], lambda t: None, lambda s: True, NOW)
    later = needs.refresh(
        store, lambda repos: [], lambda t: None, lambda s: True, NOW + timedelta(days=2)
    )
    assert [n["kind"] for n in later["needs"]] == ["todo-open"]
    assert later["needs"][0]["first_seen"] == first["needs"][0]["first_seen"]
    assert "ralph" in later["needs"][0]["text"]
    assert subprocess.run(cli, capture_output=True, check=False).returncode == 1
    needs.todo_done(store, tid, "seeded on dev")
    assert subprocess.run(cli, capture_output=True, check=False).returncode == 0
    assert (
        needs.refresh(store, lambda repos: [], lambda t: None, lambda s: True, NOW)[
            "needs"
        ]
        == []
    )


def test_need_keeps_its_age_and_clears_with_its_source(store):
    red = [pr(ci="FAILURE")]
    first = needs.refresh(
        store, lambda repos: red, lambda t: "In review", lambda s: True, NOW
    )
    later = needs.refresh(
        store,
        lambda repos: red,
        lambda t: "In review",
        lambda s: True,
        NOW + timedelta(hours=5),
    )
    age = {n["kind"]: n["first_seen"] for n in later["needs"]}
    assert (
        age["ci-red"] == {n["kind"]: n["first_seen"] for n in first["needs"]}["ci-red"]
    )
    fixed = needs.refresh(
        store,
        lambda repos: [pr()],
        lambda t: "In review",
        lambda s: True,
        NOW + timedelta(hours=6),
    )
    assert "ci-red" not in {n["kind"] for n in fixed["needs"]}
    assert json.loads((store / "needs.json").read_text()) == fixed


def test_failed_fetch_keeps_previous_needs_and_says_so(store):
    needs.refresh(
        store,
        lambda repos: [pr(ci="FAILURE")],
        lambda t: "In review",
        lambda s: True,
        NOW,
    )

    def down(repos):
        raise RuntimeError("gh: connection refused")

    got = needs.refresh(
        store, down, lambda t: "In review", lambda s: True, NOW + timedelta(minutes=5)
    )
    found = {n["kind"] for n in got["needs"]}
    assert {"ci-red", "source-stale"} <= found
    assert got["stale"]


def test_card_waits_for_the_tickets_least_advanced_pr(store):
    prs = [pr(state="MERGED", number=4624), pr(number=4649, requested=("kirill",))]
    got = needs.refresh(
        store, lambda repos: prs, lambda t: "In review", lambda s: True, NOW
    )
    assert "card-drift" not in {n["kind"] for n in got["needs"]}
    got = needs.refresh(
        store, lambda repos: prs[:1], lambda t: "In review", lambda s: True, NOW
    )
    assert "card-drift" in {n["kind"] for n in got["needs"]}


def test_each_human_reviewer_is_its_own_need_and_bots_are_not(store):
    reviews = (
        Review("kirill", "COMMENTED"),
        Review("sergey", "COMMENTED"),
        Review("qodo-code-review", "COMMENTED"),
    )
    got = needs.refresh(
        store,
        lambda repos: [pr(reviews=reviews, requested=())],
        lambda t: None,
        lambda s: True,
        NOW,
    )
    texts = [n["text"] for n in got["needs"] if n["kind"] == "commented-no-approval"]
    assert (
        len(texts) == 2
        and any("kirill" in t for t in texts)
        and any("sergey" in t for t in texts)
    )


def test_repos_cli_adds_each_repo_once(tmp_path):
    cli = [
        sys.executable,
        str(Path(needs.__file__)),
        "repos",
        "add",
        "--store",
        str(tmp_path),
    ]
    subprocess.run([*cli, "Acme/backend"], check=True, capture_output=True)
    subprocess.run(
        [*cli, "Acme/backend", "Acme/frontend"],
        check=True,
        capture_output=True,
    )
    assert (tmp_path / "repos").read_text().split() == [
        "Acme/backend",
        "Acme/frontend",
    ]


def test_answer_appends_to_the_decision_log_without_touching_earlier_rows(store):
    log = store / "decisions.tsv"
    earlier = 'ts\tphase\tdecision\twhy\tevidence\tresult\n2026-11-11T18:55:55Z\tverify\tsaid "ship it"\tok\tx\tverified\n'
    log.write_text(earlier)
    needs.ask(store, "q1", "Merge #6443?", {})
    needs.answer(store, "q1", 'yes, "merge it"')
    text = log.read_text()
    assert text.startswith(earlier)
    assert text[len(earlier) :].count("\n") == 1 and 'yes, "merge it"' in text


def test_ticket_comes_from_the_title_or_a_leading_branch_key():
    assert (
        needs.ticket_of("ACME-1442-job-cost-picker", "fix: list projects")
        == "ACME-1442"
    )
    assert (
        needs.ticket_of("anything", "feat(sc-saas): ACME-1411 open a page")
        == "ACME-1411"
    )
    assert needs.ticket_of("bump-django-5", "chore: bump django") is None


def test_refresh_shows_decision_rows_with_quotes_as_written(store):
    (store / "decisions.tsv").write_text(
        "ts\tphase\tdecision\twhy\tevidence\tresult\n"
        '1\tverify\t"ship\tok\tx\tv\n'
        "2\tverify\tnext\tok\tx\tv\n"
    )
    got = needs.refresh(store, lambda repos: [], lambda t: None, lambda s: True, NOW)
    assert [d["decision"] for d in got["decisions"]] == ['"ship', "next"]


MERGED_AT = "2026-12-01T10:00:00Z"
SPEC = "angular-app/src/app/cfo/components/job-cost-report/job-cost-report.component.spec.ts"
# Frontend Release run 47103837188, attempt 1, job 144244982598: the specs PR #4533 added.
KARMA_LOG = """2026-12-03T12:18:17.1960789Z Chrome Headless 151.0.0.0 (Linux 0.0.0) JobCostReportComponent labor when a save is still running should reload the report when it lands after the panel is closed FAILED
2026-12-03T12:18:17.1961000Z \tError: Unable to find role="alert"
2026-12-03T12:18:17.2253865Z Chrome Headless 151.0.0.0 (Linux 0.0.0) JobCostReportComponent labor when a save is still running should show its error only in the panel while the panel shows labor FAILED
2026-12-03T12:18:17.2404832Z Chrome Headless 151.0.0.0 (Linux 0.0.0) JobCostReportComponent labor when a save is still running should load the saved amount into the panel when it lands after the panel reopened FAILED
2026-12-03T12:18:32.7924528Z Chrome Headless 151.0.0.0 (Linux 0.0.0) JobCostReportComponent labor when a save is still running should show its error in the reopened panel, not on the report FAILED
2026-12-03T12:18:32.8022000Z Chrome Headless 151.0.0.0 (Linux 0.0.0) JobCostReportComponent labor should reload the report after a labor amount is saved FAILED
2026-12-03T12:18:32.8022000Z Chrome Headless 151.0.0.0 (Linux 0.0.0) JobCostReportComponent labor should reload the report after a labor amount is saved FAILED
2026-12-03T12:18:36.2811272Z Chrome Headless 151.0.0.0 (Linux 0.0.0): Executed 1883 of 1884\x1b[31m (5 FAILED)\x1b[39m (skipped 1) (53.547 secs / 51.351 secs)
2026-12-03T12:18:36.2811659Z \x1b[31mTOTAL: 5 FAILED, 1878 SUCCESS\x1b[39m
"""
DJANGO_LOG = """2026-12-01T18:46:17.6975608Z backend-django  | FAIL: test_an_upload_a_person_approved_is_confirmed (tests.unit.coi_agent.test_match_outcomes.TestMatchOutcomes.test_an_upload_a_person_approved_is_confirmed)
2026-12-01T18:46:17.6987628Z backend-django  | ERROR: test_old_style (cru.tests.test_views.ViewTests)
2026-12-01T18:46:17.7023179Z backend-django  | FAILED (failures=1, errors=1, skipped=18)
2026-12-01T18:46:18.0000000Z FAILED tests/unit/test_api.py::TestApi::test_list - AssertionError: 1 != 2
"""
SPEC_TEXT = "describe('JobCostReportComponent', () => {\n  describe('labor', () => {\n"


def run(minutes_after_merge: float, conclusion: str, **kw):
    at = datetime(2026, 12, 1, 10, tzinfo=UTC) + timedelta(minutes=minutes_after_merge)
    base = {
        "workflow": "Release",
        "url": f"https://github.com/Acme/frontend/actions/runs/{kw.get('id', 1)}",
        "conclusion": conclusion,
        "created_at": needs.iso(at),
    }
    return needs.Run(**{**base, **kw})


def test_failing_tests_are_read_from_karma_django_and_pytest_logs():
    karma = needs.failing_tests(KARMA_LOG)
    assert len(karma) == 5 and all(f.path == "" for f in karma)
    assert karma[0].name == (
        "JobCostReportComponent labor when a save is still running "
        "should reload the report when it lands after the panel is closed"
    )
    assert [(f.name, f.path) for f in needs.failing_tests(DJANGO_LOG)] == [
        (
            "test_an_upload_a_person_approved_is_confirmed",
            "tests/unit/coi_agent/test_match_outcomes.py",
        ),
        ("test_old_style", "cru/tests/test_views.py"),
        ("TestApi::test_list", "tests/unit/test_api.py"),
    ]
    assert needs.failing_tests("Z ERROR: test_x (TestFoo)\n") == [
        needs.Failure("test_x", "")
    ]
    assert needs.failing_tests("Z all good\nZ TOTAL: 1878 SUCCESS\n") == []


def test_base_red_names_every_merged_pr_that_changed_the_failing_test_file():
    def merged(number, at):
        return pr(
            repo="Acme/frontend",
            number=number,
            state="MERGED",
            base="main",
            merged_at=at,
        )

    first, second, third, unrelated = (
        merged(4533, "2026-11-23T20:10:44Z"),
        merged(4649, "2026-12-02T15:50:00Z"),
        merged(4650, "2026-12-02T16:04:52Z"),
        merged(4706, "2026-12-02T18:00:00Z"),
    )
    release = run(0, "failure", id=47103837188, attempt=2)
    failures = needs.failing_tests(KARMA_LOG)
    spec = {SPEC: SPEC_TEXT, SPEC.replace(".spec.ts", ".ts"): ""}
    other = {
        "angular-app/src/app/other/other.component.spec.ts": "describe('OtherComponent', () => {"
    }
    found = needs.base_red(
        release, failures, {third: spec, unrelated: other, first: spec, second: spec}
    )
    assert found and found.kind == "base-red"
    assert found.key == "Acme/frontend:base-red:47103837188"
    assert found.text == (
        "frontend main failed on tests we changed: Release "
        "https://github.com/Acme/frontend/actions/runs/47103837188 "
        "(5 failing in job-cost-report.component.spec.ts; changed by #4533, #4649, #4650)"
    )
    assert needs.base_red(release, failures, {unrelated: other}) is None
    nested_only = {SPEC: "describe('labor', () => {"}
    assert needs.base_red(release, failures, {first: nested_only}) is None
    django = needs.failing_tests(DJANGO_LOG)
    by_path = {"django-app/tests/unit/coi_agent/test_match_outcomes.py": ""}
    hit = needs.base_red(release, django, {first: by_path})
    assert hit and "1 failing" in hit.text and "changed by #4533)" in hit.text
    near_miss = {"django-app/xtests/unit/test_api.py": ""}
    assert needs.base_red(release, django, {first: near_miss}) is None


def test_refresh_judges_each_failed_base_run_once_and_keeps_it_when_ci_cannot_be_read(
    store,
):
    def merged(number, at):
        return pr(state="MERGED", base="main", merged_at=at, number=number)

    landed = [
        merged(4533, "2026-11-20T10:00:00Z"),
        merged(4600, "2026-12-01T10:00:00Z"),
        merged(4700, "2026-12-01T11:00:00Z"),
        merged(4000, "2026-11-30T10:00:00Z"),
    ]
    runs = [
        run(-30, "failure", id=1),
        run(10, "success", id=2),
        run(20, "failure", id=3),
        run(90, "success", id=4, attempt=2),
        run(95, "", id=5),
        run(96, "", id=7, attempt=2),
    ]
    asked = {"merged": [], "runs": [], "failures": [], "changes": []}

    def fetch_merged(repos, since):
        asked["merged"].append((repos, needs.iso(since)))
        return landed

    def fetch_runs(repo, base, since):
        asked["runs"].append((repo, base, needs.iso(since)))
        return runs

    def fetch_failures(repo, failed):
        asked["failures"].append(failed.id)
        return needs.failing_tests(KARMA_LOG)

    def fetch_changes(of):
        asked["changes"].append(of.number)
        return {"README.md": ""} if of.number == 4000 else {SPEC: SPEC_TEXT}

    def got(ci, at=NOW, prs=lambda repos: []):
        found = needs.refresh(store, prs, lambda t: None, lambda s: True, at, ci=ci)
        keys = [n["key"] for n in found["needs"]]
        assert len(keys) == len(set(keys)), keys
        return {n["key"]: n["text"].split("changed by ")[-1] for n in found["needs"]}

    def down(*args):
        raise RuntimeError("gh: rate limited")

    ci = needs.Ci(fetch_merged, fetch_runs, fetch_failures, fetch_changes)
    (store / "base-red.json").write_text("{half written")
    three = {
        "Acme/backend:base-red:1": "#4533)",
        "Acme/backend:base-red:3": "#4533, #4600)",
        "Acme/backend:base-red:4": "#4533, #4600, #4700)",
    }
    assert got(ci) == three, "a run names the PRs merged before it"
    assert asked["merged"] == [(["Acme/backend"], "2026-11-01T12:00:00+00:00")]
    assert asked["runs"] == [("Acme/backend", "main", "2026-11-28T12:00:00+00:00")]
    assert asked["failures"] == [1, 3, 4], "green or unfinished runs are skipped"
    assert sorted(asked["changes"]) == [4000, 4533, 4600, 4700]
    assert got(ci, NOW + timedelta(minutes=5)) == three
    assert asked["failures"] == [1, 3, 4] and len(asked["changes"]) == 4, "judged once"

    stale = {
        "stale:0": "could not check GitHub merged PRs: gh: rate limited; showing the last known state"
    }
    assert got(needs.Ci(down, fetch_runs, fetch_failures, fetch_changes)) == {
        **three,
        **stale,
    }
    assert set(got(needs.Ci(fetch_merged, down, fetch_failures, fetch_changes))) == {
        *three,
        "stale:0",
    }
    runs.append(run(100, "failure", id=6))
    assert set(got(needs.Ci(fetch_merged, fetch_runs, down, fetch_changes))) == {
        *three,
        "stale:0",
    }
    four = {**three, "Acme/backend:base-red:6": "#4533, #4600, #4700)"}
    assert got(ci) == four
    runs[2] = run(20, "", id=3, attempt=2)
    assert got(ci) == four, "kept while it is run again"
    assert asked["failures"] == [1, 3, 4, 6]
    assert set(got(ci, prs=down)) == {*four, "stale:0"}, (
        "once each when the PR list fails"
    )
    assert got(None) == {}
