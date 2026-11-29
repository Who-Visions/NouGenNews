// Adapter: live story -> ig_content_loop reel package -> post.json -> slide PNGs + caption on disk.
// Wraps scripts/ig_content_loop.mjs (buildReelPackage) without changing it. Never publishes anything.
// Renderer: Pillow script at NOUGEN_IG_RENDERER (default ~/.nougen/ig_loop/make_carousel.py),
// run with NOUGEN_IG_PYTHON (default ~/.nougen/venvs/lipscore/bin/python).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { buildReelPackage } from "./ig_content_loop.mjs";

const require = createRequire(import.meta.url);
const HOME = os.homedir();
export const ONE_NUMBER = "shares_per_post";

function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 48).replace(/^-+|-+$/g, "") || "post";
}

function sentences(text) {
  return String(text || "").split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean);
}

export function toPostJson(pkg, story = {}) {
  const facts = sentences(story.body || story.summary || "").slice(0, 3);
  const slides = [{ head: pkg.title, body: "", size: 88 }];
  facts.forEach((f, i) => slides.push({ head: i === 0 ? "What happened" : "Why it matters", body: f }));
  slides.push({
    head: "Follow for the daily signal.",
    body: `Source: ${pkg.source}${pkg.link ? ` (${pkg.link})` : ""}`,
  });
  return {
    status: "DRY RUN - not published",
    package_id: pkg.id,
    source: pkg.link,
    one_number: ONE_NUMBER,
    slides,
    caption: pkg.caption,
  };
}

export function runAdapter(opts = {}) {
  let story = opts.story;
  if (!story && opts.storyFile) story = JSON.parse(fs.readFileSync(opts.storyFile, "utf8"));
  if (!story) {
    const snap = require("../electron/muse-bridge.js").readSnapshot({ stateFile: opts.stateFile });
    story = (snap.stories || [])[0];
  }
  if (!story || !story.title) throw new Error("no story: pass --story <file> or sync news_sync.json first");

  const pkg = buildReelPackage(story, "story");
  const post = toPostJson(pkg, story);
  const day = new Date().toISOString().slice(0, 10);
  const outDir = opts.outDir || path.join(HOME, ".nougen", "ig_loop", `${day}_${slug(pkg.title)}`);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "reel_package.json"), JSON.stringify(pkg, null, 2));
  fs.writeFileSync(path.join(outDir, "post.json"), JSON.stringify(post, null, 2));

  let rendered = false;
  if (opts.render !== false) {
    const py = process.env.NOUGEN_IG_PYTHON || path.join(HOME, ".nougen", "venvs", "lipscore", "bin", "python");
    const renderer = process.env.NOUGEN_IG_RENDERER || path.join(HOME, ".nougen", "ig_loop", "make_carousel.py");
    const r = spawnSync(py, [renderer, outDir], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`render failed: ${r.stderr || r.error}`);
    rendered = true;
  }

  const ledgerFile = opts.ledgerFile || process.env.NOUGEN_IG_LEDGER_FILE || path.join(HOME, ".nougen", "muse", "ig_analytics_ledger.jsonl");
  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  fs.appendFileSync(ledgerFile, JSON.stringify({
    id: pkg.id,
    kind: "carousel",
    title: pkg.title,
    postDir: outDir,
    queuedAt: pkg.createdAt,
    checkpoints: pkg.analyticsCheckpoints,
    one_number: ONE_NUMBER,
    metrics_24h: { shares: null },
    metrics_7d: { shares: null },
    published: false,
  }) + "\n");

  return { ok: true, outDir, slides: post.slides.length, rendered, ledgerFile };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const i = process.argv.indexOf("--story");
  console.log(JSON.stringify(runAdapter({ storyFile: i > 0 ? process.argv[i + 1] : undefined }), null, 2));
}
