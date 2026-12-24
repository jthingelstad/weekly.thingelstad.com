// The headings of a rendered issue, as text.
//
// markdown-it-anchor puts a permalink (`<a class="header-anchor">#</a>`) in
// every heading. It is a control for the page, so the table of contents and
// the full-text feed both leave it out.

const HEADER_ANCHOR = /\s*<a\b[^>]*class="[^"]*header-anchor[^"]*"[^>]*>[\s\S]*?<\/a>/gi;

const ENTITIES = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&amp;": "&" };

function stripHeaderAnchors(html) {
  return String(html || "").replace(HEADER_ANCHOR, "");
}

// The text of a piece of HTML: no tags, and the five entities markdown-it
// writes turned back into characters. The template escapes the text again, so
// left alone "&amp;" reached the reader as "&amp;amp;".
function htmlText(html) {
  let text = stripHeaderAnchors(html);
  // Until nothing changes: taking one tag out can leave another in its place.
  for (let before = ""; before !== text; ) {
    before = text;
    text = text.replace(/<[^>]*>/g, "");
  }
  return text
    .replace(/&(?:lt|gt|quot|#39|amp);/g, (entity) => ENTITIES[entity])
    .trim();
}

module.exports = { stripHeaderAnchors, htmlText };
