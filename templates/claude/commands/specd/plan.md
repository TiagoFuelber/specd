---
description: Draft or update a spec, decompose it into work items, and queue them only when the user approves.
argument-hint: [spec-name]
---

# Existing specs

!`node .claude/scripts/specs.js list 2>&1`

# Existing items for this spec (if any)

!`if [ -n "$1" ]; then node .claude/scripts/worklist.js list --spec "$1" 2>&1; else echo "(no spec name passed; we will discuss what to plan)"; fi`

# Confirmed lessons from past audits (respect these when drafting)

!`if [ -n "$1" ]; then node .claude/scripts/lessons.js list --spec "$1" --status confirmed 2>&1 | head -40; else node .claude/scripts/lessons.js list --status confirmed 2>&1 | head -40; fi`

# Architectural decisions in force (conform or supersede — never silently contradict)

!`node .claude/scripts/decisions.js list --status active 2>&1 | head -60`

# Instructions to the agent

You are running the **plan** phase of the spec-driven loop. The system has a strict spec format and deterministic validators that gate every step. Trust the validators; they are the spec for what "good" means.

## Spec format (strict — enforced by `specs.js validate`)

```
# <spec-name>

## Overview
<one paragraph: user, feature, why>

## Specification

### Behavior 1 — <short title>

**Description:** <one sentence — WHAT, not HOW; ≤ 280 chars>

**Test:**
- run: \`<shell command>\`
- stdin: <optional input>
- stdout: \`<exact match>\` OR stdout_contains: \`<substring>\`
- stderr: \`<exact>\` OR stderr_contains: \`<substring>\`
- exit: <integer>

**Example:** <optional human-readable I/O>

### Behavior 2 — ...
### Behavior 3 — ...

## Constraints (optional)
<language, libraries, patterns — HOW only>
```

## Workflow

1. **Understand.** Ask clarifying questions until the feature, user, and edge cases are clear. Do not write anything yet.

   **Conform to architecture first.** Read the **architectural decisions in force** shown above. Your spec MUST either *conform* to every active `AD-NNN`, or explicitly *supersede* one — never write a spec that silently contradicts an active decision (that's how two specs quietly diverge). If this feature requires overturning an active decision, raise it with the user; on approval, retire the old one when you record the new (`decisions.js add --supersedes AD-k` or `decisions.js supersede AD-k --by AD-n`).

2. **Draft the spec.** Create or update `specs/<spec-name>.md` using the format above. Behaviors must be discrete and individually testable. Honor the **confirmed lessons** shown above — if a past audit learned that a behavior needs a precise assertion (e.g. exact `stdout`, not just `exit`), write that Test tightly from the start instead of re-earning the lesson.

   **Test-authoring contract (non-negotiable).** Each Behavior's `Test:` derives from the *acceptance criterion* — the outcome the Description promises — never from how the code happens to be implemented. Assert the value the user cares about (exact `stdout`, the meaningful `exit`), not an incidental artifact. The runner decides pass/fail; a Test is never weakened, loosened, or deleted to make code go green. If a Test can't be satisfied, the code is wrong or the spec is — fix one, don't dilute the other.

3. **Validate structurally:**
   `node .claude/scripts/specs.js validate <spec-name>`
   - If errors: fix them and run again. Do not proceed until validate exits 0.

4. **Validate content (LLM-as-judge):**
   `node .claude/scripts/specs.js review <spec-name>`
   - This dispatches a fresh reviewer agent with a fixed rubric. If verdict is `needs_revision`, show the issues to the user, fix, and re-run. Do not proceed until verdict is `pass`.

5. **Propose decomposition.** In your reply, list the work items you'd queue (text only, no script calls yet). Each item should target one behavior or a foundational step. Format: `[N] <text> (blocked-by: ...)`.

6. **Iterate with the user.** Adjust items, ordering, granularity.

7. **On explicit approval** — only then — call `worklist.js add` for each item, in dependency order:
   ```
   node .claude/scripts/worklist.js add --spec <spec-name> --text "<task>" [--blocked-by id,id]
   ```
   Print each returned id back to the user.

8. **Record any architectural decision.** If planning settled a cross-spec choice (a structural pattern, a data-shape contract, a boundary rule other specs must respect), record it so the next spec inherits it:
   ```
   node .claude/scripts/decisions.js add --title "<short>" --decision "<the ruling>" [--context "<why>"] [--spec <name>] [--supersedes AD-k]
   ```
   Print the returned `AD-NNN`.

## Hard rules

- Do NOT call `worklist.js add` until the user explicitly approves the decomposition.
- Do NOT proceed past steps 3 or 4 with a failing validator/reviewer.
- Do NOT edit `specd_work_list.json`, `specd_review.json`, or `specd_decisions.json` directly — always go through the scripts.
- Do NOT write a spec that contradicts an active `AD-NNN` without superseding it first.
- Do NOT weaken a Behavior's `Test:` to make implementation easier — the Test encodes the acceptance criterion, not the code.
- The decisions ledger is committed JSON: two branches can each mint the same `AD-N`. If a merge produces duplicate ids, run `decisions.js validate` and renumber the newer one before pushing.
- Do NOT bypass the validator by writing "TODO: add Test" in a behavior. Every behavior must have a runnable test, or it's not a behavior in this spec — it's an item for a later spec.

## Why this is strict

The Test field on each behavior makes audit deterministic: `specs.js test <name>` literally runs each Test and reports pass/fail per behavior. That replaces fuzzy "does the code match the spec" with executable contract enforcement. Skimping on Test fields hollows out the whole loop.
