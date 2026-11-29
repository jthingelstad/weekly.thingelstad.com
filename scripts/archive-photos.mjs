// The pure half of the archive photo migration (scripts/migrate-archive-photos.mjs, issue #3): find the
// photos the issue pages hotlink from micro.blog, name their copies on files.thingelstad.com, choose how
// each is re-encoded, and rewrite a page to point at the copies.
//
// The copies match what WT Builder makes for a new issue today (its src/server/integrations/images.ts):
// 1200px wide at most and never enlarged, JPEG quality 80 (progressive, mozjpeg), keyed
// `weekly-thing/<N>/images/<hash>.jpg` where the hash is the first 12 hex of
// sha256(`<source URL>|w=1200|q=80`), stored with `image/jpeg` and an immutable year-long cache.
// Two departures, both so nothing is lost: an animated GIF stays an animated GIF, and an image with
// real transparency stays a PNG (a JPEG would paint the clear parts black).
import { createHash } from 'node:crypto';

export const MAX_WIDTH = 1200;
export const JPEG_QUALITY = 80;
export const CDN_HOST = 'files.thingelstad.com';
export const CACHE_CONTROL = 'public, max-age=31536000, immutable';

// micro.blog serves Jamie's uploads from two names: the blog's own /uploads/ path (behind our
// CloudFront) and its CDN under account 890. Both hand back the same bytes for the same path.
const HOTLINK = String.raw`https?://(?:cdn\.uploads\.micro\.blog/890/|(?:www\.)?thingelstad\.com/uploads/)`;
const HOTLINK_TEST = new RegExp(`^${HOTLINK}`, 'i');
const HOTLINK_ANY = new RegExp(`${HOTLINK}[^\\s)"'<>\\]]*`, 'gi');

export function isHotlink(url) {
  return HOTLINK_TEST.test(url);
}

/**
 * Where to download a hotlinked photo from. The blog's /uploads/ path is the same file as micro.blog's
 * CDN copy, so fetch from the CDN and spare our own distribution.
 */
export function fetchUrlFor(url) {
  const m = /^https?:\/\/(?:www\.)?thingelstad\.com\/uploads\/(.+)$/i.exec(url);
  if (m) return `https://cdn.uploads.micro.blog/890/${m[1]}`;
  return url.replace(/^http:\/\//i, 'https://');
}

/** The hash WT Builder keys a rehosted image by: the source URL plus the render settings. */
export function imageHash(source) {
  return createHash('sha256').update(`${source}|w=${MAX_WIDTH}|q=${JPEG_QUALITY}`).digest('hex').slice(0, 12);
}

export function keyFor(issue, source, ext = 'jpg') {
  return `weekly-thing/${issue}/images/${imageHash(source)}.${ext}`;
}

export function publicUrl(key) {
  return `https://${CDN_HOST}/${key}`;
}

/** Where the front matter ends: references above it are data (cover, link list), not photos on the page. */
export function bodyStart(text) {
  if (!text.startsWith('---\n')) return 0;
  const end = text.indexOf('\n---\n', 4);
  return end === -1 ? 0 : end + 5;
}

/** The issue's number as WT Builder keys it (`140-special` keeps its suffix, as its folder does). */
export function issueNumber(text, fallback) {
  const m = /^number:\s*['"]?([^'"\n]+?)['"]?\s*$/m.exec(text.slice(0, bodyStart(text) || text.length));
  return m ? m[1] : fallback;
}

/**
 * Every hotlinked photo shown on a page: Markdown images and raw <img src>. Each comes back with the
 * offset of its URL, so a rewrite touches those characters and nothing else. Anything else that names
 * a hotlinked file (the cover and link list in the front matter, a video poster, a link, a URL in the
 * prose) is returned under `other`, with where it sits, and is never rewritten.
 */
export function findReferences(text) {
  const start = bodyStart(text);
  const images = [];
  const taken = new Set();

  for (const m of text.matchAll(/!\[[^\]]*\]\(\s*([^)\s]+)[^)]*\)/dg)) {
    const [from] = m.indices[1];
    if (from < start || !isHotlink(m[1])) continue;
    images.push({ url: m[1], index: from, kind: 'markdown' });
    taken.add(from);
  }
  for (const m of text.matchAll(/<img\b[^>]*?\ssrc=(["'])([^"']+)\1/dgi)) {
    const [from] = m.indices[2];
    if (from < start || !isHotlink(m[2])) continue;
    images.push({ url: m[2], index: from, kind: 'img' });
    taken.add(from);
  }
  images.sort((a, b) => a.index - b.index);

  const other = [];
  for (const m of text.matchAll(HOTLINK_ANY)) {
    if (taken.has(m.index)) continue;
    const before = text.slice(Math.max(0, m.index - 12), m.index);
    let where = 'prose';
    if (m.index < start) where = 'front-matter';
    else if (/poster=["']$/.test(before)) where = 'video-poster';
    else if (/\]\($|href=["']$/.test(before)) where = 'link';
    other.push({ url: m[0], index: m.index, where });
  }
  return { images, other };
}

/** What the bytes are, by their first bytes, never the file name or a content-type header. */
export function sniff(buffer) {
  if (!buffer || buffer.length < 12) return 'unknown';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  const head = buffer.subarray(0, 12).toString('latin1');
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'gif';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'webp';
  if (head.slice(4, 8) === 'ftyp') {
    const brand = head.slice(8, 12);
    if (/^(heic|heix|hevc|heim|heis|mif1|msf1|avif)$/.test(brand)) return 'heif';
    return 'video';
  }
  if (head.startsWith('II*\0') || head.startsWith('MM\0*')) return 'tiff';
  if (head.startsWith('%PDF')) return 'pdf';
  if (head.startsWith('ID3') || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)) return 'audio';
  return 'unknown';
}

export const IMAGE_KINDS = new Set(['jpeg', 'png', 'gif', 'webp', 'heif', 'tiff']);

/**
 * How one image is re-encoded, from what sharp reads of it:
 * - an animated GIF stays a GIF (frames kept), resized only when wider than MAX_WIDTH;
 * - an image with transparency that is used (an alpha channel that is not fully opaque) becomes a PNG;
 * - everything else becomes a JPEG, as WT Builder makes it.
 */
export function outputPlan({ kind, pages = 1, hasAlpha = false, isOpaque = true, width = 0 }) {
  if (kind === 'gif' && pages > 1) {
    return { format: 'gif', ext: 'gif', contentType: 'image/gif', resize: width > MAX_WIDTH, animated: true };
  }
  if (hasAlpha && !isOpaque) return { format: 'png', ext: 'png', contentType: 'image/png', resize: true, animated: false };
  return { format: 'jpeg', ext: 'jpg', contentType: 'image/jpeg', resize: true, animated: false };
}

/**
 * Point a page's photos at their copies. `copyFor(ref)` returns the new URL, or nothing to leave that
 * reference as it is; only the URL characters of each reference change.
 */
export function rewritePage(text, copyFor) {
  const { images } = findReferences(text);
  let out = '';
  let at = 0;
  let rewritten = 0;
  for (const ref of images) {
    const to = copyFor(ref);
    if (!to) continue;
    out += text.slice(at, ref.index) + to;
    at = ref.index + ref.url.length;
    rewritten += 1;
  }
  return { text: out + text.slice(at), rewritten };
}
