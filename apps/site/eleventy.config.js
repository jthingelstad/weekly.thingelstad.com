const fs = require("fs");
const { runtime: nunjucksRuntime } = require("nunjucks");
const markdownItAnchor = require("markdown-it-anchor");
const dateFilters = require("./lib/dateFilters.js");
const { headingLink } = require("./lib/headingLink.js");
const { taggedUrl, tagOutboundLinks } = require("./lib/outbound.js");

module.exports = function (eleventyConfig) {
  // Operational docs live inside the Eleventy input tree for humans and agents,
  // but they are not public site pages.
  eleventyConfig.ignores.add("apps/site/README.md");
  eleventyConfig.ignores.add("apps/site/AGENTS.md");
  eleventyConfig.ignores.add("apps/site/CLAUDE.md");

  // --- Passthrough copy ---
  eleventyConfig.addPassthroughCopy("apps/site/img");
  eleventyConfig.addPassthroughCopy("apps/site/css");
  eleventyConfig.addPassthroughCopy("apps/site/favicon.svg");
  eleventyConfig.addPassthroughCopy("apps/site/apple-touch-icon.png");
  eleventyConfig.addPassthroughCopy("apps/site/robots.txt");
  // The IndexNow key file (scripts/indexnow.mjs): its body is exactly the key. A passthrough copy is in
  // no collection, so it stays out of the sitemap and the feeds, and Pagefind indexes only HTML.
  eleventyConfig.addPassthroughCopy("apps/site/79f379d18599eeec9bebf34c9a2a5deb.txt");

  // Ensure dev server sends UTF-8 charset for .txt files (S3 does
  // this in production: scripts/publish-plan.mjs types each file, but the local dev server does not).
  eleventyConfig.setServerOptions({
    middleware: [
      (req, res, next) => {
        if (req.url && /\.txt(\?|$)/.test(req.url)) {
          const origSetHeader = res.setHeader.bind(res);
          res.setHeader = (name, value) => {
            if (String(name).toLowerCase() === "content-type") {
              value = "text/plain; charset=utf-8";
            }
            return origSetHeader(name, value);
          };
        }
        next();
      },
    ],
  });

  // --- Markdown configuration ---
  const md = require("markdown-it")({
    html: true,
    linkify: true,
    typographer: true,
  });

  md.use(markdownItAnchor, {
    permalink: markdownItAnchor.permalink.linkInsideHeader({
      placement: "after",
      space: " ",
      symbol: "#",
      renderAttrs: () => ({ "aria-label": "Permalink to this heading" }),
    }),
    slugify: (s) =>
      s
        .trim()
        .toLowerCase()
        .replace(/[^\w\s-]/g, "")
        .replace(/[\s]+/g, "-")
        .replace(/-+/g, "-"),
  });

  eleventyConfig.setLibrary("md", md);

  // --- Filters ---

  // Reader-facing dates are Chicago days; see lib/dateFilters.js.
  // ?v= for an issue's share card: a short hash of what the card shows.
  const cardVersion = (parts) =>
    require("crypto").createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 10);
  eleventyConfig.addFilter("cardVersion", cardVersion);
  // An issue's card at cards.thingelstad.com: ?v= hashes what the card shows
  // (subject, date, dek, cover, link count, and the word count standing in for
  // the journal), so an edited issue gets a new card. The issue page names it
  // as its og:image and the front page shows the newest one; the card maker
  // draws only the URL the issue page names, so both build it here.
  eleventyConfig.addFilter("issueCard", (issue) => {
    const parts = [issue.subject, issue.publish_date, issue.description, issue.image, (issue.links || []).length, issue.word_count];
    return `https://cards.thingelstad.com/weekly/archive/${issue.number}.png?v=${cardVersion(parts)}`;
  });
  eleventyConfig.addFilter("dateFormat", dateFilters.dateFormat);
  eleventyConfig.addFilter("dateShort", dateFilters.dateShort);
  eleventyConfig.addFilter("dateTimeShort", dateFilters.dateTimeShort);
  eleventyConfig.addFilter("latestDate", dateFilters.latestDate);
  eleventyConfig.addFilter("issuesLatestDate", dateFilters.issuesLatestDate);

  eleventyConfig.addFilter("itunesDuration", (seconds) => {
    const total = Math.max(0, Number(seconds) || 0);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    return [hours, minutes, secs].map((part) => String(part).padStart(2, "0")).join(":");
  });

  // "12:34" or "1:02:03" — a chapter's start, as a listener reads it.
  eleventyConfig.addFilter("clock", (seconds) => {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const mm = hours ? String(minutes).padStart(2, "0") : String(minutes);
    return `${hours ? `${hours}:` : ""}${mm}:${String(secs).padStart(2, "0")}`;
  });

  // Current year (for copyright notices, etc.)
  eleventyConfig.addFilter("currentYear", () => new Date().getFullYear());

  // Format number with commas (e.g., 19253 → "19,253")
  eleventyConfig.addFilter("numberFormat", (num) => {
    if (num == null) return "0";
    return Number(num).toLocaleString("en-US");
  });

  // Format currency with commas + two decimals (e.g., 944.62 → "944.62", 1234 → "1,234.00")
  eleventyConfig.addFilter("currency", (num) => {
    if (num == null) return "0.00";
    return Number(num).toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  });

  // Year from date, in Chicago
  eleventyConfig.addFilter("year", dateFilters.year);

  // Array slice (Nunjucks built-in slice works differently)
  eleventyConfig.addFilter("slice", (arr, start, end) => {
    if (!arr) return [];
    return arr.slice(start, end);
  });

  // Truncate text
  eleventyConfig.addFilter("truncate", (str, len) => {
    if (!str) return "";
    if (str.length <= len) return str;
    return str.slice(0, len).replace(/\s+\S*$/, "") + "…";
  });

  // Get the numeric base of an issue number (handles "140-special" → 140)
  eleventyConfig.addFilter("issueNumberBase", (num) => {
    if (typeof num === "number") return num;
    const m = String(num).match(/^(\d+)/);
    return m ? parseInt(m[1], 10) : 0;
  });

  // JSON stringify for embedding data in templates
  eleventyConfig.addFilter("jsonify", (obj) => JSON.stringify(obj));

  // One of Jamie's sites from the vendored _data/sites.json, by its id
  // ("www", "another", "thingy", "xyz", ...).
  eleventyConfig.addFilter("siteById", (sites, id) =>
    (sites || []).find((s) => s.id === id));

  // Mark top-level navigation items active for their page or section.
  eleventyConfig.addFilter("isActiveNav", (pageUrl, navUrl) => {
    if (!pageUrl || !navUrl || navUrl === "/") return pageUrl === navUrl;
    return pageUrl === navUrl || pageUrl.startsWith(navUrl);
  });

  // XML-escape text for Atom/RSS feeds
  eleventyConfig.addFilter("xmlEscape", (str) => {
    if (!str) return new nunjucksRuntime.SafeString("");
    const escaped = String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
    return new nunjucksRuntime.SafeString(escaped);
  });

  // HTML-escape text that a feed sets inside HTML content (Atom
  // `type="html"`, RSS `<description>`), then pipe it through xmlEscape: a
  // reader XML-decodes the element and reads what is left as HTML, so the
  // text is escaped twice. WT3's "Gary Gygax D&D" is `D&amp;amp;D` in the
  // file and `D&amp;D` in the HTML the reader gets. Plain-text elements
  // (an Atom `type="text"` summary, `itunes:summary`) take xmlEscape alone.
  eleventyConfig.addFilter("htmlEscape", (str) => {
    if (!str) return new nunjucksRuntime.SafeString("");
    const escaped = String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
    return new nunjucksRuntime.SafeString(escaped);
  });

  // The heading an issue link sat under, read from its Markdown source
  // (lib/headingLink.js): the title for plain text, the address for a link.
  eleventyConfig.addFilter("headingText", (str) => headingLink(str).text);
  eleventyConfig.addFilter("headingUrl", (str) => headingLink(str).url || "");

  // An issue's outbound links carry the issue, never the reader: ref and UTM
  // tags, added as the page is built (lib/outbound.js). The issue pages in
  // archive/ keep the URLs as written.
  // The per-issue links feed stays untagged: it is for programs, and a link
  // a program syndicates should not carry the issue along.
  eleventyConfig.addFilter("outboundLinks", (html, issueNumber) => tagOutboundLinks(html, issueNumber, "web"));
  eleventyConfig.addFilter("outboundUrl", (url, issueNumber, medium = "web") => taggedUrl(url, issueNumber, medium));

  // Render markdown string to HTML (for use in templates)
  eleventyConfig.addFilter("markdownify", (str) => {
    if (!str) return "";
    return md.render(str);
  });

  // Resolve shared FAQ placeholders before markdown rendering.
  eleventyConfig.addFilter("faqAnswer", (str, values = {}) => {
    if (!str) return "";
    return String(str).replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => String(values[key] ?? ""));
  });

  // Split a string on a separator. Nunjucks core has no `split` filter.
  eleventyConfig.addFilter("split", (str, sep = " ") => {
    if (str == null) return [];
    return String(str).split(sep);
  });

  // Extract headings from rendered HTML for TOC
  eleventyConfig.addFilter("extractToc", (content) => {
    if (!content) return [];
    const headings = [];
    // Match <h2> and <h3> tags with their id attributes and text content
    const regex = /<h([23])\s+id="([^"]*)"[^>]*>([\s\S]*?)<\/h[23]>/gi;
    let match;
    while ((match = regex.exec(content)) !== null) {
      const level = parseInt(match[1], 10);
      const id = match[2];
      // Drop the markdown-it-anchor permalink (`<a class="header-anchor">#</a>`)
      // before stripping the remaining HTML tags from the heading text.
      const text = match[3]
        .replace(/<a\b[^>]*class="[^"]*header-anchor[^"]*"[^>]*>[\s\S]*?<\/a>/gi, "")
        .replace(/<[^>]*>/g, "")
        .trim();
      if (text) {
        headings.push({ level, text, id });
      }
    }
    return headings;
  });

  // How many journal entries an issue has: the h3 days under its "Journal"
  // h2, from extractToc's headings. 0 when it has no Journal section.
  eleventyConfig.addFilter("journalCount", (toc) => {
    let inJournal = false;
    let count = 0;
    for (const heading of toc || []) {
      if (heading.level === 2) inJournal = heading.text === "Journal";
      else if (inJournal && heading.level === 3) count += 1;
    }
    return count;
  });

  // Read the generated archive markdown body of an issue file, stripping YAML
  // front matter and the generated-file notice. WT Builder writes the notice,
  // in two forms: one on the issues it authored (WT350 on), one on the back
  // catalogue it re-renders from the archive's canonical text. Any
  // "Generated by …; do not edit directly." line is stripped, so a new
  // generator's wording cannot leak into /rss or the .txt pages again (the
  // old pattern matched only a "from data/buttondown" line no page carries).
  eleventyConfig.addFilter("readIssueMarkdownBody", (inputPath) => {
    if (!inputPath) return "";
    const raw = fs.readFileSync(inputPath, "utf8");
    let body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
    body = body.replace(/^<!-- Generated by [^\n]*?; do not edit directly\. -->[ \t]*\r?\n/, "");
    return body.trim();
  });

  // --- Collections ---

  // Issues sorted by number ascending
  eleventyConfig.addCollection("issuesByNumber", (collectionApi) => {
    return collectionApi.getFilteredByTag("issue").sort((a, b) => {
      const aNum =
        typeof a.data.number === "number"
          ? a.data.number
          : parseInt(String(a.data.number), 10);
      const bNum =
        typeof b.data.number === "number"
          ? b.data.number
          : parseInt(String(b.data.number), 10);
      return aNum - bNum;
    });
  });

  // Issues sorted newest first (for archive index, landing page)
  eleventyConfig.addCollection("issuesByDate", (collectionApi) => {
    return collectionApi.getFilteredByTag("issue").sort((a, b) => {
      return (
        new Date(b.data.publish_date) - new Date(a.data.publish_date)
      );
    });
  });

  // Podcast episodes: issues with an audio_url, newest first.
  eleventyConfig.addCollection("podcastEpisodes", (collectionApi) => {
    return collectionApi
      .getFilteredByTag("issue")
      .filter((item) => Boolean(item.data.audio_url))
      .sort((a, b) => {
        return (
          new Date(b.data.publish_date) - new Date(a.data.publish_date)
        );
      });
  });

  // Group issues by year for archive
  eleventyConfig.addFilter("groupByYear", (issues) => {
    const years = {};
    for (const issue of issues) {
      const year = dateFilters.year(issue.data.publish_date);
      if (!years[year]) years[year] = [];
      years[year].push(issue);
    }
    // Return as array of {year, issues} sorted newest first
    return Object.entries(years)
      .map(([year, items]) => ({ year: parseInt(year), issues: items }))
      .sort((a, b) => b.year - a.year);
  });

  // --- Config ---
  return {
    dir: {
      input: "apps/site",
      output: "_site",
      includes: "_includes",
      data: "_data",
    },
    templateFormats: ["njk", "md"],
    htmlTemplateEngine: "njk",
    markdownTemplateEngine: "njk",
  };
};
