// Outbound links say which issue sent the reader, and nothing about the reader.
//
// WT Builder tags every link an issue prints out of the newsletter with the
// issue (Jamie, 2026-12-06, from WT357): `ref=weekly-thing-N` for Tinylytics,
// and the same issue as UTM tags for everyone else. The archive's earlier
// issues were printed before that, so the site tags them as it builds (Jamie,
// 2026-12-06: "Approved: add issue ref and UTM tags to archive links at build
// time in weekly.thingelstad.com"):
//
//   ref=weekly-thing-120
//   utm_source=weekly-thing-356      (the issue too, since 2026-12-24: Tinylytics reads it ahead of ref)
//   utm_medium=web
//   utm_campaign=weekly-thing-120
//
// No value is ever per reader. The issue pages in apps/site/archive/ keep
// the URLs as written: they are the source of authority, and the library
// reads them. Only what the build prints carries the tags: the issue page,
// its chapters and the feeds' full text. The per-issue links feed stays
// untagged, for programs (eleventy.config.js). An
// issue WT Builder already tagged comes out the same, because our tags are
// dropped before they are set again.
//
// taggedUrl is a copy of WT Builder's (wt-builder/src/shared/outbound.ts).
// tests/unit/outbound.test.mjs holds the two equal over every URL in the
// archive when the sibling checkout is there; change them together.

const NEWSLETTER_HOSTS = new Set(["weekly.thingelstad.com", "thingy.thingelstad.com", "files.thingelstad.com"]);
const VIDEO_HOSTS = /(?:^|\.)(?:youtube\.com|youtube-nocookie\.com|youtu\.be)$/;
const SIGNED = /^(?:x-amz-signature|x-amz-credential|signature|key-pair-id|x-goog-signature)$/i;
/** What we set, and so what an older value of is dropped first: `ref` and every UTM tag. */
const OURS = /^(?:ref|utm_[a-z_]*)$/i;

function issueTag(issueNumber) {
  return `weekly-thing-${issueNumber}`;
}

/**
 * The URL with the issue's tags, or the URL untouched when it is not one to
 * tag: the newsletter's own sites and files, YouTube (an embed is its bare
 * URL), a signed URL, anything with template syntax in it. Path, other
 * parameters and fragment are kept as written.
 */
function taggedUrl(url, issueNumber, medium = "web") {
  url = String(url ?? "");
  if (!issueNumber || !/^https?:\/\//i.test(url) || /\{[{%]/.test(url)) return url;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  if (NEWSLETTER_HOSTS.has(host) || VIDEO_HOSTS.test(host)) return url;
  if ([...parsed.searchParams.keys()].some((k) => SIGNED.test(k))) return url;

  const hashAt = url.indexOf("#");
  const fragment = hashAt >= 0 ? url.slice(hashAt) : "";
  const beforeHash = hashAt >= 0 ? url.slice(0, hashAt) : url;
  const queryAt = beforeHash.indexOf("?");
  const base = queryAt >= 0 ? beforeHash.slice(0, queryAt) : beforeHash;
  const query = queryAt >= 0 ? beforeHash.slice(queryAt + 1) : "";

  const kept = query.split("&").filter((pair) => {
    if (!pair) return false;
    const name = pair.split("=")[0] ?? "";
    let decoded = name;
    try {
      decoded = decodeURIComponent(name);
    } catch {
      /* keep the raw name */
    }
    return !OURS.test(decoded);
  });
  const tag = issueTag(issueNumber);
  const ours = [`ref=${tag}`, `utm_source=${tag}`, `utm_medium=${medium}`, `utm_campaign=${tag}`];
  // A bare origin ("https://example.com") gets its root slash, as a browser would send it.
  const path = /^https?:\/\/[^/]+$/i.test(base) ? `${base}/` : base;
  return `${path}?${[...kept, ...ours].join("&")}${fragment}`;
}

const NAMED = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };
const decodeAttr = (v) =>
  v.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|quot|apos|lt|gt));/gi, (m, dec, hex, name) =>
    dec ? String.fromCodePoint(Number(dec)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : NAMED[name.toLowerCase()] ?? m
  );
const encodeAttr = (v) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

/** Code, scripts, styles and comments: printed as they are, a URL in them included. */
const HELD = /<(pre|code|script|style|textarea)\b[^>]*>[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->/gi;
const A_OPEN = /<a\b[^>]*>/gi;
const HREF = /(\shref\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;

/**
 * Rendered HTML with every `<a href>` that leaves the newsletter tagged.
 * Only anchors: an image, an audio source or an embed's URL is a file, not a
 * click. Code is left as written, so a URL a reader copies is the one Jamie
 * printed.
 */
function tagOutboundLinks(html, issueNumber, medium = "web") {
  html = String(html ?? "");
  if (!issueNumber) return html;
  const held = [];
  const hold = (s) => `\u0000${held.push(s) - 1}\u0000`;
  let out = html.replace(HELD, hold);
  out = out.replace(A_OPEN, (tag) =>
    tag.replace(HREF, (m, pre, dq, sq, bare) => {
      const raw = dq ?? sq ?? bare;
      const url = decodeAttr(raw);
      const tagged = taggedUrl(url, issueNumber, medium);
      return tagged === url ? m : `${pre}"${encodeAttr(tagged)}"`;
    })
  );
  return out.replace(/\u0000(\d+)\u0000/g, (_m, i) => held[Number(i)]);
}

module.exports = { issueTag, taggedUrl, tagOutboundLinks };
