// Move the archive's hotlinked photos off micro.blog onto files.thingelstad.com, resized the way WT
// Builder resizes a new issue's photos, and point the issue pages at the copies (issue #3).
// The pure parts (finding references, naming copies, the rewrite) are in archive-photos.mjs.
//
//   node scripts/migrate-archive-photos.mjs --dry-run   count what would move; no network, no writes
//   node scripts/migrate-archive-photos.mjs --fetch     download each original once into the cache
//   node scripts/migrate-archive-photos.mjs --upload    resize, upload new keys, read each back
//   node scripts/migrate-archive-photos.mjs --rewrite   point pages at the copies that read back 200
//   node scripts/migrate-archive-photos.mjs --report    print the state as JSON
//
// Downloads are polite: two at a time, about one a second per host, a browser User-Agent, and every
// answer (bytes or failure) is kept in the cache so no URL is fetched twice; a 403 or 429 stops the
// run. `www.thingelstad.com/uploads/<path>` is fetched as `cdn.uploads.micro.blog/890/<path>`, the
// same file. Uploads never overwrite: a key that exists is left as it is. A page changes only for
// photos whose copy is in the bucket and answers 200 through https://files.thingelstad.com/.
//
// The cache (originals and state.json) defaults to ~/Library/Caches/weekly-photo-migration; set
// PHOTO_CACHE to put it elsewhere.
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import {
  CACHE_CONTROL, CDN_HOST, IMAGE_KINDS, JPEG_QUALITY, MAX_WIDTH,
  fetchUrlFor, findReferences, issueNumber, keyFor, outputPlan, publicUrl, rewritePage, sniff,
} from './archive-photos.mjs';

const ARCHIVE = 'apps/site/archive';
const CACHE = process.env.PHOTO_CACHE || join(homedir(), 'Library/Caches/weekly-photo-migration');
const ORIGINALS = join(CACHE, 'originals');
const STATE = join(CACHE, 'state.json');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const ACCOUNT = JSON.parse(readFileSync('infra/deployment.json', 'utf8')).account;
const ROLE = 'assumed-role/ProjectsCloudEngineer/projects-cloud-engineer';
const region = 'us-east-1';

const mode = ['--dry-run', '--fetch', '--upload', '--rewrite', '--report'].find((m) => process.argv.includes(m));
if (!mode) {
  console.error('usage: migrate-archive-photos.mjs --dry-run | --fetch | --upload | --rewrite | --report');
  process.exit(2);
}

// state.fetched[fetchUrl] = { status, file?, bytes?, kind?, error? }
// state.copies[key] = { source, fetchUrl, issue, outcome: uploaded|existed, bytes, width, height, format, verified }
const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { fetched: {}, copies: {}, skipped: {} };
state.skipped ??= {};
function save() {
  mkdirSync(CACHE, { recursive: true });
  writeFileSync(`${STATE}.tmp`, JSON.stringify(state, null, 1));
  renameSync(`${STATE}.tmp`, STATE);
}

function scan() {
  const pages = [];
  for (const file of readdirSync(ARCHIVE).filter((f) => f.endsWith('.md')).sort()) {
    const text = readFileSync(join(ARCHIVE, file), 'utf8');
    const { images, other } = findReferences(text);
    if (!images.length && !other.length) continue;
    pages.push({ file, issue: issueNumber(text, file.replace(/\.md$/, '')), images, other });
  }
  return pages;
}

