#!/usr/bin/env python3
"""Consistency checks for Part 02 (user workflows). Standard library only.

    python3 docs/check_workflows.py

Checks:
  1. The index and the WF sections agree: same IDs, same titles, same order, no gaps.
  2. Every release label starts with MVP, P1 or Later as a whole word.
  3. Every test citation names a test that exists, exactly:
       [✓ db/tests/platform_test.sql: "INV-T-5 revoking the last admin"]   (an expect_… label in a SQL test,
                                                                            or a check "…" label in a .sh harness)
       [✓ db/nosql/tests/test_opensearch.py::test_name]                    (a test function, found with ast)
     A line that says "validated" without a citation, and a "[✓" that is not a well-formed citation, are errors.
     Commented-out SQL tests are not labels. Not handled: labels inside shell heredocs, E'' strings.
  4. Every sequence-diagram participant is a Part 05 §5.2 service (optionally followed by one of ROLES), or an
     external party listed in EXTERNAL; every message names declared participants only (Mermaid would otherwise
     create one silently); and no diagram line contains a semicolon (Mermaid ends the statement there).
  5. Every INV-… mentioned appears in Part 05; every saga (S1, S2, …) and ADR-nnn mentioned outside code exists.
  6. Every saga is named on a **Saga:** / **Sagas:** line inside a WF section, unless listed in PENDING_SAGAS
     (and then it must not be).

Exit status 0 when clean, 1 with one line per problem.
"""

from __future__ import annotations

import ast
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PART02 = ROOT / "docs/spec/02-user-workflows.md"
PART05 = ROOT / "docs/spec/05-domain-model.md"
ADRS = ROOT / "docs/adr"

# Parties outside CommerceOS that may appear in a diagram, matched on the participant's whole label.
EXTERNAL = {
    "Redpanda": "event bus (Part 10)",
    "object store": "S3-compatible snapshot storage",
    "LLM provider": "external model API (Part 12)",
    "read-only tools": "the ai service's tool layer, named separately for clarity",
    "provider": "payment service provider (Stripe, SSLCommerz)",
    "carrier": "shipping carrier",
    "email provider": "SMTP or transactional email API",
    "OpenSearch": "search cluster owned by catalog-indexer",
    "cart store": "DynamoDB or Redis, owned by checkout",
}
# A participant may name a part of a service: "<service> <role>".
ROLES = {"scheduler", "worker(s)", "DB", "service"}
# Sagas no workflow names yet, with the batch that will. Fails if one of these becomes named, so it cannot go stale.
PENDING_SAGAS: dict[str, str] = {
    "S4": "storefront workflows (B3)",
    "S5": "storefront workflows (B3)",
    "S6": "storefront workflows (B3)",
    "S7": "store-operations workflows (B3)",
    "S8": "storefront workflows (B3)",
    "S9": "storefront workflows (B3)",
}
RELEASE = re.compile(r"(MVP|P1|Later)(?=$|\s|\()")

CITE_FILE = re.compile(r'\[✓ (db/[^\]:"]+): "([^"]+)"\]')
CITE_PY = re.compile(r"\[✓ (db/[^\]:]+\.py)::(test_\w+)\]")
SQL_LABEL = re.compile(r"pg_temp\.expect_\w+\(\s*'((?:[^']|'')*)'")
SH_LABEL = re.compile(r'^\s*check "((?:[^"\\]|\\.)*)"', re.M)
FENCE = re.compile(r"^\s*(`{3,}|~{3,})\s*([^\s`]*)")


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def labels(path: Path) -> set[str]:
    """The test labels a file defines, so a citation must match one exactly."""
    text = read(path)
    if path.suffix == ".sql":
        return {m.replace("''", "'") for m in SQL_LABEL.findall(strip_sql_comments(text))}
    if path.suffix == ".sh":
        return set(SH_LABEL.findall(text))
    return set()


