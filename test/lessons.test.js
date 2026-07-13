// Engine tests for templates/claude/scripts/lessons.js (the shipped script).
// The compounding-memory store: audit distills defects into lessons; confirmed
// lessons are injected into worker + plan context.

import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const SCRIPT = resolve(__dirname, "..", "templates", "claude", "scripts", "lessons.js");

function freshDir() {
  const d = mkdtempSync(join(tmpdir(), "les-"));
  return {
    dir: d,
    path: join(d, "lessons.json"),
    cleanup: () => rmSync(d, { recursive: true, force: true }),
  };
}

function run(env, ...args) {
  return spawnSync("node", [SCRIPT, ...args], {
    encoding: "utf-8",
    env: { ...process.env, ...env },
  });
}

const load = (p) => JSON.parse(readFileSync(p, "utf-8"));

describe("lessons.js add", () => {
  it("assigns sequential global ids and defaults to unconfirmed", () => {
    const { path, cleanup } = freshDir();
    try {
      const env = { SPECD_LESSONS_PATH: path };
      expect(run(env, "add", "--spec", "auth", "--text", "a").stdout.trim()).toBe("lesson-1");
      expect(run(env, "add", "--spec", "billing", "--text", "b").stdout.trim()).toBe("lesson-2");
      const state = load(path);
      expect(state.lessons[0].status).toBe("unconfirmed");
      expect(state.lessons[0].created).toMatch(/^\d{4}-\d\d-\d\dT/);
    } finally {
      cleanup();
    }
  });

  it("is idempotent on (spec, text) for non-resolved lessons", () => {
    const { path, cleanup } = freshDir();
    try {
      const env = { SPECD_LESSONS_PATH: path };
      expect(run(env, "add", "--spec", "auth", "--text", "same").stdout.trim()).toBe("lesson-1");
      expect(run(env, "add", "--spec", "auth", "--text", "same").stdout.trim()).toBe("lesson-1");
      expect(load(path).lessons).toHaveLength(1);
    } finally {
      cleanup();
    }
  });

  it("accepts --status confirmed and --evidence", () => {
    const { path, cleanup } = freshDir();
    try {
      const env = { SPECD_LESSONS_PATH: path };
      run(
        env,
        "add",
        "--spec",
        "auth",
        "--text",
        "mutant survived",
        "--status",
        "confirmed",
        "--evidence",
        "src/a.js:42",
      );
      const l = load(path).lessons[0];
      expect(l.status).toBe("confirmed");
      expect(l.evidence).toBe("src/a.js:42");
    } finally {
      cleanup();
    }
  });

  it("rejects an invalid status", () => {
    const { path, cleanup } = freshDir();
    try {
      const r = run(
        { SPECD_LESSONS_PATH: path },
        "add",
        "--spec",
        "auth",
        "--text",
        "x",
        "--status",
        "bogus",
      );
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/--status must be one of/);
    } finally {
      cleanup();
    }
  });

  it("rejects a bad spec name", () => {
    const { path, cleanup } = freshDir();
    try {
      const r = run({ SPECD_LESSONS_PATH: path }, "add", "--spec", "../etc", "--text", "x");
      expect(r.status).not.toBe(0);
    } finally {
      cleanup();
    }
  });
});

describe("lessons.js confirm / resolve", () => {
  it("confirm sets status to confirmed", () => {
    const { path, cleanup } = freshDir();
    try {
      const env = { SPECD_LESSONS_PATH: path };
      run(env, "add", "--spec", "auth", "--text", "a");
      expect(run(env, "confirm", "lesson-1").status).toBe(0);
      expect(load(path).lessons[0].status).toBe("confirmed");
    } finally {
      cleanup();
    }
  });

  it("confirm on an unknown id errors", () => {
    const { path, cleanup } = freshDir();
    try {
      const r = run({ SPECD_LESSONS_PATH: path }, "confirm", "lesson-99");
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/unknown id/);
    } finally {
      cleanup();
    }
  });

  it("resolve retires a lesson (drops it from confirmed filter)", () => {
    const { path, cleanup } = freshDir();
    try {
      const env = { SPECD_LESSONS_PATH: path };
      run(env, "add", "--spec", "auth", "--text", "a", "--status", "confirmed");
      run(env, "resolve", "lesson-1");
      const out = run(env, "list", "--status", "confirmed", "--json").stdout.trim();
      expect(JSON.parse(out)).toHaveLength(0);
    } finally {
      cleanup();
    }
  });
});

describe("lessons.js list", () => {
  it("filters by spec and status and emits JSON", () => {
    const { path, cleanup } = freshDir();
    try {
      const env = { SPECD_LESSONS_PATH: path };
      run(env, "add", "--spec", "auth", "--text", "a", "--status", "confirmed");
      run(env, "add", "--spec", "auth", "--text", "b"); // unconfirmed
      run(env, "add", "--spec", "billing", "--text", "c", "--status", "confirmed");
      const authConfirmed = JSON.parse(
        run(env, "list", "--spec", "auth", "--status", "confirmed", "--json").stdout.trim(),
      );
      expect(authConfirmed).toHaveLength(1);
      expect(authConfirmed[0].text).toBe("a");
      const allConfirmed = JSON.parse(
        run(env, "list", "--status", "confirmed", "--json").stdout.trim(),
      );
      expect(allConfirmed).toHaveLength(2);
    } finally {
      cleanup();
    }
  });

  it("strips control characters from printed text", () => {
    const { path, cleanup } = freshDir();
    try {
      const env = { SPECD_LESSONS_PATH: path };
      // BEL (0x07) is a pure control char with no printable residue, so stripping
      // it joins the surrounding text — proves the terminal-manipulation bytes are gone.
      run(env, "add", "--spec", "auth", "--text", "before\x07after");
      const out = run(env, "list").stdout;
      expect(out).not.toContain("\x07");
      expect(out).toContain("beforeafter");
    } finally {
      cleanup();
    }
  });
});

describe("lessons.js worker guard", () => {
  it("refuses write verbs under SPECD_IN_WORKER=1", () => {
    const { path, cleanup } = freshDir();
    try {
      const env = { SPECD_LESSONS_PATH: path, SPECD_IN_WORKER: "1" };
      for (const verb of [
        ["add", "--spec", "auth", "--text", "x"],
        ["confirm", "lesson-1"],
        ["resolve", "lesson-1"],
      ]) {
        const r = run(env, ...verb);
        expect(r.status).not.toBe(0);
        expect(r.stderr).toMatch(/refusing .* worker session/);
      }
    } finally {
      cleanup();
    }
  });

  it("allows read verbs under SPECD_IN_WORKER=1", () => {
    const { path, cleanup } = freshDir();
    try {
      run(
        { SPECD_LESSONS_PATH: path },
        "add",
        "--spec",
        "auth",
        "--text",
        "a",
        "--status",
        "confirmed",
      );
      const r = run(
        { SPECD_LESSONS_PATH: path, SPECD_IN_WORKER: "1" },
        "list",
        "--status",
        "confirmed",
        "--json",
      );
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout.trim())).toHaveLength(1);
    } finally {
      cleanup();
    }
  });
});

describe("lessons.js validate", () => {
  it("passes on a well-formed store", () => {
    const { path, cleanup } = freshDir();
    try {
      const env = { SPECD_LESSONS_PATH: path };
      run(env, "add", "--spec", "auth", "--text", "a");
      expect(run(env, "validate").status).toBe(0);
    } finally {
      cleanup();
    }
  });
});
