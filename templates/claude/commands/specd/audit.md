---
description: Run each spec's tests against code, probe test strength (precision + mutation), and queue failing behaviors / weak tests as work items or review decisions.
argument-hint: [spec-name]
---

# Specs available

!`node .claude/scripts/specs.js list 2>&1`

# Currently active items

!`node .claude/scripts/worklist.js list 2>&1`

# Pending review findings

!`node .claude/scripts/review.js pending 2>&1 | head -20`

# Confirmed lessons (avoid re-flagging what's already known)

!`node .claude/scripts/lessons.js list --status confirmed 2>&1 | head -30`

# Instructions to the agent

You are running the **audit** phase. With strict-format specs, most audit work is mechanical: `specs.js test` literally runs each Behavior's test against the code and tells you exactly which behaviors fail. But a passing suite is not automatically a *good* suite — a Behavior that asserts only `exit: 0` passes even when the code is wrong. Audit's job is both "does the code match the spec" AND "would these tests actually catch a regression."

You run in the privileged (non-worker) session, so you may write to the worklist, review, and lessons stores. Do **not** commit code.

## Workflow

### Step 1 — run the deterministic tests

If a spec name was passed as `$1`, audit only it. Otherwise audit every spec in `specs/`.

For each spec:
```
node .claude/scripts/specs.js test <spec-name>
```

This emits structured JSON: `{ allPass, results: [{ behavior, title, pass, reason }] }`.

**For each failing behavior:** add a work item. The reason string already says exactly what's wrong (e.g. "stdout mismatch (got X, expected Y)" or "exit 0 ≠ expected 1"). Use it:
```
node .claude/scripts/worklist.js add --spec <spec> --text "Fix behavior <N> (<title>): <reason from test failure>"
```
Print each returned id.

### Step 2 — spec-anchored precision check (evidence-or-zero)

A passing Behavior only proves the code is *not caught failing* by that Test. Now check whether the Test actually pins down the outcome the Description promises. For every Behavior in each spec, build this table:

| Behavior | Spec-defined outcome (from Description) | Test assertion (from the `Test:` block) | Verdict |
|----------|----------------------------------------|-----------------------------------------|---------|

Fill the "Test assertion" column from the concrete fields the Test declares: `stdout`, `stdout_contains`, `stderr`, `stderr_contains`, `exit`. Then judge, **evidence-or-zero**:

- **covered** — the Test asserts the *specific* value/shape the Description promises (an exact `stdout`, a precise `stderr_contains`, the meaningful `exit`). Cite the asserting field.
- **⚠️ spec-precision gap** — the Description implies a specific output but the Test asserts only `exit:` (or a vacuous/overly-broad `*_contains`) that would pass for many wrong outputs. **No precise assertion = NOT covered**, even though the test is green.

