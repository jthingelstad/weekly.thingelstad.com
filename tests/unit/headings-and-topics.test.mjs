import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { stripHeaderAnchors, htmlText } = require("../../apps/site/lib/headingHtml.js");
const topics = require("../../apps/site/_data/topics.js");

const ANCHOR = ' <a class="header-anchor" href="#x" aria-label="Permalink to this heading">#</a>';

test("a heading's text is plain characters, for the template to escape once", () => {
  assert.equal(htmlText(`<a href="https://e.com">Doomers &amp; Hype</a>${ANCHOR}`), "Doomers & Hype");
  // Decoded once only: a heading about the entity itself keeps it.
  assert.equal(htmlText("Writing &amp;lt; in HTML"), "Writing &lt; in HTML");
  assert.equal(htmlText("a<b<i>c</i></b>z"), "acz");
});

test("the feed's headings carry no permalink", () => {
  assert.equal(stripHeaderAnchors(`<h2 id="x">Notable${ANCHOR}</h2>`), '<h2 id="x">Notable</h2>');
});

test("every issue on a topic page has a title and a date, the special one too", () => {
  assert.ok(topics.all.length > 0);
  const special = [];
  for (const topic of topics.all) {
    for (const issue of topic.issues) {
      assert.ok(issue.subject, `${topic.slug} WT${issue.number} has no title`);
      assert.ok(issue.publish_date, `${topic.slug} WT${issue.number} has no date`);
      if (issue.number === "140-special") special.push(topic.slug);
    }
    assert.ok(topic.firstDate <= topic.lastDate, topic.slug);
  }
  assert.ok(special.length > 0, "no topic lists 140-special, so this test no longer covers it");
});
