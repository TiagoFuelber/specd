#!/usr/bin/env node
// decisions.js — deterministic bookkeeping for specd_decisions.json
// The cross-spec architectural memory (ADR-style, AD-NNN). plan.md consults it
// before drafting a spec and must conform or supersede — so two specs can't
// quietly contradict each other's architecture.
//
// Unlike the worklist/lessons state, this ledger is COMMITTED project knowledge:
// it travels with the repo, it is not gitignored.
//
// Verbs: add | list | supersede <id> | validate
// All reads/writes go through here. JSON file is the source of truth. No prose.
//
// Decision shape: { id, title, context, decision, spec, status, superseded_by, created }
//   status: "active" | "superseded"
//
// Mirrors worklist.js / lessons.js hardening: lockfile, symlink-resistant atomic
// write + .bak, SPECD_IN_WORKER write-guard, control-char stripping on print, byte caps.

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, openSync, closeSync, unlinkSync, statSync, lstatSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { randomBytes } from "node:crypto";

function safeInt(str, fallback) {
  const n = parseInt(str, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const DECISIONS = process.env.SPECD_DECISIONS_PATH || resolve(process.cwd(), "specd_decisions.json");
const LOCKFILE = DECISIONS + ".lock";
const LOCK_TIMEOUT_MS = safeInt(process.env.SPECD_LOCK_TIMEOUT_MS, 10_000);
const LOCK_STALE_MS = safeInt(process.env.SPECD_LOCK_STALE_MS, 30_000);
const TEXT_MAX_BYTES = safeInt(process.env.SPECD_DECISION_TEXT_MAX_BYTES, 8192);
const IN_WORKER = process.env.SPECD_IN_WORKER === "1";

const VALID_STATUS = new Set(["active", "superseded"]);

// Workers (Claude sessions spawned by the orchestrator) MUST NOT mutate decisions.
// Architectural decisions are made in the privileged plan session, never in a worker.
const WRITE_VERBS = new Set(["add", "supersede"]);

function die(msg, code = 1) { process.stderr.write(`decisions: ${msg}\n`); process.exit(code); }

function acquireLock() {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  mkdirSync(dirname(LOCKFILE), { recursive: true });
  while (Date.now() < deadline) {
    try {
      const fd = openSync(LOCKFILE, "wx");
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try {
        let stale = false;
        try {
          const heldPid = parseInt(readFileSync(LOCKFILE, "utf-8").trim(), 10);
          if (heldPid && heldPid !== process.pid) {
            try { process.kill(heldPid, 0); } catch (e2) { if (e2.code === "ESRCH") stale = true; }
          }
        } catch {}
        if (!stale) {
          const age = Date.now() - statSync(LOCKFILE).mtimeMs;
          if (age > LOCK_STALE_MS) stale = true;
        }
        if (stale) {
          try { unlinkSync(LOCKFILE); }
          catch (e) { process.stderr.write(`decisions: warning: could not remove stale lockfile (${e.message})\n`); }
          continue;
        }
      } catch {}
      const buf = new SharedArrayBuffer(4);
      Atomics.wait(new Int32Array(buf), 0, 0, 50);
    }
  }
  die(`could not acquire lock ${LOCKFILE} within ${LOCK_TIMEOUT_MS}ms`);
}

function releaseLock() { try { unlinkSync(LOCKFILE); } catch {} }

function withLock(fn) { acquireLock(); try { return fn(); } finally { releaseLock(); } }

function load() {
  if (!existsSync(DECISIONS)) return { decisions: [] };
  let data;
  try {
    data = JSON.parse(readFileSync(DECISIONS, "utf-8"));
  } catch (e) {
    die(`decisions file corrupt at ${DECISIONS}: ${e.message}. Restore from ${DECISIONS}.bak`);
  }
  if (!data || !Array.isArray(data.decisions)) die(`decisions file malformed at ${DECISIONS}: expected { "decisions": [...] }`);
  return data;
}

function save(state) {
  const tmp = DECISIONS + ".tmp." + randomBytes(8).toString("hex");
  mkdirSync(dirname(DECISIONS), { recursive: true });
  if (existsSync(DECISIONS)) {
    const bak = DECISIONS + ".bak";
    try {
      if (existsSync(bak) && lstatSync(bak).isSymbolicLink()) unlinkSync(bak);
    } catch {}
    try {
      const src = readFileSync(DECISIONS);
      if (existsSync(bak)) unlinkSync(bak);
      const fd = openSync(bak, "wx");
      writeFileSync(fd, src);
      closeSync(fd);
    } catch (e) {
      process.stderr.write(`decisions: warning: could not refresh .bak: ${e.message}\n`);
    }
  }
  const fd = openSync(tmp, "wx");
  writeFileSync(fd, JSON.stringify(state, null, 2) + "\n");
  closeSync(fd);
  renameSync(tmp, DECISIONS);
}

function parseFlags(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) { out[k] = true; }
      else { out[k] = v; i++; }
    } else { out._.push(a); }
  }
  return out;
}

function validateSpecName(name) {
  if (typeof name !== "string") die(`--spec must be a string, got ${typeof name}`);
  if (name.length > 64) die(`--spec name too long (${name.length} > 64)`);
  if (name.includes("/") || name.includes("\\")) die(`--spec cannot contain path separators: ${name}`);
  if (name.includes("..")) die(`--spec cannot contain ..: ${name}`);
  if (name.endsWith(".md")) die(`--spec is a spec name, not a filename — drop the .md: ${name}`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) die(`--spec must match [A-Za-z0-9][A-Za-z0-9._-]*: ${name}`);
}

const AD_RE = /^AD-\d+$/;