A precision gap is a *spec* weakness (tightening a Behavior's Test is a spec edit the human should ratify), so route it to review, not the worklist:
```
node .claude/scripts/review.js add \
  --spec <spec> \
  --finding "spec-precision gap: behavior <N> asserts only <field>, Description promises <specific outcome>" \
  --code "specs/<spec>.md — Behavior <N> Test block" \
  --spec-says "<what the Description promises>" \
  --option "A: tighten the Test to assert <specific stdout/stderr>" \
  --option "B: accept — any output that exits <n> is genuinely fine here" \
  --recommendation "A"
```

Other genuinely-broken things the tests don't catch (data shape at an API boundary, a side effect, the Test itself being wrong) are also review findings — same `review.js add` shape. The bar stays HIGH: cosmetic/naming/pattern preference is NOT a finding; "the spec could be more detailed" is NOT a finding unless it's a concrete precision gap above.

### Step 3 — discrimination sensor (mutation)

Only for specs where Step 1 reported `allPass: true` (you can't discriminate a suite that's already red). This probes whether the passing Tests would *catch a regression* — the single thing static reading can't tell you.

**Tree-safety preconditions (mechanical, not optional):**
- Run `git status --porcelain`. It MUST be empty. If the tree is dirty, do NOT run mutation — a restore would destroy uncommitted work. Skip Step 3 for this run and report why.
- Snapshot the pre-mutation state: `git stash create` (or record `git rev-parse HEAD` + a clean `git diff`) so you can prove the tree is byte-identical afterward.

For each all-passing spec:

1. Identify the implementation file(s) the spec's `run` commands actually exercise.
2. Inject **one** behavior-level fault at a time — a real semantic change a bug would make: flip a comparison (`>=`→`>`, `&&`→`||`), off-by-one a bound, return a wrong constant, drop a branch. **Capture the exact diff** (`git diff` of the fault) before testing — you will need it verbatim.
3. Re-run the affected behaviors: `node .claude/scripts/specs.js test <spec> --behavior <N>` (or the whole spec).
4. **Killed** = at least one behavior flips to fail → the suite discriminates; good. **Survivor** = every behavior still passes despite the fault → the tests are hollow for that behavior.
5. **Revert the fault** (`git checkout -- <file>`) before the next one, so faults never compound.
6. Do 1–3 faults per behavior (≥5 for P0 — see below).

**Tree-safety postcondition:** after all faults are reverted, run `git status --porcelain` again — it MUST be empty (match the snapshot). If any fault leaked into the tree, restore it and say so; never finish audit with an injected fault still present.

For each **survivor**, queue a strengthening item whose done-condition is *kill-verified*, not just "add an assertion" (a hollow assertion would pass the item while still not catching the mutant). Embed the exact mutation diff so the strengthen-worker can prove its new test kills it:
```
node .claude/scripts/worklist.js add --spec <spec> --text "Strengthen behavior <N> test — mutant survived. Done ONLY when: (a) re-applying this exact fault makes specs.js test <spec> --behavior <N> FAIL, then (b) reverting it makes it PASS. Fault diff: <paste the git diff from step 2>. Assert the value that kills it (e.g. exact stdout), not just exit."
```

**P0 tier — money, auth, or data-integrity code:** raise the floor to **≥5** distinct mutations (or reach for a real mutation tool — Stryker/mutmut — if the impl language has one and it's installed). Do not report a P0 spec clean on fewer than 5 killed mutants.

`AUDIT_CLEAN` for a spec is true only when: `allPass` **and** zero precision gaps **and** zero surviving mutants.

### Step 4 — distill lessons

The loop's only memory is what audit writes here. After Steps 1–3, distill each *real* defect you surfaced this run into a terse lesson so future workers and plans don't repeat it:

- A **surviving mutant** is a confirmed real gap → add it confirmed:
  ```
  node .claude/scripts/lessons.js add --spec <spec> --status confirmed \
    --text "<one-line lesson, e.g. 'assert exact stdout for behavior N, not just exit'>" \
    --evidence "mutant survived: <fault> @ <file:line>"
  ```
- A **judgment-call finding** (precision gap, suspected code/spec disagreement) → add it unconfirmed; the human promotes it with `lessons.js confirm <id>` when they agree:
  ```
  node .claude/scripts/lessons.js add --spec <spec> \
    --text "<lesson>" --evidence "<finding-id or file:line>"
  ```

`lessons.js` is idempotent on `(spec, text)`, so re-running audit won't duplicate a lesson. **A clean audit records nothing** — no defect, no lesson.

### Step 5 — write the evidence report

Audit writes *findings*, but findings alone don't let anyone audit the auditor. Write a durable evidence artifact to `specd_audit_report.md` (overwrite — it's the latest-audit snapshot, gitignored) so a human can diff what actually passed across runs:

```markdown
# specd audit report — <ISO timestamp>

## <spec>
| behavior | spec-defined outcome | test assertion (file:line) | pass/fail | precision |
| --- | --- | --- | --- | --- |
| 1 (title) | <outcome> | <field asserted> | ✓ | covered |
| 2 (title) | <outcome> | exit only | ✓ | ⚠ gap → review-<id> |

### Discrimination sensor
| behavior | fault injected | killed? |
| --- | --- | --- |
| 1 | `>=` → `>` | ✓ killed |
| 2 | drop branch | ✗ SURVIVED → worklist-<id> |

**AUDIT_CLEAN: <true|false>**
```

Include the precision table (Step 2), the mutation results (Step 3, injected/killed/survived), and the per-spec `AUDIT_CLEAN` verdict. The orchestrator's loop writes its own mechanical version of this file each cycle; your richer version (with the sensor results it can't produce) supersedes it when you run audit interactively.

## Hard rules

- Do NOT commit. Audit writes findings/items/lessons, never code.
- Step 3 requires a clean tree to start (`git status --porcelain` empty) and MUST leave it byte-identical (empty `git status --porcelain`) at the end. Revert every injected fault; never run mutation on a dirty tree.
- Do NOT edit specs (a spec might be wrong is a review finding, not an audit edit).
- Do NOT flag what's already in the worklist or already a confirmed lesson (both are shown above; don't duplicate).
- Do NOT skip `specs.js test`. The tests are the source of truth for "does the code match the spec."
- "No findings" is a valid and valuable outcome.

## Output

At the end, report:
- Specs audited, each with `specs.js test` pass/fail counts and its `AUDIT_CLEAN: true|false`.
- Precision gaps found (behavior + the missing assertion) → review ids.
- Mutation survivors (fault + behavior) → worklist ids.
- Work items added, review findings added, lessons distilled (with ids).
- "No findings" if every audited spec is `AUDIT_CLEAN`.

## Why this is mechanical

The Test field on each Behavior means audit doesn't interpret prose — it runs the test (Step 1), reads which fields the Test asserts (Step 2), and checks whether faults are caught (Step 3). A failing test, a missing assertion, and a surviving mutant are all deterministic signals; distilling them into lessons (Step 4) is what makes the loop compound instead of relearning the same gaps every cycle.
