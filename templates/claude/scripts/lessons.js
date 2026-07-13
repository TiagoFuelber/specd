#!/usr/bin/env node
// lessons.js — deterministic bookkeeping for specd_lessons.json
// The compounding memory of the loop: distilled lessons from audit-found defects
// (surviving mutants, real code/spec disagreements). Confirmed lessons are injected
// into the worker prompt and the plan phase so the loop stops repeating mistakes.
//
// Verbs: add | list | confirm <id> | resolve <id> | validate
// All reads/writes go through here. JSON file is the source of truth. No prose.
//
// Lesson shape: { id, spec, text, evidence, status, created }
//   status: "unconfirmed" (audit's judgment call, awaits human) |
//           "confirmed"   (real gap — injected into future context) |
//           "resolved"    (retired; never injected)
//
// Mirrors worklist.js: lockfile, symlink-resistant atomic write + .bak, SPECD_IN_WORKER
// write-guard, control-char stripping on print, byte caps.

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, openSync, closeSync, unlinkSync, statSync, lstatSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { randomBytes } from "node:crypto";

function safeInt(str, fallback) {
  const n = parseInt(str, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const LESSONS = process.env.SPECD_LESSONS_PATH || resolve(process.cwd(), "specd_lessons.json");
const LOCKFILE = LESSONS + ".lock";
const LOCK_TIMEOUT_MS = safeInt(process.env.SPECD_LOCK_TIMEOUT_MS, 10_000);
const LOCK_STALE_MS = safeInt(process.env.SPECD_LOCK_STALE_MS, 30_000);
const TEXT_MAX_BYTES = safeInt(process.env.SPECD_LESSON_TEXT_MAX_BYTES, 4096);
const IN_WORKER = process.env.SPECD_IN_WORKER === "1";

const VALID_STATUS = new Set(["unconfirmed", "confirmed", "resolved"]);

// Workers (Claude sessions spawned by the orchestrator) MUST NOT mutate lessons.
// Distillation happens in the privileged audit session, never in a worker.
const WRITE_VERBS = new Set(["add", "confirm", "resolve"]);

function die(msg, code = 1) { process.stderr.write(`lessons: ${msg}\n`); process.exit(code); }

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
        // Stale check: prefer pid liveness when readable; fall back to mtime.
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
          catch (e) { process.stderr.write(`lessons: warning: could not remove stale lockfile (${e.message})\n`); }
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
  if (!existsSync(LESSONS)) return { lessons: [] };
  let data;
  try {
    data = JSON.parse(readFileSync(LESSONS, "utf-8"));
  } catch (e) {
    die(`lessons file corrupt at ${LESSONS}: ${e.message}. Restore from ${LESSONS}.bak`);
  }
  if (!data || !Array.isArray(data.lessons)) die(`lessons file malformed at ${LESSONS}: expected { "lessons": [...] }`);
  return data;
}

function save(state) {
  const tmp = LESSONS + ".tmp." + randomBytes(8).toString("hex");
  mkdirSync(dirname(LESSONS), { recursive: true });
  if (existsSync(LESSONS)) {
    const bak = LESSONS + ".bak";
    try {
      if (existsSync(bak) && lstatSync(bak).isSymbolicLink()) unlinkSync(bak);
    } catch {}
    try {
      const src = readFileSync(LESSONS);
      if (existsSync(bak)) unlinkSync(bak);
      const fd = openSync(bak, "wx");
      writeFileSync(fd, src);
      closeSync(fd);
    } catch (e) {
      process.stderr.write(`lessons: warning: could not refresh .bak: ${e.message}\n`);
    }
  }
  const fd = openSync(tmp, "wx");
  writeFileSync(fd, JSON.stringify(state, null, 2) + "\n");
  closeSync(fd);
  renameSync(tmp, LESSONS);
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
  if (!name) die("--spec must be non-empty");
  if (typeof name !== "string") die(`--spec must be a string, got ${typeof name}`);
  if (name.length > 64) die(`--spec name too long (${name.length} > 64)`);
  if (name.includes("/") || name.includes("\\")) die(`--spec cannot contain path separators: ${name}`);
  if (name.includes("..")) die(`--spec cannot contain ..: ${name}`);
  if (name.endsWith(".md")) die(`--spec is a spec name, not a filename — drop the .md: ${name}`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) die(`--spec must match [A-Za-z0-9][A-Za-z0-9._-]*: ${name}`);
}

// Global monotonic id: lessons are cross-cutting system memory, not a per-spec queue.
function nextId(state) {
  const nums = state.lessons.map(l => {
    const m = String(l.id).match(/^lesson-(\d+)$/);
    return m ? parseInt(m[1], 10) : 0;
  });
  return `lesson-${nums.length ? Math.max(...nums) + 1 : 1}`;
}

function findById(state, id) { return state.lessons.find(l => l.id === id); }

// Strip terminal control characters so attacker-influenced text can't manipulate
// the operator's terminal when printed by `list`.
function stripControl(s) {
  if (typeof s !== "string") return s;
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

// ─── Verbs ───────────────────────────────────────────────────────────────

const verbs = {
  add(args) {
    if (!args.spec) die("add requires --spec");
    validateSpecName(args.spec);
    if (!args.text) die("add requires --text");
    if (typeof args.text !== "string") die("--text must be a string value");
    if (args.text.length > TEXT_MAX_BYTES) die(`--text too long (${args.text.length} > ${TEXT_MAX_BYTES} bytes)`);
    const evidence = args.evidence === undefined ? "" : String(args.evidence);
    if (evidence.length > TEXT_MAX_BYTES) die(`--evidence too long (${evidence.length} > ${TEXT_MAX_BYTES} bytes)`);
    let status = args.status ? String(args.status) : "unconfirmed";
    if (!VALID_STATUS.has(status)) die(`--status must be one of ${[...VALID_STATUS].join("|")}: ${status}`);
    let id;
    withLock(() => {
      const state = load();
      // Idempotent: an identical (spec, text) lesson that isn't resolved is the same
      // lesson — return it instead of piling up duplicates (keeps the store from bloating
      // when the same defect resurfaces across audit cycles).
      const dup = state.lessons.find(l => l.spec === args.spec && l.text === args.text && l.status !== "resolved");
      if (dup) { id = dup.id; return; }
      id = nextId(state);
      state.lessons.push({
        id, spec: args.spec, text: args.text, evidence, status,
        created: new Date().toISOString(),
      });
      save(state);
    });
    process.stdout.write(id + "\n");
  },

  confirm(args) {
    const id = args._[0];
    if (!id) die("confirm requires an id");
    withLock(() => {
      const state = load();
      const l = findById(state, id);
      if (!l) die(`unknown id: ${id}`);
      l.status = "confirmed";
      save(state);
      process.stderr.write(`confirmed ${id}\n`);
    });
  },

  resolve(args) {
    const id = args._[0];
    if (!id) die("resolve requires an id");
    withLock(() => {
      const state = load();
      const l = findById(state, id);
      if (!l) { process.stderr.write(`resolve: ${id} not found (no-op)\n`); return; }
      l.status = "resolved";
      save(state);
      process.stderr.write(`resolved ${id}\n`);
    });
  },

  validate() {
    const state = load();
    const ids = new Set();
    const errors = [];
    for (const l of state.lessons) {
      if (ids.has(l.id)) errors.push(`duplicate id: ${l.id}`);
      ids.add(l.id);
      try { validateSpecName(l.spec); } catch (e) { errors.push(`${l.id}: ${e.message || e}`); }
      if (!l.text) errors.push(`${l.id}: empty text`);
      if (!VALID_STATUS.has(l.status)) errors.push(`${l.id}: invalid status ${l.status}`);
    }
    if (errors.length) { errors.forEach(e => process.stderr.write(e + "\n")); process.exit(1); }
    process.stderr.write(`ok: ${state.lessons.length} lessons, ${ids.size} unique ids\n`);
  },

  list(args) {
    const state = load();
    let items = state.lessons;
    if (args.spec) items = items.filter(l => l.spec === args.spec);
    if (args.status) {
      if (!VALID_STATUS.has(String(args.status))) die(`--status must be one of ${[...VALID_STATUS].join("|")}: ${args.status}`);
      items = items.filter(l => l.status === args.status);
    }
    if (args.json) {
      process.stdout.write(JSON.stringify(items) + "\n");
      return;
    }
    if (!items.length) { process.stderr.write("(no lessons)\n"); return; }
    const bySpec = {};
    for (const l of items) (bySpec[l.spec] ||= []).push(l);
    for (const spec of Object.keys(bySpec).sort()) {
      process.stdout.write(`\n${spec}:\n`);
      for (const l of bySpec[spec]) {
        const ev = l.evidence ? `  [${stripControl(l.evidence)}]` : "";
        process.stdout.write(`  [${l.id}] (${l.status}) ${stripControl(l.text)}${ev}\n`);
      }
    }
    process.stdout.write("\n");
  },
};

// ─── Dispatch ────────────────────────────────────────────────────────────

const [, , verb, ...rest] = process.argv;
if (!verb || !verbs[verb]) {
  process.stderr.write(`usage: lessons.js <add|list|confirm|resolve|validate> [args]\n`);
  process.exit(2);
}

// Workers (SPECD_IN_WORKER=1) must not mutate lessons. Read verbs are fine.
if (IN_WORKER && WRITE_VERBS.has(verb)) {
  die(`refusing ${verb} inside a worker session (SPECD_IN_WORKER=1). Only the privileged audit/plan session may mutate lessons.`);
}

verbs[verb](parseFlags(rest));
