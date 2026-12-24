// An issue's outbound links carry the issue, never the reader (Jamie,
// 2026-12-06: "Approved: add issue ref and UTM tags to archive links at build
// time in weekly.thingelstad.com"). WT Builder tags the issues it sends from
// WT357; the site tags the whole archive as it builds, with the same rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { taggedUrl, tagOutboundLinks } = require("../../apps/site/lib/outbound.js");

const TAGS = (n, medium = "web") =>
  `ref=weekly-thing-${n}&utm_source=weekly-thing-${n}&utm_medium=${medium}&utm_campaign=weekly-thing-${n}`;

test("a link gets the issue's ref and UTM tags, its own parameters and fragment kept", () => {
  assert.equal(taggedUrl("https://example.com/a", 120), `https://example.com/a?${TAGS(120)}`);
  assert.equal(taggedUrl("https://example.com", 120), `https://example.com/?${TAGS(120)}`);
  assert.equal(taggedUrl("https://example.com/a?b=1#c", 120), `https://example.com/a?b=1&${TAGS(120)}#c`);
  assert.equal(taggedUrl("https://example.com/a", 120, "podcast"), `https://example.com/a?${TAGS(120, "podcast")}`);
});

test("a hand-typed ref or an older tag is replaced, and an already tagged link comes out the same", () => {
  assert.equal(taggedUrl("https://example.com/?ref=wt120&utm_source=x", 120), `https://example.com/?${TAGS(120)}`);
  const once = taggedUrl("https://example.com/a?b=1", 357);
  assert.equal(taggedUrl(once, 357), once);
});

test("the newsletter's own sites and files, YouTube and signed URLs are left alone", () => {
  for (const url of [
    "https://weekly.thingelstad.com/archive/12/",
    "https://thingy.thingelstad.com/chat/",
    "https://files.thingelstad.com/weekly-thing/audio/wt12.mp3",
    "https://www.youtube.com/watch?v=abc",
    "https://youtu.be/abc",
    "https://bucket.s3.amazonaws.com/x?X-Amz-Signature=abc",
    "mailto:jamie@example.com",
    "/archive/12/",
    "#journal",
  ]) {
    assert.equal(taggedUrl(url, 12), url, url);
  }
});

test("only anchors in the HTML are tagged; images, code and comments stay as written", () => {
  const html = [
    '<p><a href="https://example.com/a?x=1&amp;y=2">A</a> and <a class="k" href=\'https://example.org\'>B</a></p>',
    '<img src="https://example.com/i.jpg">',
    '<pre><code><a href="https://example.com/code">c</a></code></pre>',
    "<!-- <a href=\"https://example.com/comment\"> -->",
    '<a href="/archive/1/">inside</a>',
  ].join("\n");
  const out = tagOutboundLinks(html, 7);
  assert.match(out, new RegExp(`href="https://example.com/a\\?x=1&amp;y=2&amp;${TAGS(7).replace(/&/g, "&amp;")}"`));
  assert.match(out, new RegExp(`class="k" href="https://example.org/\\?${TAGS(7).replace(/&/g, "&amp;")}"`));
  assert.match(out, /<img src="https:\/\/example.com\/i.jpg">/);
  assert.match(out, /<a href="https:\/\/example.com\/code">c<\/a>/);
  assert.match(out, /href="https:\/\/example.com\/comment"/);
  assert.match(out, /<a href="\/archive\/1\/">/);
});

// The rules are a copy of WT Builder's taggedUrl. Where its checkout is beside
// this one (on otto, never in CI), the two must agree on every URL the archive
// links to, so one cannot change without the other.
const builder = fileURLToPath(new URL("../../../wt-builder/src/shared/outbound.ts", import.meta.url));
test("the site tags every archive URL exactly as WT Builder does", { skip: !existsSync(builder) && "no wt-builder checkout beside this one" }, async () => {
  const wt = await import(builder);
  const dir = fileURLToPath(new URL("../../apps/site/archive/", import.meta.url));
  const urls = new Set();
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".md"))) {
    for (const m of readFileSync(dir + name, "utf8").matchAll(/https?:\/\/[^\s)"'<>\]]+/g)) urls.add(m[0]);
  }
  assert.ok(urls.size > 10000, `read ${urls.size} URLs`);
  for (const url of urls) {
    for (const medium of ["web", "podcast"]) {
      assert.equal(taggedUrl(url, 120, medium), wt.taggedUrl(url, 120, medium), url);
    }
  }
});
