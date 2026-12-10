from datetime import UTC, datetime, timedelta

import pr_clean
import pytest

HEAD = "a" * 40
COMMITTED = datetime(2026, 1, 1, 12, 0, 0, tzinfo=UTC)
BOT = "qodo-code-review"


def run_check(
    name: str, conclusion: str = "SUCCESS", status: str = "COMPLETED"
) -> dict:
    return {"name": name, "conclusion": conclusion, "status": status}


def status_ctx(context: str, state: str) -> dict:
    return {"context": context, "state": state}


def pr(checks: list[dict] | None = None) -> dict:
    return {
        "headRefOid": HEAD,
        "statusCheckRollup": checks or [],
        "commits": [
            {"committedDate": "2025-12-31T00:00:00Z"},
            {"committedDate": COMMITTED.strftime("%Y-%m-%dT%H:%M:%SZ")},
        ],
    }


def review(login: str = BOT + "[bot]", commit_id: str = HEAD, body: str = "") -> dict:
    return {"user": {"login": login}, "commit_id": commit_id, "body": body}


def comment(login: str = BOT + "[bot]", body: str = "") -> dict:
    return {"user": {"login": login}, "body": body}


def verdict(
    *,
    threads: int = 0,
    checks: list[dict] | None = None,
    reviews: list[dict] | None = None,
    comments: list[dict] | None = None,
    age_min: int = 20,
    bots: str = BOT,
    ignore: str = "",
    absent_min: int = 15,
) -> tuple[str, int]:
    now = COMMITTED + timedelta(minutes=age_min)
    return pr_clean.evaluate(
        threads,
        pr(checks),
        [review()] if reviews is None else reviews,
        [] if comments is None else comments,
        now,
        bots,
        ignore,
        absent_min,
    )


def test_clean() -> None:
    assert verdict() == ("clean", 0)


def test_threads() -> None:
    assert verdict(threads=3) == ("threads:3", 2)


def test_failed_checks_sorted_unique_joined() -> None:
    checks = [
        run_check("b", "FAILURE"),
        run_check("a", "TIMED_OUT"),
        run_check("b", "CANCELLED"),
    ]
    assert verdict(checks=checks) == ("checks:a,b", 3)


