const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const story = { id: "s1", title: "T", body: "One fact.", source: "Wire", link: "https://example.com/a" };
const okFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nn-ig-ok-")), "cleared.jpg");
fs.writeFileSync(okFile, "x");
const ok = { path: okFile, source_url: "https://commons.wikimedia.org/wiki/File:X.jpg", license: "CC BY-SA 4.0", attribution: "A. Person" };

test("license gate accepts cleared assets and rejects missing, copyrighted and evidence/ assets", async () => {
  const { checkAssets } = await import("../../scripts/ig_carousel_adapter.mjs");
  assert.deepEqual(checkAssets([ok]), []);
  assert.deepEqual(checkAssets([{ ...ok, license: "public-domain" }]), []);
  assert.deepEqual(checkAssets([{ ...ok, license: "generated-original" }]), []);
  assert.match(checkAssets([{ ...ok, license: undefined }])[0], /no license field/);
  assert.match(checkAssets([{ ...ok, license: "all-rights-reserved (presumed)" }])[0], /not cleared/);
  assert.match(checkAssets([{ ...ok, license: "CC BY-NC 4.0" }])[0], /not cleared/);
  assert.match(checkAssets([{ ...ok, path: "/p/evidence/bbc_0.jpg" }]).join(), /evidence/);
  assert.match(checkAssets([{ ...ok, attribution: "" }]).join(), /no attribution/);
  assert.match(checkAssets([{ ...ok, attribution: "   " }]).join(), /no attribution/);
  assert.match(checkAssets([{ ...ok, source_url: " \t" }]).join(), /no source_url/);
  assert.match(checkAssets([{ ...ok, license: "  " }]).join(), /no license field/);
});

test("license gate follows symlinks and .. into evidence/, and toPostJson enforces it too", async () => {
  const { checkAssets, toPostJson } = await import("../../scripts/ig_carousel_adapter.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nn-ig-link-"));
  try {
    fs.mkdirSync(path.join(dir, "evidence"));
    fs.writeFileSync(path.join(dir, "evidence", "news.jpg"), "x");
    fs.symlinkSync(path.join(dir, "evidence", "news.jpg"), path.join(dir, "alias.jpg"));
    assert.match(checkAssets([{ ...ok, path: path.join(dir, "alias.jpg") }]).join(), /evidence/);
    fs.symlinkSync(path.join(dir, "evidence"), path.join(dir, "ev2"));
    assert.match(checkAssets([{ ...ok, path: path.join(dir, "ev2", "news.jpg") }]).join(), /evidence/);
    assert.match(checkAssets([{ ...ok, path: path.join(dir, "x", "..", "evidence", "news.jpg") }]).join(), /evidence|not found/);
    // alias -> evidence dir; "alias/../" must be judged after following the link
    fs.mkdirSync(path.join(dir, "deep", "evidence"), { recursive: true });
    fs.writeFileSync(path.join(dir, "deep", "news.jpg"), "x");
    fs.symlinkSync(path.join(dir, "deep", "evidence"), path.join(dir, "alias"));
    fs.mkdirSync(path.join(dir, "evidence2"));
    fs.writeFileSync(path.join(dir, "evidence", "inner.jpg"), "x");
    fs.mkdirSync(path.join(dir, "deep", "evidence", "sub"));
    fs.symlinkSync(path.join(dir, "evidence"), path.join(dir, "deep", "evidence", "sub", "up"));
    assert.match(checkAssets([{ ...ok, path: `${dir}/alias/sub/up/../inner.jpg` }]).join(), /evidence|not found/);
    assert.match(checkAssets([{ ...ok, path: path.join(dir, "missing.jpg") }]).join(), /not found/);
    const pkg = { title: "T", source: "S", link: "", caption: "c", id: "x" };
    assert.throws(() => toPostJson(pkg, {}, [{ ...ok, license: "" }]), /license gate refused/);
    // relative path: gate and renderer must agree, so post.json carries the absolute real path
    const cwd = process.cwd();
    const work = path.join(dir, "work"); fs.mkdirSync(work);
    fs.writeFileSync(path.join(work, "pic.jpg"), "x");
    process.chdir(work);
    try {
      const post = toPostJson(pkg, {}, [{ ...ok, path: "pic.jpg" }]);
      assert.equal(post.assets[0].path, fs.realpathSync.native(path.join(work, "pic.jpg")));
      assert.equal(post.slides[0].image, post.assets[0].path);
    } finally { process.chdir(cwd); }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("adapter refuses to write a post with an unlicensed asset, and credits cleared ones in the caption", async () => {
  const { runAdapter } = await import("../../scripts/ig_carousel_adapter.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nn-ig-gate-"));
  try {
    const out = path.join(dir, "post");
    assert.throws(() => runAdapter({ story, assets: [{ ...ok, license: "" }], outDir: out, ledgerFile: path.join(dir, "l"), render: false }), /license gate refused/);
    assert.equal(fs.existsSync(path.join(out, "post.json")), false);
    runAdapter({ story, assets: [ok], outDir: out, ledgerFile: path.join(dir, "l"), render: false });
    const post = JSON.parse(fs.readFileSync(path.join(out, "post.json"), "utf8"));
    assert.equal(post.slides[0].image, fs.realpathSync.native(okFile));
    assert.equal(post.assets[0].license, "CC BY-SA 4.0");
    assert.match(post.caption, /Image: A\. Person \(CC BY-SA 4\.0\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("evidence collector extracts og media, keeps it out of the post, and flags single-source claims", async () => {
  const { collectEvidence, extractMedia } = await import("../../scripts/ig_evidence.mjs");
  const html = '<meta property="og:image" content="/img/a.jpg"><meta content="https://cdn.x/v.mp4" property="og:video">';
  assert.equal(extractMedia(html, "https://news.example/s").length, 2);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nn-ig-ev-"));
  const fakeFetch = async (u) => ({ ok: true, text: async () => html, arrayBuffer: async () => new ArrayBuffer(4), url: u });
  try {
    const m = await collectEvidence({
      postDir: dir, fetchImpl: fakeFetch,
      sources: ["https://news.example/s", "https://other.example/t"],
      claims: [{ claim: "both say it", sources: ["https://news.example/s", "https://other.example/t"] }, { claim: "only one says it", sources: ["https://news.example/s"] }],
    });
    assert.deepEqual(m.unsupported_claims, ["only one says it"]);
    assert.equal(m.items.length, 4);
    assert.ok(m.items.every((i) => i.use_in_post === false && /presumed/.test(i.license_guess)));
    assert.ok(fs.existsSync(path.join(dir, "evidence", "manifest.json")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
