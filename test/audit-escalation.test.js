// Unit tests for the orchestrator's bounded fix-verify escalation (item 6) and
// audit evidence report (item 7). Following orchestrator.test.js: the pure logic
// is copied verbatim from templates/claude/scripts/specd-loop.mjs, because that
// script has import-time side effects (PID acquisition, log rotation) that would
// fire under vitest.

import { describe, it, expect } from "vitest";

// ── Copied verbatim from specd-loop.mjs ──────────────────────────────────
function auditDispatchDecision(count, maxAttempts) {
  if (count <= maxAttempts) return "queue";
  if (count === maxAttempts + 1) return "escalate";
  return "skip";
}

function renderAuditReport(cycle, results, escalations, nowIso) {
  const lines = [`# specd audit report — cycle ${cycle}`, "", `_generated ${nowIso}_`, ""];
  for (const r of results) {
    if (!r) {
      lines.push(`## (spawn error)`, "");
      continue;
    }
    lines.push(`## ${r.name}`);
    if (r.error) {
      lines.push("", `- error: ${r.error}`, "");
      continue;
    }
    lines.push("", "| behavior | status | detail |", "| --- | --- | --- |");
    for (const b of r.results || []) {
      const status = b.pass ? "✓ pass" : "✗ fail";
      lines.push(
        `| ${b.behavior} (${b.title}) | ${status} | ${b.pass ? "" : (b.reason || "").replace(/\|/g, "\\|")} |`,
      );
    }
    lines.push("");
  }
  lines.push("## Escalations", "");
  if (!escalations.length) {
    lines.push("_none — no finding hit the fix-attempt ceiling this run._", "");
  } else {
    for (const e of escalations) {
      lines.push(
        `- ${e.spec} behavior ${e.behavior} (${e.title}): flagged ${e.count}× → escalated to review (stuck, needs human judgment)`,
      );
    }
    lines.push("");
  }
  return lines.join("\n") + "\n";
}
// ── end copied logic ─────────────────────────────────────────────────────

describe("auditDispatchDecision (bounded fix-verify, item 6)", () => {
  const maxAttempts = 3;

  it("queues for the full fix-attempt budget (N attempts)", () => {
    expect(auditDispatchDecision(1, maxAttempts)).toBe("queue");
    expect(auditDispatchDecision(2, maxAttempts)).toBe("queue");
    expect(auditDispatchDecision(3, maxAttempts)).toBe("queue");
  });

  it("escalates exactly once, one flag past the budget", () => {
    expect(auditDispatchDecision(4, maxAttempts)).toBe("escalate");
  });

  it("skips after escalation (already handed to review)", () => {
    expect(auditDispatchDecision(5, maxAttempts)).toBe("skip");
    expect(auditDispatchDecision(10, maxAttempts)).toBe("skip");
  });

  it("maxAttempts=1 gives one attempt then escalates", () => {
    expect(auditDispatchDecision(1, 1)).toBe("queue");
    expect(auditDispatchDecision(2, 1)).toBe("escalate");
    expect(auditDispatchDecision(3, 1)).toBe("skip");
  });

  it("never re-escalates: exactly one 'escalate' across a rising count", () => {
    const decisions = [1, 2, 3, 4, 5, 6].map((c) => auditDispatchDecision(c, maxAttempts));
    expect(decisions.filter((d) => d === "escalate")).toHaveLength(1);
  });
});

describe("renderAuditReport (evidence artifact, item 7)", () => {
  const results = [
    {
      name: "auth",
      allPass: false,
      results: [
        { behavior: 1, title: "login", pass: true, reason: null },
        { behavior: 2, title: "expiry", pass: false, reason: "exit 0 ≠ expected 1" },
      ],
    },
  ];

  it("renders a per-behavior table with pass/fail and reason", () => {
    const md = renderAuditReport(2, results, [], "2026-01-01T00:00:00.000Z");
    expect(md).toContain("# specd audit report — cycle 2");
    expect(md).toContain("_generated 2026-01-01T00:00:00.000Z_");
    expect(md).toContain("| 1 (login) | ✓ pass |  |");
    expect(md).toContain("| 2 (expiry) | ✗ fail | exit 0 ≠ expected 1 |");
    expect(md).toContain("_none — no finding hit the fix-attempt ceiling this run._");
  });

  it("lists escalations when present", () => {
    const md = renderAuditReport(
      3,
      results,
      [{ spec: "auth", behavior: 2, title: "expiry", count: 3 }],
      "2026-01-01T00:00:00.000Z",
    );
    expect(md).toContain("- auth behavior 2 (expiry): flagged 3× → escalated to review");
  });

  it("escapes pipe characters in a failure reason so the table isn't broken", () => {
    const withPipe = [
      {
        name: "x",
        allPass: false,
        results: [{ behavior: 1, title: "t", pass: false, reason: "got a|b expected a" }],
      },
    ];
    const md = renderAuditReport(1, withPipe, [], "2026-01-01T00:00:00.000Z");
    expect(md).toContain("got a\\|b expected a");
  });

  it("handles a spawn-error (null) result without throwing", () => {
    const md = renderAuditReport(1, [null], [], "2026-01-01T00:00:00.000Z");
    expect(md).toContain("## (spawn error)");
  });
});
