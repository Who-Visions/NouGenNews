const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { publishSnapshot } = require("../muse-bridge");

test("ig_content_loop generates deduped reel packages and 24h/7d analytics ledger from live news_sync", async () => {
  const { runIgContentLoop } = await import("../../scripts/ig_content_loop.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nn-ig-loop-"));
  const stateFile = path.join(dir, "news_sync.json");
  const queueFile = path.join(dir, "ig_queue.json");
  const ledgerFile = path.join(dir, "ig_ledger.jsonl");

  try {
    await publishSnapshot(
      {
        stories: [{ id: "s1", title: "AI Agents Go Local", link: "https://nougen.ai/s1", source: "NouGen Wire" }],
        briefs: [{ id: "b1", title: "Morning Fleet Brief", body: "All 6 PLAN.md items verified live." }],
      },
      { stateFile },
    );

    const run1 = runIgContentLoop({ stateFile, queueFile, ledgerFile, limit: 5 });
    assert.equal(run1.ok, true);
    assert.equal(run1.added, 2);
    assert.equal(run1.totalQueued, 2);

    const queue = JSON.parse(fs.readFileSync(queueFile, "utf8"));
    assert.equal(queue.items.length, 2);
    assert.equal(queue.items[0].beats.length, 3);
    assert.ok(queue.items[0].analyticsCheckpoints["24h"]);
    assert.ok(queue.items[0].analyticsCheckpoints["7d"]);

    const ledgerLines = fs.readFileSync(ledgerFile, "utf8").trim().split("\n");
    assert.equal(ledgerLines.length, 2);

    // Second run must dedup cleanly
    const run2 = runIgContentLoop({ stateFile, queueFile, ledgerFile, limit: 5 });
    assert.equal(run2.added, 0);
    assert.equal(run2.totalQueued, 2);

    // Check 24h/7d checkpoint evaluator
    const { readIgQueue, dueCheckpoints } = await import("../../scripts/ig_content_loop.mjs");
    const q = readIgQueue({ queueFile });
    assert.equal(q.count, 2);
    const dueNow = dueCheckpoints({ ledgerFile, nowMs: Date.now() });
    assert.equal(dueNow.dueCount, 0);
    const due25h = dueCheckpoints({ ledgerFile, nowMs: Date.now() + 25 * 3600 * 1000 });
    assert.equal(due25h.dueCount, 2);
    assert.equal(due25h.due[0].window, "24h");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
