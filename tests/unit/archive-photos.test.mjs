// The archive photo migration (issue #3): which references move, what their copies are called, and
// that a rewrite changes only the URLs it was given.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  fetchUrlFor, findReferences, imageHash, issueNumber, keyFor, outputPlan, rewritePage, sniff,
} from "../../scripts/archive-photos.mjs";

const CDN = "https://cdn.uploads.micro.blog/890/2021/abc123.jpg";
const WWW = "https://www.thingelstad.com/uploads/2020/61d950bd40.jpg";

const page = `---
number: 140-special
image: ${WWW}
links:
- url: ${WWW}
---
Intro.

![Lucky the Dog](${WWW})

![](${CDN} "a title")

<p><img style="width: 100%;" src="${WWW}" width="600" alt="" /><img src="https://example.com/x.jpg"></p>

[![](${CDN})
*watch video*](https://www.thingelstad.com/2021/06/12/im-so-happy.html)

<video poster="https://cdn.uploads.micro.blog/890/2026/frames/1-0-2c.jpg" src="https://cdn.uploads.micro.mov/890/a.m3u8"></video>

- Detected ${WWW}.

![already moved](https://files.thingelstad.com/weekly-thing/31/journal/a1.jpg)
`;

test("finds Markdown images and <img src> below the front matter, and names everything else", () => {
  const { images, other } = findReferences(page);
  assert.deepEqual(images.map((r) => [r.kind, r.url]), [
    ["markdown", WWW],
    ["markdown", CDN],
    ["img", WWW],
    ["markdown", CDN],
  ]);
  for (const r of images) assert.equal(page.slice(r.index, r.index + r.url.length), r.url);
  assert.deepEqual(other.map((o) => o.where), ["front-matter", "front-matter", "video-poster", "prose"]);
});

test("the blog's /uploads/ path is fetched from micro.blog's CDN, which serves the same file", () => {
  assert.equal(fetchUrlFor(WWW), "https://cdn.uploads.micro.blog/890/2020/61d950bd40.jpg");
  assert.equal(fetchUrlFor("http://thingelstad.com/uploads/2019/a.png"), "https://cdn.uploads.micro.blog/890/2019/a.png");
  assert.equal(fetchUrlFor(CDN), CDN);
});

test("keys match WT Builder's: 12 hex of sha256(source|w=1200|q=80) under the issue's images/", () => {
  const expected = createHash("sha256").update(`${CDN}|w=1200|q=80`).digest("hex").slice(0, 12);
  assert.equal(imageHash(CDN), expected);
  assert.equal(keyFor(212, CDN), `weekly-thing/212/images/${expected}.jpg`);
  assert.equal(keyFor("140-special", CDN, "gif"), `weekly-thing/140-special/images/${expected}.gif`);
  assert.notEqual(keyFor(212, WWW), keyFor(213, WWW), "one copy per issue, as WT Builder does");
});

test("the issue number comes from the front matter, suffix and all", () => {
  assert.equal(issueNumber(page, "x"), "140-special");
  assert.equal(issueNumber("---\nnumber: 212\n---\nbody", "x"), "212");
  assert.equal(issueNumber("no front matter", "99"), "99");
});

test("animated GIFs stay GIFs, transparent images stay PNGs, everything else is a JPEG", () => {
  assert.deepEqual(outputPlan({ kind: "gif", pages: 12, width: 480 }).format, "gif");
  assert.equal(outputPlan({ kind: "gif", pages: 12, width: 480 }).resize, false);
  assert.equal(outputPlan({ kind: "gif", pages: 12, width: 1600 }).resize, true);
  assert.equal(outputPlan({ kind: "gif", pages: 1 }).format, "jpeg");
  assert.equal(outputPlan({ kind: "png", hasAlpha: true, isOpaque: false }).format, "png");
  assert.equal(outputPlan({ kind: "png", hasAlpha: true, isOpaque: true }).format, "jpeg");
  assert.equal(outputPlan({ kind: "jpeg" }).contentType, "image/jpeg");
});

test("bytes are judged by their magic numbers", () => {
  assert.equal(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), "jpeg");
  assert.equal(sniff(Buffer.from("GIF89a......")), "gif");
  assert.equal(sniff(Buffer.from("\0\0\0\x18ftypmp42....", "latin1")), "video");
  assert.equal(sniff(Buffer.from("\0\0\0\x18ftypheic....", "latin1")), "heif");
  assert.equal(sniff(Buffer.from("<!doctype html>")), "unknown");
});

test("a rewrite changes only the URLs it is given, leaving every other byte alone", () => {
  const to = "https://files.thingelstad.com/weekly-thing/140-special/images/aaaaaaaaaaaa.jpg";
  const { text, rewritten } = rewritePage(page, (ref) => (ref.url === WWW ? to : undefined));
  assert.equal(rewritten, 2);
  assert.ok(text.includes(`![Lucky the Dog](${to})`));
  assert.ok(text.includes(`<img style="width: 100%;" src="${to}" width="600" alt="" />`));
  assert.ok(text.includes(`image: ${WWW}\n`), "front matter untouched");
  assert.ok(text.includes(`- Detected ${WWW}.`), "prose untouched");
  assert.ok(text.includes(`![](${CDN} "a title")`), "an image with no copy is left as it is");
  assert.equal(text.split(to).join(WWW), page, "undoing the swap gives back the original exactly");
  assert.equal(rewritePage(page, () => undefined).text, page);
});
