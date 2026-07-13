// Engine tests for templates/claude/scripts/decisions.js (the shipped script).
// The cross-spec architectural memory (AD-NNN): plan.md conforms or supersedes.

import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const SCRIPT = resolve(__dirname, "..", "templates", "claude", "scripts", "decisions.js");

function freshDir() {
  const d = mkdtempSync(join(tmpdir(), "dec-"));
  return {
    dir: d,
    path: join(d, "decisions.json"),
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

describe("decisions.js add", () => {
  it("assigns sequential AD-N ids, defaults to active", () => {
    const { path, cleanup } = freshDir();
    try {
      const env = { SPECD_DECISIONS_PATH: path };
      expect(run(env, "add", "--title", "t1", "--decision", "d1").stdout.trim()).toBe("AD-1");
      expect(run(env, "add", "--title", "t2", "--decision", "d2").stdout.trim()).toBe("AD-2");
      const state = load(path);
      expect(state.decisions[0].status).toBe("active");
      expect(state.decisions[0].superseded_by).toBe(null);
      expect(state.decisions[0].created).toMatch(/^\d{4}-\d\d-\d\dT/);
    } finally {
      cleanup();
    }
  });

  it("requires --title and --decision", () => {
    const { path, cleanup } = freshDir();
    try {
      expect(run({ SPECD_DECISIONS_PATH: path }, "add", "--title", "only").status).not.toBe(0);
      expect(run({ SPECD_DECISIONS_PATH: path }, "add", "--decision", "only").status).not.toBe(0);
    } finally {
      cleanup();
    }
  });

  it("--supersedes marks the old decision superseded atomically", () => {
    const { path, cleanup } = freshDir();
    try {
      const env = { SPECD_DECISIONS_PATH: path };
      run(env, "add", "--title", "old", "--decision", "7 day expiry", "--spec", "auth");
      const newId = run(
        env,
        "add",
        "--title",
        "new",
        "--decision",
        "24h expiry",
        "--spec",
        "auth",
        "--supersedes",
        "AD-1",
      ).stdout.trim();
      expect(newId).toBe("AD-2");
      const state = load(path);
      const old = state.decisions.find((d) => d.id === "AD-1");
      expect(old.status).toBe("superseded");
      expect(old.superseded_by).toBe("AD-2");
    } finally {
      cleanup();
    }
  });

  it("rejects --supersedes referencing an unknown decision", () => {
    const { path, cleanup } = freshDir();
    try {
      const r = run(
        { SPECD_DECISIONS_PATH: path },
        "add",
        "--title",
        "t",
        "--decision",
        "d",
        "--supersedes",
        "AD-9",
      );
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/unknown decision/);
    } finally {
      cleanup();
    }
  });
});

describe("decisions.js supersede / list", () => {
  it("standalone supersede sets status + superseded_by", () => {
    const { path, cleanup } = freshDir();
    try {
      const env = { SPECD_DECISIONS_PATH: path };
      run(env, "add", "--title", "a", "--decision", "da");
      run(env, "add", "--title", "b", "--decision", "db");
      expect(run(env, "supersede", "AD-1", "--by", "AD-2").status).toBe(0);
      const old = load(path).decisions.find((d) => d.id === "AD-1");
      expect(old.status).toBe("superseded");
      expect(old.superseded_by).toBe("AD-2");
    } finally {
      cleanup();
    }
  });

  it("refuses self-supersede", () => {
    const { path, cleanup } = freshDir();
    try {
      const env = { SPECD_DECISIONS_PATH: path };
      run(env, "add", "--title", "a", "--decision", "da");
      const r = run(env, "supersede", "AD-1", "--by", "AD-1");
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/cannot supersede itself/);
    } finally {
      cleanup();
    }
  });

  it("list --status active --json excludes superseded", () => {
    const { path, cleanup } = freshDir();
    try {
      const env = { SPECD_DECISIONS_PATH: path };
      run(env, "add", "--title", "a", "--decision", "da");
      run(env, "add", "--title", "b", "--decision", "db", "--supersedes", "AD-1");
      const active = JSON.parse(run(env, "list", "--status", "active", "--json").stdout.trim());
      expect(active.map((d) => d.id)).toEqual(["AD-2"]);
    } finally {
      cleanup();
    }
  });

  it("list --spec filters by spec", () => {
    const { path, cleanup } = freshDir();
    try {
      const env = { SPECD_DECISIONS_PATH: path };
      run(env, "add", "--title", "a", "--decision", "da", "--spec", "auth");
      run(env, "add", "--title", "b", "--decision", "db", "--spec", "billing");
      const auth = JSON.parse(run(env, "list", "--spec", "auth", "--json").stdout.trim());
      expect(auth).toHaveLength(1);
      expect(auth[0].title).toBe("a");
    } finally {
      cleanup();
    }
  });
});

describe("decisions.js worker guard", () => {
  it("refuses write verbs under SPECD_IN_WORKER=1", () => {
    const { path, cleanup } = freshDir();
    try {
      const env = { SPECD_DECISIONS_PATH: path, SPECD_IN_WORKER: "1" };
      expect(run(env, "add", "--title", "t", "--decision", "d").status).not.toBe(0);
      expect(run(env, "supersede", "AD-1", "--by", "AD-2").status).not.toBe(0);
      expect(run(env, "add", "--title", "t", "--decision", "d").stderr).toMatch(
        /refusing .* worker session/,
      );
    } finally {
      cleanup();
    }
  });

  it("allows read verbs under SPECD_IN_WORKER=1", () => {
    const { path, cleanup } = freshDir();
    try {
      run({ SPECD_DECISIONS_PATH: path }, "add", "--title", "t", "--decision", "d");
      const r = run(
        { SPECD_DECISIONS_PATH: path, SPECD_IN_WORKER: "1" },
        "list",
        "--status",
        "active",
        "--json",
      );
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout.trim())).toHaveLength(1);
    } finally {
      cleanup();
    }
  });
});

describe("decisions.js validate", () => {
  it("passes on a well-formed ledger", () => {
    const { path, cleanup } = freshDir();
    try {
      const env = { SPECD_DECISIONS_PATH: path };
      run(env, "add", "--title", "a", "--decision", "da");
      run(env, "add", "--title", "b", "--decision", "db", "--supersedes", "AD-1");
      expect(run(env, "validate").status).toBe(0);
    } finally {
      cleanup();
    }
  });
});