def strip_sql_comments(sql: str) -> str:
    """Drop -- and /* */ comments, leaving string literals alone, so a commented-out test is not a label."""
    out, i, n = [], 0, len(sql)
    while i < n:
        c = sql[i]
        if c == "'":
            j = i + 1
            while j < n and not (sql[j] == "'" and sql[j + 1:j + 2] != "'"):
                j += 2 if sql[j] == "'" else 1
            out.append(sql[i:j + 1]); i = j + 1
        elif sql.startswith("--", i):
            i = sql.find("\n", i) if "\n" in sql[i:] else n
        elif sql.startswith("/*", i):
            j = sql.find("*/", i + 2); i = n if j < 0 else j + 2
        elif sql.startswith("$q$", i):                     # dollar-quoted statement bodies, as the tests use
            j = sql.find("$q$", i + 3); j = n if j < 0 else j + 3
            out.append(sql[i:j]); i = j
        else:
            out.append(c); i += 1
    return "".join(out)


def test_functions(path: Path) -> set[str]:
    tree = ast.parse(read(path))
    return {n.name for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))}


def services(part05: str, problems: list[str]) -> set[str]:
    start, end = part05.find("## 5.2 Bounded contexts"), part05.find("### Context map")
    if start < 0 or end < start:
        problems.append("Part 05 §5.2 service table not found")
        return set()
    names = set()
    for row in part05[start:end].splitlines():
        cells = [c.strip() for c in row.split("|")]
        if len(cells) > 3 and cells[2] not in ("Service", "---"):
            names.update(re.findall(r"`([a-z][a-z0-9_-]*)`", cells[2]))
    if not names:
        problems.append("no services parsed from Part 05 §5.2")
    return names


def diagram_lines(text: str):
    """(line number, line) for every line inside a ```mermaid block."""
    fence, mermaid = None, False
    for n, line in enumerate(text.splitlines(), 1):
        m = FENCE.match(line)
        if m and fence is None:
            fence, mermaid = m.group(1), m.group(2).lower() == "mermaid"
        elif m and line.strip().startswith(fence[0] * len(fence)) and not m.group(2):
            fence, mermaid = None, False
        elif mermaid:
            yield n, line


def fenced_lines(text: str) -> set[int]:
    """Line numbers inside any fenced block, so prose rules ignore code and diagrams."""
    lines, fence = set(), None
    for n, line in enumerate(text.splitlines(), 1):
        m = FENCE.match(line)
        if m and fence is None:
            fence = m.group(1)
        elif m and fence and line.strip().startswith(fence[0] * len(fence)) and not m.group(2):
            fence = None
        if fence is not None or m:
            lines.add(n)
    return lines