// Two at a time, and no host asked more than about once a second.
function limiter({ concurrency, spacingMs }) {
  let active = 0;
  const waiting = [];
  const next = new Map();
  return async function run(host, task) {
    while (active >= concurrency) await new Promise((resolve) => waiting.push(resolve));
    active += 1;
    try {
      const now = Date.now();
      const at = Math.max(now, next.get(host) ?? 0);
      next.set(host, at + spacingMs);
      if (at > now) await delay(at - now);
      return await task();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}

async function assertIdentity() {
  const id = await new STSClient({ region }).send(new GetCallerIdentityCommand({}));
  if (id.Account !== ACCOUNT || !id.Arn.includes(ROLE)) throw new Error(`Unexpected AWS identity ${id.Arn}`);
}

const pages = scan();
const refs = pages.flatMap((p) => p.images.map((r) => ({ ...r, file: p.file, issue: p.issue })));
const fetchUrls = [...new Set(refs.map((r) => fetchUrlFor(r.url)))];

if (mode === '--dry-run' || mode === '--report') {
  const other = pages.flatMap((p) => p.other.map((o) => ({ file: p.file, where: o.where, url: o.url })));
  const copies = new Set(refs.map((r) => `${r.issue}|${r.url}`));
  const summary = {
    pages: pages.length,
    pagesWithImages: pages.filter((p) => p.images.length).length,
    imageReferences: refs.length,
    byKind: Object.fromEntries(['markdown', 'img'].map((k) => [k, refs.filter((r) => r.kind === k).length])),
    uniqueSourceUrls: new Set(refs.map((r) => r.url)).size,
    uniqueFetchUrls: fetchUrls.length,
    copiesToMake: copies.size,
    cached: fetchUrls.filter((u) => state.fetched[u]).length,
    otherReferences: other.length,
    otherByWhere: other.reduce((acc, o) => ({ ...acc, [o.where]: (acc[o.where] ?? 0) + 1 }), {}),
  };
  if (mode === '--dry-run') {
    console.log(JSON.stringify({ ...summary, other }, null, 2));
  } else {
    const fetched = Object.values(state.fetched);
    const copiesState = Object.values(state.copies);
    console.log(JSON.stringify({
      ...summary,
      fetchedByStatus: fetched.reduce((a, f) => ({ ...a, [f.status]: (a[f.status] ?? 0) + 1 }), {}),
      originalBytes: fetched.filter((f) => f.status === 'ok').reduce((a, f) => a + f.bytes, 0),
      copies: copiesState.length,
      copiesByOutcome: copiesState.reduce((a, c) => ({ ...a, [c.outcome]: (a[c.outcome] ?? 0) + 1 }), {}),
      copiesByFormat: copiesState.reduce((a, c) => ({ ...a, [c.format]: (a[c.format] ?? 0) + 1 }), {}),
      copyBytes: copiesState.reduce((a, c) => a + c.bytes, 0),
      verified: copiesState.filter((c) => c.verified).length,
      skipped: state.skipped,
      failedFetches: Object.entries(state.fetched).filter(([, f]) => f.status !== 'ok')
        .map(([url, f]) => ({ url, ...f, issues: [...new Set(refs.filter((r) => fetchUrlFor(r.url) === url).map((r) => r.issue))] })),
    }, null, 2));
  }
  process.exit(0);
}

if (mode === '--fetch') {
  mkdirSync(ORIGINALS, { recursive: true });
  const run = limiter({ concurrency: 2, spacingMs: 1100 });
  let stop = null;
  let done = 0;
  const todo = fetchUrls.filter((u) => !state.fetched[u]);
  console.log(`${fetchUrls.length} originals, ${todo.length} still to fetch`);
  await Promise.all(todo.map((url) => run(new URL(url).host, async () => {
    if (stop) return;
    let record;
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(90_000), redirect: 'follow' });
      if (res.status === 403 || res.status === 429) {
        stop = `${res.status} from ${url}`;
        return; // not recorded: the run stops and this URL is left for a later, human-approved run
      }
      if (!res.ok) {
        record = { status: 'http', code: res.status };
      } else {
        const body = Buffer.from(await res.arrayBuffer());
        const file = createHash('sha256').update(url).digest('hex');
        writeFileSync(join(ORIGINALS, file), body);
        record = { status: 'ok', file, bytes: body.length, kind: sniff(body), type: res.headers.get('content-type') };
      }
    } catch (err) {
      record = { status: 'error', error: String(err.message || err) };
    }
    state.fetched[url] = record;
    done += 1;
    if (done % 25 === 0) {
      save();
      console.log(`${done}/${todo.length} fetched`);
    }
  })));
  save();
  if (stop) {
    console.error(`STOPPED: ${stop}`);
    process.exit(1);
  }
  console.log(`fetched ${done}`);
}

