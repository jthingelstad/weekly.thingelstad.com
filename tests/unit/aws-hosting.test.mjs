// The S3 and CloudFront hosting: the viewer-request function (run here with a stand-in key value
// store), how each file is typed and cached, and the committed templates matching their source.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { viewerRequestCode } from "../../infra/viewer-request.mjs";
import { certificate, site, delivery, CONTENT_SECURITY_POLICY } from "../../infra/templates.mjs";
import { cacheControlFor, contentTypeFor } from "../../scripts/publish-plan.mjs";

const store = {
  "/archive/weekly-thing-for-may-13-2017/": "/archive/1/",
  "/thingy/": "https://thingy.thingelstad.com/chat/",
};
const cf = {
  kvs: () => ({
    get: async (key) => {
      if (key in store) return store[key];
      throw new Error("Key not found");
    },
  }),
};
const handler = new Function("cf", viewerRequestCode.replace("import cf from 'cloudfront';", "") + "\nreturn handler;")(cf);
const request = (uri, querystring = {}, method = "GET") => handler({ request: { method, uri, querystring } });

test("a redirect path is a 301 to its target, keeping the query", async () => {
  const r = await request("/archive/weekly-thing-for-may-13-2017/", { ref: { value: "powrss.com" } });
  assert.equal(r.statusCode, 301);
  assert.equal(r.headers.location.value, "/archive/1/?ref=powrss.com");
  const t = await request("/thingy/", { prompt: { value: "What%20is%20GTD" } });
  assert.equal(t.headers.location.value, "https://thingy.thingelstad.com/chat/?prompt=What%20is%20GTD");
});

test("a redirect path without its slash goes straight to the target", async () => {
  const r = await request("/thingy");
  assert.equal(r.statusCode, 301);
  assert.equal(r.headers.location.value, "https://thingy.thingelstad.com/chat/");
});

test("directory URLs serve index.html; a bare path gets its slash; files pass", async () => {
  assert.equal((await request("/archive/351/")).uri, "/archive/351/index.html");
  assert.equal((await request("/")).uri, "/index.html");
  const bare = await request("/archive/351", { ref: { value: "x" } });
  assert.equal(bare.statusCode, 301);
  assert.equal(bare.headers.location.value, "/archive/351/?ref=x");
  assert.equal((await request("/feed.xml")).uri, "/feed.xml");
  assert.equal((await request("/rss")).uri, "/rss");
});

test("a path with extra leading slashes never redirects off the site", async () => {
  // "Location: //example.com/x/" is scheme-relative: a browser follows it to example.com.
  const cases = {
    "//example.com/x": "/example.com/x",
    "//example.com": "/example.com",
    "//example.com/": "/example.com/",
    "///example.com/x": "/example.com/x",
    "//2130706433": "/2130706433",
    "/\\example.com/x": "/example.com/x",
    "/\\/example.com": "/example.com",
    "//": "/",
  };
  for (const [uri, to] of Object.entries(cases)) {
    const r = await request(uri, { ref: { value: "x" } });
    assert.equal(r.statusCode, 301, uri);
    assert.equal(r.headers.location.value, `${to}?ref=x`, uri);
    assert.doesNotMatch(r.headers.location.value, /^[/\\]{2}/, uri);
  }
  // Every 301 the function can answer for a path it was not given a redirect for stays on the site.
  for (const uri of ["/archive/351", "/a//b", "/x"]) {
    const r = await request(uri);
    assert.match(r.headers.location.value, /^\/[^/\\]/, uri);
  }
});

test("the addresses feed readers guess go to the feed", async () => {
  for (const uri of ["/rss.xml", "/feed", "/feed/"]) {
    const r = await request(uri, { ref: { value: "x" } });
    assert.equal(r.statusCode, 301, uri);
    assert.equal(r.headers.location.value, "/feed.xml?ref=x", uri);
  }
  assert.equal((await request("/feed.xml")).uri, "/feed.xml");
  assert.equal((await request("/feed.json")).uri, "/feed.json");
  assert.equal((await request("/podcast.xml")).uri, "/podcast.xml");
});

test("a CORS preflight is answered at the edge, for any path", async () => {
  for (const uri of ["/feed.xml", "/feed.json", "/archive/351/", "//example.com/x"]) {
    const r = await request(uri, {}, "OPTIONS");
    assert.equal(r.statusCode, 204, uri);
    assert.equal(r.headers["access-control-allow-origin"].value, "*");
    assert.equal(r.headers["access-control-allow-methods"].value, "GET, HEAD");
    assert.equal(r.headers.location, undefined, uri);
  }
  // The methods are the ones the headers policy allows.
  assert.deepEqual(site.Resources.Headers.Properties.ResponseHeadersPolicyConfig.CorsConfig.AccessControlAllowMethods.Items, ["GET", "HEAD"]);
});

