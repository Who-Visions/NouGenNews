const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

test("ig_carousel_adapter turns a story into post.json + reel package + shares ledger line, no publish", async () => {
  const { runAdapter, toPostJson, ONE_NUMBER } = await import("../../scripts/ig_carousel_adapter.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nn-ig-adapter-"));
  try {
    const story = { id: "s1", title: "Test headline", body: "First fact. Second fact! Third fact? Fourth.", source: "Wire", link: "https://example.com/a" };
    const res = runAdapter({ story, outDir: path.join(dir, "post"), ledgerFile: path.join(dir, "ledger.jsonl"), render: false });
    assert.equal(res.ok, true);
    assert.equal(res.rendered, false);
    const post = JSON.parse(fs.readFileSync(path.join(res.outDir, "post.json"), "utf8"));
    assert.equal(post.slides.length, 5); // title + 3 facts + CTA
    assert.equal(post.one_number, "shares_per_post");
    assert.match(post.status, /not published/);
    assert.match(post.caption, /#NouGenNews/);
    assert.ok(fs.existsSync(path.join(res.outDir, "reel_package.json")));
    const line = JSON.parse(fs.readFileSync(path.join(dir, "ledger.jsonl"), "utf8").trim());
    assert.equal(line.one_number, ONE_NUMBER);
    assert.deepEqual(line.metrics_24h, { shares: null });
    assert.equal(line.published, false);
    assert.equal(toPostJson({ title: "T", source: "S", link: "", caption: "c", id: "x" }, {}).slides.length, 2);
    assert.throws(() => runAdapter({ story: {}, render: false, outDir: dir }), /no story/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