function nextId(state) {
  const nums = state.decisions.map(d => {
    const m = String(d.id).match(/^AD-(\d+)$/);
    return m ? parseInt(m[1], 10) : 0;
  });
  return `AD-${nums.length ? Math.max(...nums) + 1 : 1}`;
}

function findById(state, id) { return state.decisions.find(d => d.id === id); }

function stripControl(s) {
  if (typeof s !== "string") return s;
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

// ─── Verbs ───────────────────────────────────────────────────────────────

const verbs = {
  add(args) {
    if (!args.title) die("add requires --title");
    if (typeof args.title !== "string") die("--title must be a string value");
    if (!args.decision) die("add requires --decision (the ruling itself)");
    if (typeof args.decision !== "string") die("--decision must be a string value");
    if (args.title.length > TEXT_MAX_BYTES || args.decision.length > TEXT_MAX_BYTES) die(`--title/--decision too long (> ${TEXT_MAX_BYTES} bytes)`);
    const context = args.context === undefined ? "" : String(args.context);
    const spec = args.spec === undefined ? null : String(args.spec);
    if (spec !== null) validateSpecName(spec);
    // --supersedes accepts a comma-separated list of existing AD ids to retire.
    const supersedes = args.supersedes
      ? String(args.supersedes).split(",").map(s => s.trim()).filter(Boolean)
      : [];
    for (const s of supersedes) {
      if (!AD_RE.test(s)) die(`--supersedes expects AD-<n> ids: ${s}`);
    }
    let id;
    withLock(() => {
      const state = load();
      for (const s of supersedes) {
        if (!findById(state, s)) die(`--supersedes references unknown decision: ${s}`);
      }
      id = nextId(state);
      state.decisions.push({
        id, title: args.title, context, decision: args.decision, spec,
        status: "active", superseded_by: null,
        created: new Date().toISOString(),
      });
      for (const s of supersedes) {
        const old = findById(state, s);
        old.status = "superseded";
        old.superseded_by = id;
      }
      save(state);
    });
    process.stdout.write(id + "\n");
  },

  supersede(args) {
    const id = args._[0];
    if (!id) die("supersede requires an id (the decision being retired)");
    if (!args.by) die("supersede requires --by <AD-id> (the decision replacing it)");
    if (!AD_RE.test(String(args.by))) die(`--by expects an AD-<n> id: ${args.by}`);
    withLock(() => {
      const state = load();
      const old = findById(state, id);
      if (!old) die(`unknown id: ${id}`);
      const by = findById(state, String(args.by));
      if (!by) die(`--by references unknown decision: ${args.by}`);
      if (id === String(args.by)) die(`a decision cannot supersede itself: ${id}`);
      old.status = "superseded";
      old.superseded_by = String(args.by);
      save(state);
      process.stderr.write(`superseded ${id} by ${args.by}\n`);
    });
  },

  validate() {
    const state = load();
    const ids = new Set();
    const errors = [];
    for (const d of state.decisions) {
      if (!AD_RE.test(String(d.id))) errors.push(`bad id (expected AD-<n>): ${d.id}`);
      if (ids.has(d.id)) errors.push(`duplicate id: ${d.id}`);
      ids.add(d.id);
      if (!d.title) errors.push(`${d.id}: empty title`);
      if (!d.decision) errors.push(`${d.id}: empty decision`);
      if (!VALID_STATUS.has(d.status)) errors.push(`${d.id}: invalid status ${d.status}`);
      if (d.status === "superseded" && !d.superseded_by) errors.push(`${d.id}: superseded but no superseded_by`);
      if (d.superseded_by && !ids.has(d.superseded_by) && !state.decisions.find(x => x.id === d.superseded_by)) {
        errors.push(`${d.id}: superseded_by references unknown decision ${d.superseded_by}`);
      }
    }
    if (errors.length) { errors.forEach(e => process.stderr.write(e + "\n")); process.exit(1); }
    process.stderr.write(`ok: ${state.decisions.length} decisions, ${ids.size} unique ids\n`);
  },

  list(args) {
    const state = load();
    let items = state.decisions;
    if (args.spec) items = items.filter(d => d.spec === args.spec);
    if (args.status) {
      if (!VALID_STATUS.has(String(args.status))) die(`--status must be one of ${[...VALID_STATUS].join("|")}: ${args.status}`);
      items = items.filter(d => d.status === args.status);
    }
    if (args.json) {
      process.stdout.write(JSON.stringify(items) + "\n");
      return;
    }
    if (!items.length) { process.stderr.write("(no decisions)\n"); return; }
    for (const d of items) {
      const sup = d.status === "superseded" ? ` — SUPERSEDED by ${d.superseded_by}` : "";
      const sp = d.spec ? ` [${stripControl(d.spec)}]` : "";
      process.stdout.write(`\n${d.id}${sp} (${d.status})${sup}\n  ${stripControl(d.title)}\n  ${stripControl(d.decision)}\n`);
    }
    process.stdout.write("\n");
  },
};

// ─── Dispatch ────────────────────────────────────────────────────────────

const [, , verb, ...rest] = process.argv;
if (!verb || !verbs[verb]) {
  process.stderr.write(`usage: decisions.js <add|list|supersede|validate> [args]\n`);
  process.exit(2);
}

// Workers (SPECD_IN_WORKER=1) must not mutate decisions. Read verbs are fine.
if (IN_WORKER && WRITE_VERBS.has(verb)) {
  die(`refusing ${verb} inside a worker session (SPECD_IN_WORKER=1). Only the privileged plan session may record decisions.`);
}

verbs[verb](parseFlags(rest));
