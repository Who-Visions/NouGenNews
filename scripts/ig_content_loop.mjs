// Faceless AI Instagram content loop generator for Phoebus (NouGenNews -> IG Reel/Carousel queue + 24h/7d analytics ledger).
// Reads live synced stories & briefs from electron/muse-bridge.js (~/.nougen/muse/news_sync.json),
// builds structured faceless script packages (hook, beats, visual prompts, caption, CTA),
// and records 24h/7d Trckr-style analytics checkpoints.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const museBridge = require("../electron/muse-bridge.js");

const DEFAULT_QUEUE_FILE = path.join(os.homedir(), ".nougen", "muse", "ig_content_queue.json");
const DEFAULT_LEDGER_FILE = path.join(os.homedir(), ".nougen", "muse", "ig_analytics_ledger.jsonl");

export function buildReelPackage(item, kind = "story") {
  const id = String(item.id || item.link || item.title || "").trim();
  const title = String(item.title || "Untitled").trim();
  const body = String(item.body || item.desc || "").trim();
  const now = Date.now();
  const hook = kind === "brief"
    ? `Breaking brief: ${title}`
    : `${title} — here is what actually matters.`;
  const beats = [
    { sec: "0-3s", visual: "Dark obsidian kinetic headline card with NouGen gold accent", voiceover: hook },
    { sec: "3-18s", visual: "B-roll / constellation motion overlay with 3 key facts", voiceover: body ? body.slice(0, 260) : `Source report from ${item.source || "NouGen Wire"}: ${title}.` },
    { sec: "18-25s", visual: "Clean NouGenNews end-card with save/follow prompt", voiceover: "Save this for later and follow for the daily signal." },
  ];
  return {
    id: `${kind}:${id}`,
    kind,
    title,
    source: String(item.source || "NouGenNews"),
    link: String(item.link || ""),
    hook,
    beats,
    caption: `${hook}\n\n${body ? body.slice(0, 220) + "\n\n" : ""}#NouGenNews #AI #DailySignal`,
    status: "queued",
    createdAt: now,
    analyticsCheckpoints: {
      "24h": new Date(now + 24 * 3600 * 1000).toISOString(),
      "7d": new Date(now + 7 * 24 * 3600 * 1000).toISOString(),
    },
  };
}

export function runIgContentLoop(opts = {}) {
  const snap = museBridge.readSnapshot({ stateFile: opts.stateFile });
  const queueFile = opts.queueFile || process.env.NOUGEN_IG_QUEUE_FILE || DEFAULT_QUEUE_FILE;
  const ledgerFile = opts.ledgerFile || process.env.NOUGEN_IG_LEDGER_FILE || DEFAULT_LEDGER_FILE;
  const limit = Math.max(1, Math.min(Number(opts.limit) || 5, 25));

  let existing = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(queueFile, "utf8"));
    if (Array.isArray(parsed.items)) existing = parsed.items;
  } catch (_) {
    existing = [];
  }
  const seen = new Set(existing.map((x) => x.id));
  const added = [];

  for (const b of (snap.briefs || []).slice(0, limit)) {
    const pkg = buildReelPackage(b, "brief");
    if (!seen.has(pkg.id)) {
      seen.add(pkg.id);
      added.push(pkg);
    }
  }
  for (const s of (snap.stories || []).slice(0, limit)) {
    const pkg = buildReelPackage(s, "story");
    if (!seen.has(pkg.id)) {
      seen.add(pkg.id);
      added.push(pkg);
    }
  }

  const combined = [...added, ...existing].slice(0, 100);
  fs.mkdirSync(path.dirname(queueFile), { recursive: true });
  const tmp = `${queueFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: Date.now(), count: combined.length, items: combined }, null, 2), "utf8");
  fs.renameSync(tmp, queueFile);

  if (added.length) {
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
    const lines = added.map((p) => JSON.stringify({
      id: p.id,
      kind: p.kind,
      title: p.title,
      queuedAt: p.createdAt,
      checkpoints: p.analyticsCheckpoints,
      metrics_24h: null,
      metrics_7d: null,
    }));
    fs.appendFileSync(ledgerFile, lines.join("\n") + "\n", "utf8");
  }

  return { ok: true, queueFile, ledgerFile, added: added.length, totalQueued: combined.length };
}

export function readIgQueue(opts = {}) {
  const queueFile = opts.queueFile || process.env.NOUGEN_IG_QUEUE_FILE || DEFAULT_QUEUE_FILE;
  try {
    const parsed = JSON.parse(fs.readFileSync(queueFile, "utf8"));
    return {
      ok: true,
      exists: true,
      queueFile,
      updatedAt: Number(parsed.updatedAt) || 0,
      count: Array.isArray(parsed.items) ? parsed.items.length : 0,
      items: Array.isArray(parsed.items) ? parsed.items : [],
    };
  } catch (_) {
    return { ok: true, exists: false, queueFile, updatedAt: 0, count: 0, items: [] };
  }
}

export function dueCheckpoints(opts = {}) {
  const ledgerFile = opts.ledgerFile || process.env.NOUGEN_IG_LEDGER_FILE || DEFAULT_LEDGER_FILE;
  const now = Number(opts.nowMs) || Date.now();
  const due = [];
  try {
    const lines = fs.readFileSync(ledgerFile, "utf8").split("\n").filter(Boolean);
    for (const line of lines) {
      const row = JSON.parse(line);
      const cp = row.checkpoints || {};
      if (!row.metrics_24h && cp["24h"] && Date.parse(cp["24h"]) <= now) {
        due.push({ id: row.id, title: row.title, window: "24h", dueAt: cp["24h"] });
      }
      if (!row.metrics_7d && cp["7d"] && Date.parse(cp["7d"]) <= now) {
        due.push({ id: row.id, title: row.title, window: "7d", dueAt: cp["7d"] });
      }
    }
  } catch (_) {
    // No ledger yet
  }
  return { ok: true, dueCount: due.length, due };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(JSON.stringify(runIgContentLoop(), null, 2));
}
