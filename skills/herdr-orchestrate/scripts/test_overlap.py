# Run: uv run --no-project --with pytest pytest herdr-orchestrate/scripts/test_overlap.py -q
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import overlap

WT = "/home/me/.herdr/worktrees/skills/unit"
BRIEF = f"""GOAL: Build it in {WT} (branch unit).
CONTEXT: Scripts live in herdr-orchestrate/scripts (needs.py has tests in test_needs.py).
  See https://example.com/a/b.md and ~/notes/x.md and {WT}/polish/run.sh. Update the SKILL.md.
SCOPE: herdr-orchestrate/ only.
VERIFY: run pr/check.sh
"""
TRACKED = [
    "herdr-orchestrate/SKILL.md",
    "herdr-orchestrate/scripts/needs.py",
    "herdr-orchestrate/scripts/test_needs.py",
    "polish/SKILL.md",
    "polish/run.sh",
    "pr/check.sh",
]


def test_targets_are_the_tracked_files_the_goal_context_and_scope_name():
    paths = overlap.named_paths(BRIEF, [WT])
    assert paths == [
        "herdr-orchestrate/scripts",
        "needs.py",
        "test_needs.py",
        "polish/run.sh",
        "SKILL.md",
        "herdr-orchestrate",
    ]
    assert overlap.target_files(paths, TRACKED, []) == set(TRACKED) - {
        "polish/SKILL.md",
        "pr/check.sh",
    }
    assert overlap.target_files(["SKILL.md"], TRACKED, []) == {
        "herdr-orchestrate/SKILL.md",
        "polish/SKILL.md",
    }
    assert overlap.target_files(["polish/*.sh"], TRACKED, []) == {"polish/run.sh"}
    marked = "SCOPE: **polish/run.sh** pr/check.sh:42 pr/check.sh#L10-L12\n"
    assert overlap.named_paths(marked, [WT]) == ["polish/run.sh", "pr/check.sh"]
    globs = "SCOPE: polish/*.sh, **/*.md and pr/check.*\n"
    assert overlap.named_paths(globs, [WT]) == ["polish/*.sh", "**/*.md", "pr/check.*"]
    assert overlap.target_files(["**/*.md", "pr/check.*"], TRACKED, []) == {
        "herdr-orchestrate/SKILL.md",
        "polish/SKILL.md",
        "pr/check.sh",
    }


def test_a_component_named_in_the_brief_targets_the_files_that_spell_it():
    brief = "GOAL: Stabilize the JobCostReportComponent specs.\nVERIFY: FooBarBaz\n"
    assert overlap.named_symbols(brief) == ["JobCostReportComponent"]
    tracked = [
        "app/job-cost-report/job-cost-report.component.spec.ts",
        "app/job-cost-report/job-cost-report.component.ts",
        "app/job-cost/job-cost.component.ts",
    ]
    assert overlap.target_files([], tracked, ["JobCostReportComponent"]) == set(
        tracked[:2]
    )


def test_section_lists_only_others_that_share_a_target_and_replaces_the_old_one():
    targets = {"polish/run.sh", "herdr-orchestrate/SKILL.md"}
    others = [
        ("PR #7 tidy (tidy)", ["polish/run.sh", "README.md"]),
        ("PR #8 docs (docs)", ["README.md"]),
        ("worktree edits (/w/edits)", ["herdr-orchestrate/SKILL.md"]),
    ]
    section = overlap.overlap_section(targets, others)
    assert section.splitlines() == [
        "OVERLAP: 2 found, touching this brief's 2 target files",
        "- PR #7 tidy (tidy): polish/run.sh",
        "- worktree edits (/w/edits): herdr-orchestrate/SKILL.md",
    ]
    assert overlap.overlap_section(targets, others[1:2]) == "OVERLAP: none found\n"
    assert overlap.overlap_section(set(), others).startswith("OVERLAP: none found")
    once = overlap.with_overlap(BRIEF, section)
    assert once.startswith(BRIEF) and once.endswith(section)
    again = overlap.with_overlap(once, "OVERLAP: none found\n")
    assert again == BRIEF + "\nOVERLAP: none found\n"
    middle = BRIEF.replace("SCOPE:", "OVERLAP: old\n- PR #1 x: y\nSCOPE:")
    assert overlap.with_overlap(middle, section) == once
    added_later = once + "AUTONOMY: auto\nSOAK: 1h\n"
    assert "AUTONOMY: auto\nSOAK: 1h\n" in overlap.with_overlap(added_later, section)