if (mode === '--upload') {
  await assertIdentity();
  const s3 = new S3Client({ region });
  const verifyRun = limiter({ concurrency: 2, spacingMs: 500 });
  const perIssue = new Map(); // one copy per issue and source, as WT Builder keys them
  for (const r of refs) perIssue.set(`${r.issue}|${r.url}`, r);
  const encoded = new Map(); // fetchUrl -> encoded copy, so a photo used in several issues is encoded once
  let n = 0;

  async function encode(fetchUrl, original) {
    if (encoded.has(fetchUrl)) return encoded.get(fetchUrl);
    const kind = sniff(original);
    const meta = await sharp(original, { animated: true }).metadata();
    const stats = meta.hasAlpha ? await sharp(original).stats() : { isOpaque: true };
    const plan = outputPlan({ kind, pages: meta.pages ?? 1, hasAlpha: meta.hasAlpha, isOpaque: stats.isOpaque, width: meta.width });
    let out;
    if (plan.format === 'gif') {
      // Frames kept. A GIF that already fits goes up as it came, byte for byte.
      out = plan.resize
        ? await sharp(original, { animated: true }).resize({ width: MAX_WIDTH, withoutEnlargement: true }).gif().toBuffer({ resolveWithObject: true })
        : { data: original, info: { width: meta.width, height: meta.pageHeight ?? meta.height } };
    } else {
      const base = sharp(original).rotate().resize({ width: MAX_WIDTH, withoutEnlargement: true });
      out = await (plan.format === 'png'
        ? base.png({ compressionLevel: 9 })
        : base.jpeg({ quality: JPEG_QUALITY, progressive: true, mozjpeg: true })
      ).toBuffer({ resolveWithObject: true });
    }
    const result = { plan, data: out.data, width: out.info.width, height: out.info.height, sourceWidth: meta.width };
    encoded.set(fetchUrl, result);
    return result;
  }

  for (const r of perIssue.values()) {
    const fetchUrl = fetchUrlFor(r.url);
    const got = state.fetched[fetchUrl];
    if (!got || got.status !== 'ok') continue;
    if (!IMAGE_KINDS.has(got.kind)) {
      state.skipped[r.url] = { reason: `not an image (${got.kind})`, issue: r.issue };
      continue;
    }
    // Already done in an earlier run: only the read-back may still be owed.
    const done = Object.entries(state.copies).find(([, c]) => c.issue === r.issue && c.source === r.url);
    if (done?.[1].verified) continue;

    let copy;
    try {
      copy = await encode(fetchUrl, readFileSync(join(ORIGINALS, got.file)));
    } catch (err) {
      state.skipped[r.url] = { reason: `decode failed: ${err.message}`, issue: r.issue };
      continue;
    }
    const key = keyFor(r.issue, r.url, copy.plan.ext);
    let outcome = 'uploaded';
    try {
      await s3.send(new HeadObjectCommand({ Bucket: CDN_HOST, Key: key }));
      outcome = 'existed';
    } catch (err) {
      if (err.$metadata?.httpStatusCode !== 404 && err.name !== 'NotFound') throw err;
    }
    if (outcome === 'uploaded') {
      try {
        await s3.send(new PutObjectCommand({
          Bucket: CDN_HOST, Key: key, Body: copy.data, ContentType: copy.plan.contentType,
          CacheControl: CACHE_CONTROL, IfNoneMatch: '*',
        }));
      } catch (err) {
        if (err.$metadata?.httpStatusCode === 412) outcome = 'existed';
        else throw err; // AccessDenied or anything else stops the run; nothing is retried
      }
    }
    await s3.send(new HeadObjectCommand({ Bucket: CDN_HOST, Key: key }));
    const res = await verifyRun(CDN_HOST, () => fetch(publicUrl(key), { method: 'HEAD', headers: { 'User-Agent': UA } }));
    state.copies[key] = {
      source: r.url, fetchUrl, issue: r.issue, outcome, format: copy.plan.format,
      bytes: copy.data.length, width: copy.width, height: copy.height, sourceWidth: copy.sourceWidth,
      verified: res.status === 200, publicStatus: res.status,
    };
    n += 1;
    if (n % 25 === 0) {
      save();
      console.log(`${n} copies`);
    }
  }
  save();
  console.log(`${n} copies made or checked`);
}

if (mode === '--rewrite') {
  const verified = new Map();
  for (const [key, c] of Object.entries(state.copies)) if (c.verified) verified.set(`${c.issue}|${c.source}`, publicUrl(key));
  let pagesChanged = 0;
  let refsChanged = 0;
  for (const p of pages) {
    const path = join(ARCHIVE, p.file);
    const before = readFileSync(path, 'utf8');
    const { text, rewritten } = rewritePage(before, (ref) => verified.get(`${p.issue}|${ref.url}`));
    if (!rewritten) continue;
    writeFileSync(path, text);
    pagesChanged += 1;
    refsChanged += rewritten;
  }
  console.log(JSON.stringify({ pagesChanged, refsChanged }));
}
