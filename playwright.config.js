const { defineConfig, devices } = require('@playwright/test');

// 8080 in CI. On otto Dagu listens on 8080, and reuseExistingServer would
// test Dagu's pages instead of the site: set WEEKLY_E2E_PORT there.
const PORT = Number(process.env.WEEKLY_E2E_PORT || 8080);

module.exports = defineConfig({
  testDir: './tests/e2e',
  timeout: 120000,
  expect: {
    timeout: 15000,
  },
  fullyParallel: false,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'line',
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    // No test reaches another host. The pages link images on
    // files.thingelstad.com, and until 2026-12-31 every run downloaded them
    // from the live site (3.6 GB in 30 days). A test that needs an outside
    // answer stands it in with page.route, which answers before any lookup.
    launchOptions: { args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] },
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  // Serve the already-built _site (Eleventy + Pagefind) statically, the way it
  // deploys — not the Eleventy dev server. Build first: `npm run build:all`
  // (or `npm test`, which builds then runs these).
  webServer: {
    command:
      'test -f _site/index.html -a -d _site/pagefind || { echo "_site/ is not built: run npm run build:all first" >&2; exit 1; }; exec python3 -m http.server ' + PORT + ' --bind 127.0.0.1 --directory _site',
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 120000,
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});