test("feeds are typed by what they are, and Atom stays compressible", () => {
  const atom = '<?xml version="1.0"?>\n<feed xmlns="http://www.w3.org/2005/Atom">';
  const rss = '<?xml version="1.0"?>\n<rss version="2.0"';
  assert.equal(contentTypeFor("rss", atom), "application/xml; charset=utf-8");
  assert.equal(contentTypeFor("feed.xml", atom), "application/xml; charset=utf-8");
  assert.equal(contentTypeFor("robots", "User-agent: *"), "application/octet-stream");
  assert.match(contentTypeFor("podcast.xml", rss), /^application\/rss\+xml/);
  assert.match(contentTypeFor("sitemap.xml", '<?xml version="1.0"?>\n<urlset'), /^application\/xml/);
  assert.match(contentTypeFor("archive/351/index.html"), /^text\/html; charset=utf-8/);
  assert.match(contentTypeFor("llms.txt"), /^text\/plain; charset=utf-8/);
  assert.equal(contentTypeFor("pagefind/fragment/en_1.pf_fragment"), "application/octet-stream");
});

test("pages are short in browsers and cleared from CloudFront by each deploy", () => {
  assert.equal(cacheControlFor("index.html"), "public, max-age=300, s-maxage=86400");
  assert.equal(cacheControlFor("css/shared/fonts/inter.woff2"), "public, max-age=604800");
});

test("the committed templates are what infra/templates.mjs writes", () => {
  for (const [name, body] of Object.entries({ certificate, site, delivery }))
    assert.deepEqual(JSON.parse(readFileSync(`infra/generated/${name}.json`, "utf8")), body, `run npm run infra:generate (${name})`);
});

test("the Content-Security-Policy names every host the templates load from", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const sent = site.Resources.Headers.Properties.ResponseHeadersPolicyConfig.SecurityHeadersConfig.ContentSecurityPolicy;
  assert.deepEqual(sent, { ContentSecurityPolicy: CONTENT_SECURITY_POLICY, Override: true });
  const policy = Object.fromEntries(CONTENT_SECURITY_POLICY.split("; ").map((d) => [d.split(" ")[0], d.split(" ").slice(1)]));
  for (const name of ["script-src", "connect-src", "frame-src", "form-action", "base-uri"]) {
    assert.ok(!policy[name].includes("https:") && !policy[name].includes("*"), `${name} is open to any host`);
  }
  assert.deepEqual(policy["object-src"], ["'none'"]);
  // The Librarian the forms call, as the site's own data names it.
  const siteData = (await import("../../apps/site/_data/site.js")).default;
  for (const url of [siteData.librarianApiUrl, siteData.librarianStreamUrl]) assert.ok(policy["connect-src"].includes(new URL(url).origin), url);
  // Every script a template loads from another host, and every fetch to one.
  const root = new URL("../../apps/site/", import.meta.url);
  const walk = (dir) => readdirSync(new URL(dir, root), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${dir}${e.name}/`) : [`${dir}${e.name}`]));
  const templates = [...walk("_includes/"), ...readdirSync(root).filter((f) => f.endsWith(".njk"))];
  let scripts = 0;
  for (const file of templates) {
    const text = readFileSync(new URL(file, root), "utf8");
    for (const [, url] of text.matchAll(/["'](https:\/\/[^"'\s]+\.js(?:\?[^"']*)?)["']/g)) {
      scripts += 1;
      assert.ok(policy["script-src"].includes(new URL(url).origin), `${file} loads ${url}`);
    }
    for (const [, url] of text.matchAll(/fetch\(\s*["'](https:\/\/[^"'?]+)/g)) assert.ok(policy["connect-src"].includes(new URL(url).origin), `${file} fetches ${url}`);
    assert.doesNotMatch(text, /<(iframe|object|embed|base)\b/, `${file} has a frame, plugin or base element`);
    for (const [, action] of text.matchAll(/<form\b[^>]*\saction=["'](https?:[^"']+)/g)) assert.fail(`${file} posts a form to ${action}`);
  }
  assert.ok(scripts >= 2, "found the Tinylytics and Turnstile scripts");
});