def main() -> int:
    text = read(PART02)
    part05 = read(PART05)
    problems: list[str] = []

    # 1-2. Index against sections.
    index = re.findall(r"^\| (WF-\d{2,}) \| ([^|]+?) \| [^|]+ \| ([^|]+?) \|\s*$", text, re.M)
    sections = re.findall(r"^## (WF-\d{2,}) (.+?)\s*$", text, re.M)
    if [i for i, _, _ in index] != [s for s, _ in sections]:
        problems.append(f"index IDs {[i for i, _, _ in index]} != section IDs {[s for s, _ in sections]}")
    for (iid, ititle, release), (sid, stitle) in zip(index, sections):
        if iid == sid and ititle.strip() != re.sub(r" \(later release\)$", "", stitle.strip()):
            problems.append(f"{iid}: index title {ititle.strip()!r} != section title {stitle.strip()!r}")
        if not RELEASE.match(release.strip()):
            problems.append(f"{iid}: release {release.strip()!r} does not start with MVP, P1 or Later")
    numbers = [int(s[3:]) for s, _ in sections]
    if numbers != list(range(1, len(numbers) + 1)):
        problems.append(f"workflow numbers are not consecutive from WF-01: {numbers}")

    # 3. Citations.
    for path, label in CITE_FILE.findall(text):
        f = ROOT / path
        if not f.is_file():
            problems.append(f"cited file does not exist: {path}")
        elif label not in labels(f):
            problems.append(f"cited test not found (labels must match exactly): {path}: {label!r}")
    for path, name in CITE_PY.findall(text):
        f = ROOT / path
        if not f.is_file() or name not in test_functions(f):
            problems.append(f"cited test not found: {path}::{name}")
    for n, line in enumerate(text.splitlines(), 1):
        if line.startswith("Conventions:"):    # the line that explains the citation format
            continue
        leftover = CITE_PY.sub("", CITE_FILE.sub("", line))
        if "[✓" in leftover:
            problems.append(f"line {n}: malformed citation: {leftover[leftover.index('[✓'):][:60]!r}")
        if re.search(r"\bvalidated\b", line, re.I) and not (CITE_FILE.search(line) or CITE_PY.search(line)):
            problems.append(f"line {n}: 'validated' without a [✓ …] test citation")

    fenced = fenced_lines(text)

    # 4. Diagrams: participants and semicolons.
    known = services(part05, problems)
    declared: set[str] = set()
    for n, line in diagram_lines(text):
        body = line.strip()
        if re.match(r"sequenceDiagram\b", body, re.I):
            declared = set()                                   # a new diagram
        if ";" in body.replace("#59;", "") and not body.startswith("%%"):
            problems.append(f"line {n}: ';' inside a Mermaid diagram ends the statement early")
        m = re.match(r"(?i)(?:create\s+)?(participant|actor)\s+(\S+)(?:\s+as\s+(.+?))?\s*$", body)
        if m:
            kind, pid, label = m.group(1).lower(), m.group(2), " ".join((m.group(3) or m.group(2)).split())
            declared.add(pid)
            if kind == "actor":                                # people: personas and roles, not services
                continue
            words = label.split(" ", 1)
            ok = label in EXTERNAL or label in known or (words[0] in known and len(words) == 2 and words[1] in ROLES)
            if not ok:
                problems.append(f"line {n}: participant {label!r} is neither a §5.2 service (+ role) "
                                f"nor a listed external party")
            continue
        a = re.match(r"(\w+)\s*[-.x)>]*[-.]>+[x)+-]?\s*(\w+)\s*:", body)
        if a and not body.lower().startswith("note"):
            for pid in a.groups():
                if pid not in declared:
                    problems.append(f"line {n}: {pid!r} is used without being declared, so Mermaid would create "
                                    f"an unchecked participant")

    # 5. References.
    for inv in sorted(set(re.findall(r"\bINV-[A-Z0-9]+(?:-[A-Z0-9]+)*-\d+\b", text))):
        if not re.search(rf"\b{inv}\b", part05):          # mentioned in Part 05, where invariants are listed
            problems.append(f"{inv} does not appear in Part 05")
    defined_sagas = set(re.findall(r"^### (S\d+) —", part05, re.M))
    prose = "\n".join(l for i, l in enumerate(text.splitlines(), 1) if i not in fenced)
    wf = prose[prose.find("\n## WF-"):] if "\n## WF-" in prose else ""
    saga_lines = re.findall(r"^- \*\*Sagas?:\*\* (.+)$", wf, re.M)
    named = {s for line in saga_lines for s in re.findall(r"(?<!not )\b(S\d+)\b", line)}
    mentioned = named | set(re.findall(r"\bS\d+\b", prose))
    for s in sorted(mentioned - defined_sagas):
        problems.append(f"saga {s} is mentioned but not defined in Part 05 §5.10")
    adrs = {p.name[:3] for p in ADRS.glob("[0-9][0-9][0-9]-*.md")}
    for n in sorted(set(re.findall(r"\bADR-(\d+)\b", text))):
        if n not in adrs:
            problems.append(f"ADR-{n} does not exist")

    # 6. Saga coverage.
    for s in sorted(defined_sagas):
        if s in PENDING_SAGAS and s in named:
            problems.append(f"{s} is now named by a workflow: remove it from PENDING_SAGAS")
        elif s not in PENDING_SAGAS and s not in named:
            problems.append(f"saga {s} is not named on any workflow's Saga line")

    for p in problems:
        print(p)
    cites = len(CITE_FILE.findall(text)) + len(CITE_PY.findall(text))
    print(f"{'FAIL' if problems else 'OK'}: {len(sections)} workflows, {cites} test citations, "
          f"{len(problems)} problems", file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