@pytest.mark.parametrize(
    "bad", ["FAILURE", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE", "ACTION_REQUIRED"]
)
def test_every_failed_conclusion(bad: str) -> None:
    assert verdict(checks=[run_check("x", bad)]) == ("checks:x", 3)


def test_failed_status_context_by_state() -> None:
    assert verdict(checks=[status_ctx("ci/x", "FAILURE")]) == ("checks:ci/x", 3)


def test_failed_when_state_matches_even_if_conclusion_does_not() -> None:
    entry = {"name": "n", "conclusion": "SUCCESS", "state": "FAILURE"}
    assert verdict(checks=[entry]) == ("checks:n", 3)


def test_success_context_is_clean() -> None:
    assert verdict(checks=[status_ctx("ci/x", "SUCCESS")]) == ("clean", 0)


def test_pending_run_check() -> None:
    assert verdict(checks=[run_check("x", "", "IN_PROGRESS")]) == ("checks-pending", 6)


@pytest.mark.parametrize("state", ["PENDING", "EXPECTED"])
def test_pending_status_context(state: str) -> None:
    assert verdict(checks=[status_ctx("ci/x", state)]) == ("checks-pending", 6)


def test_ignore_is_a_search_not_a_full_match() -> None:
    checks = [run_check("deploy-preview", "FAILURE")]
    assert verdict(checks=checks, ignore="preview") == ("clean", 0)


def test_ignore_applies_to_pending_and_to_context_names() -> None:
    checks = [run_check("slow-e2e", "", "QUEUED"), status_ctx("ci/slow", "PENDING")]
    assert verdict(checks=checks, ignore="slow") == ("clean", 0)


def test_ignore_does_not_hide_other_checks() -> None:
    checks = [run_check("e2e", "FAILURE"), run_check("lint", "FAILURE")]
    assert verdict(checks=checks, ignore="^e2e$") == ("checks:lint", 3)


def test_threads_beat_failed_checks() -> None:
    assert verdict(threads=1, checks=[run_check("x", "FAILURE")]) == ("threads:1", 2)


def test_failed_checks_beat_bot() -> None:
    assert verdict(checks=[run_check("x", "FAILURE")], reviews=[]) == ("checks:x", 3)


def test_bot_beats_pending() -> None:
    checks = [run_check("x", "", "IN_PROGRESS")]
    assert verdict(checks=checks, reviews=[], age_min=1) == ("bot-pending:" + BOT, 4)


def test_bot_covers_through_commit_id() -> None:
    assert verdict(reviews=[review(commit_id=HEAD)]) == ("clean", 0)


def test_old_commit_id_does_not_cover() -> None:
    assert verdict(reviews=[review(commit_id="b" * 40)], age_min=1) == (
        "bot-pending:" + BOT,
        4,
    )


def test_bot_covers_through_sha_in_comment_body() -> None:
    body = "summary <!-- " + HEAD + " -->"
    assert verdict(reviews=[], comments=[comment(body=body)]) == ("clean", 0)


def test_other_authors_do_not_cover() -> None:
    reviews = [review(login="someone")]
    comments = [comment(login="someone", body=HEAD)]
    assert verdict(reviews=reviews, comments=comments, age_min=1) == (
        "bot-pending:" + BOT,
        4,
    )


def test_null_body_and_user_are_tolerated() -> None:
    reviews = [
        {"user": None, "commit_id": HEAD, "body": None},
        review(commit_id="c" * 40, body=None),
    ]
    assert verdict(reviews=reviews, age_min=1) == ("bot-pending:" + BOT, 4)


def test_bot_suffix_is_optional() -> None:
    assert verdict(bots=BOT + "[bot]") == ("clean", 0)
    assert verdict(bots=BOT) == ("clean", 0)
    assert verdict(bots=BOT + "[bot]", reviews=[], age_min=1) == (
        "bot-pending:" + BOT,
        4,
    )


def test_second_bot_missing() -> None:
    assert verdict(bots=BOT + ",other", age_min=1) == ("bot-pending:other", 4)
    assert verdict(bots=BOT + ",other", age_min=30) == ("bot-absent:other", 5)


def test_several_bots_all_covered() -> None:
    reviews = [review(), review(login="other[bot]")]
    assert verdict(bots=BOT + ",other[bot]", reviews=reviews) == ("clean", 0)


def test_absent_boundary_14_pending_15_absent() -> None:
    assert verdict(reviews=[], age_min=14) == ("bot-pending:" + BOT, 4)
    assert verdict(reviews=[], age_min=15) == ("bot-absent:" + BOT, 5)


def test_age_is_whole_minutes() -> None:
    now = COMMITTED + timedelta(minutes=14, seconds=59)
    assert pr_clean.evaluate(0, pr(), [], [], now, BOT, "", 15) == (
        "bot-pending:" + BOT,
        4,
    )


def test_absent_minutes_is_configurable() -> None:
    assert verdict(reviews=[], age_min=5, absent_min=5) == ("bot-absent:" + BOT, 5)


@pytest.fixture
def fetched(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PR_CLEAN_BOTS", raising=False)
    monkeypatch.delenv("PR_CLEAN_IGNORE_CHECKS", raising=False)
    monkeypatch.delenv("PR_CLEAN_ABSENT_MIN", raising=False)
    monkeypatch.setattr(pr_clean, "fetch_unresolved_threads", lambda repo, num: 0)
    monkeypatch.setattr(pr_clean, "fetch_pr", lambda repo, num: pr())
    monkeypatch.setattr(
        pr_clean,
        "fetch_paginated",
        lambda path: [review()] if path.endswith("reviews") else [],
    )
    monkeypatch.setattr(pr_clean, "utcnow", lambda: COMMITTED + timedelta(minutes=1))


@pytest.mark.parametrize("argv", [[], ["o/r"], [""], ["o/r", ""]])
def test_main_usage_error(argv: list[str], capsys: pytest.CaptureFixture[str]) -> None:
    assert pr_clean.main(argv) == 2
    captured = capsys.readouterr()
    assert captured.err.startswith("usage: pr_clean.py <owner/repo> <N>")
    assert captured.out == ""


def test_main_end_to_end_clean(
    fetched: None, capsys: pytest.CaptureFixture[str]
) -> None:
    assert pr_clean.main(["o/r", "5"]) == 0
    assert capsys.readouterr().out == "clean\n"


def test_main_env_bots(
    fetched: None, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("PR_CLEAN_BOTS", "ghost")
    assert pr_clean.main(["o/r", "5"]) == 4
    assert capsys.readouterr().out == "bot-pending:ghost\n"


def test_main_threads_short_circuits(
    fetched: None, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(pr_clean, "fetch_unresolved_threads", lambda repo, num: 2)

    def boom(*args: object) -> dict:
        raise AssertionError("must not fetch after threads")

    monkeypatch.setattr(pr_clean, "fetch_pr", boom)
    assert pr_clean.main(["o/r", "5"]) == 2
    assert capsys.readouterr().out == "threads:2\n"


def test_main_gh_failure_prints_message_and_no_verdict(
    fetched: None, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    def fail(repo: str, num: str) -> dict:
        raise pr_clean.GhError("gh: not found")

    monkeypatch.setattr(pr_clean, "fetch_pr", fail)
    assert pr_clean.main(["o/r", "5"]) == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "gh: not found" in captured.err


def test_flatten_slurped_pages() -> None:
    assert pr_clean.flatten_pages([[{"a": 1}], [{"a": 2}], []]) == [{"a": 1}, {"a": 2}]
