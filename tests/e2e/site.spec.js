const { test, expect } = require('@playwright/test');

// The words under Cloudflare's widget (partials/turnstile.njk). The three
// failure sentences are the owner's, the same on Road Sign Math.
const CHECKING = 'Checking your browser…';
const ASKING = 'Check the box above to continue.';
const BLOCKED = 'Your browser didn’t load the check that confirms you’re not a bot. If you use a content or ad blocker, turn it off for this site and reload the page, or try another browser.';
const UNSUPPORTED = 'This browser can’t run the check that confirms you’re not a bot. Try another browser.';
const STUCK = 'The check that confirms you’re not a bot didn’t finish. Reload the page to try again, or try another browser.';
// The Librarian's Turnstile refusal (2026-11-28), which the forms print as sent.
const REFUSED = 'We couldn’t confirm you’re not a bot. Reload the page and try again, or email jamie@thingelstad.com.';
const TURNSTILE_SCRIPT = /challenges\.cloudflare\.com\/turnstile\/v0\/api\.js/;

// A stand-in for Cloudflare's script (real Turnstile never passes in a
// headless browser). 'pass': every render and reset gives the next token
// (token-1, token-2, …) after `delay` ms. 'manual': nothing happens until the
// test calls the widget's callbacks through window.__ts. 'empty': the script
// loads and calls back with no API. 'blocked': the request fails. 'silent':
// the request is never answered.
async function standIn(page, mode = 'pass', delay = 10) {
  const state = { loads: 0 };
  await page.route(TURNSTILE_SCRIPT, async (route) => {
    state.loads += 1;
    if (mode === 'blocked') return route.abort();
    if (mode === 'silent') return undefined;
    if (mode === 'empty') {
      return route.fulfill({ contentType: 'text/javascript', body: 'setTimeout(function() { window.weeklyThingTurnstileLoaded(); }, 0);' });
    }
    return route.fulfill({
      contentType: 'text/javascript',
      body: `
        (function() {
          var issued = 0, pass = ${JSON.stringify(mode === 'pass')};
          var ts = window.__ts = { widgets: [], resets: 0 };
          ts.token = function(id) { ts.widgets[id || 0].callback('token-' + (++issued)); };
          function give(id) { setTimeout(function() { ts.token(id); }, ${delay}); }
          window.turnstile = {
            render: function(el, opts) {
              ts.widgets.push(opts);
              var id = ts.widgets.length - 1;
              if (pass) give(id);
              return id;
            },
            reset: function(id) { ts.resets += 1; if (pass) give(id); }
          };
          setTimeout(function() { window.weeklyThingTurnstileLoaded(); }, 0);
        })();`,
    });
  });
  return state;
}

// The Librarian, stood in: a new address is not_found, then subscribed.
async function librarian(page, answer) {
  const calls = [];
  await page.route('https://librarian.thingelstad.com/auth', async (route) => {
    const body = route.request().postDataJSON();
    calls.push({ action: body.action, email: body.email, token: body.turnstile_token });
    const reply = answer ? await answer(body) : null;
    if (reply === 'abort') return route.abort();
    const { status = 200, json } = reply || {
      json: body.action === 'check' ? { status: 'not_found' } : { status: 'subscribed' },
    };
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(json) });
  });
  return calls;
}

const widget = (page, call) => page.evaluate(call);

test('subscription and membership forms use the native Librarian front door', async ({ page }) => {
  // Intercept the signup flow so this exercises the rendered client without
  // creating subscribers or sending confirmation mail.
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  await standIn(page);
  const calls = await librarian(page);
  for (const path of ['/', '/archive/353/', '/members/']) {
    await page.goto(path, { waitUntil: 'domcontentloaded' });
    const forms = page.locator('[data-api-base]');
    expect(await forms.count(), path).toBeGreaterThan(0);
    for (const form of await forms.all()) {
      await expect(form).toHaveAttribute('data-api-base', 'https://librarian.thingelstad.com');
    }
  }
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const form = page.locator('.subscribe-shell').first();
  await form.locator('input[type="email"]').fill('native-routing@example.com');
  await form.locator('button[type="submit"]').click();
  await expect(form.locator('.subscribe-status')).toContainText('Check your inbox to confirm your subscription.');
  expect(calls.map((c) => c.action)).toEqual(['check', 'subscribe']);
});

test('the widget is drawn, always shown, once the form is in use, and the button waits for its token', async ({ page }) => {
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  const cloudflare = await standIn(page, 'pass', 1500);
  const calls = await librarian(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const form = page.locator('.subscribe-shell').first();
  const button = form.locator('button[type="submit"]');
  const note = form.locator('.turnstile-note');
  // A plain page view loads nothing from Cloudflare and draws the form as it was.
  expect(cloudflare.loads, 'no Cloudflare script on a plain page view').toBe(0);
  await expect(form.locator('form')).not.toHaveAttribute('action', /./);
  await expect(form.locator('.turnstile-slot')).toBeHidden();
  await expect(note).toBeHidden();
  await expect(button).toBeEnabled();

  await form.locator('input[type="email"]').fill('reader@example.com');
  await expect(button).toBeDisabled();
  await expect(note).toHaveText(CHECKING);
  await expect(note).toHaveAttribute('data-kind', 'wait');
  // The note shows as soon as the form holds; the stand-in script may not have run yet.
  await expect.poll(() => widget(page, () => window.__ts && window.__ts.widgets.length)).toBe(1);
  const opts = await widget(page, () => {
    const o = window.__ts.widgets[0];
    return { appearance: o.appearance, size: o.size, action: o.action, retry: o.retry, refresh: o['refresh-expired'], sitekey: o.sitekey };
  });
  expect(opts).toEqual({ appearance: 'always', size: 'flexible', action: 'subscribe', retry: 'auto', refresh: 'auto', sitekey: '0x4AAAAAAFWqGqZVkNAWfIQn' });
  await expect(form.locator('.turnstile-slot')).toBeVisible();
  // Pressing Return while held sends nothing.
  await form.locator('input[type="email"]').press('Enter');
  expect(calls).toEqual([]);

  // The token frees the button, and a press sends at once, with it.
  await expect(button).toBeEnabled();
  await expect(note).toBeHidden();
  await button.click();
  await expect(form.locator('.subscribe-status')).toContainText('Check your inbox');
  expect(cloudflare.loads).toBe(1);
  // The press's check and the subscribe right behind it share its token:
  // the Librarian keeps a verdict for that address.
  expect(calls).toEqual([
    { action: 'check', email: 'reader@example.com', token: 'token-1' },
    { action: 'subscribe', email: 'reader@example.com', token: 'token-1' },
  ]);
  // Then the token is spent: the widget is reset and the button held for the next.
  expect(await widget(page, () => window.__ts.resets)).toBe(1);
  await expect(button).toBeDisabled();
  await expect(note).toHaveText(CHECKING);
  await expect(button).toBeEnabled();
  await form.locator('input[type="email"]').fill('other@example.com');
  await button.click();
  await expect.poll(() => calls.length).toBe(4);
  expect(calls[2]).toEqual({ action: 'check', email: 'other@example.com', token: 'token-2' });
});

test('an address edited while its check is out is not the one subscribed', async ({ page }) => {
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  await standIn(page);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const calls = await librarian(page, async (body) => {
    if (body.action === 'check') await gate;
    return null;
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const form = page.locator('.subscribe-shell').first();
  await form.locator('input[type="email"]').fill('pressed@example.com');
  await expect(form.locator('button[type="submit"]')).toBeEnabled();
  await form.locator('button[type="submit"]').click();
  await expect.poll(() => calls.length).toBe(1);
  await form.locator('input[type="email"]').fill('other@example.co');
  release();
  await expect.poll(() => calls.length).toBe(2);
  expect(calls).toEqual([
    { action: 'check', email: 'pressed@example.com', token: 'token-1' },
    { action: 'subscribe', email: 'pressed@example.com', token: 'token-1' },
  ]);
});

test('one press, one request: a second submit while the first is out sends nothing', async ({ page }) => {
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  await standIn(page);
  const calls = await librarian(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const form = page.locator('.subscribe-shell').first();
  await form.locator('input[type="email"]').fill('twice@example.com');
  await expect(form.locator('button[type="submit"]')).toBeEnabled();
  await form.locator('form').evaluate((f) => { f.requestSubmit(); f.requestSubmit(); f.requestSubmit(); });
  await expect(form.locator('.subscribe-status')).toContainText('Check your inbox');
  expect(calls.map((c) => [c.action, c.token])).toEqual([['check', 'token-1'], ['subscribe', 'token-1']]);
});

for (const [name, mode, sentence] of [
  ['did not load', 'blocked', BLOCKED],
  ['came without its API', 'empty', BLOCKED],
]) {
  test(`enforce: Cloudflare's script that ${name} is said before any press, and the button stays held`, async ({ page }) => {
    await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
    await standIn(page, mode);
    const calls = await librarian(page);
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const form = page.locator('.subscribe-shell').first();
    await form.locator('input[type="email"]').fill('blocked@example.com');
    const note = form.locator('.turnstile-note');
    await expect(note).toHaveText(sentence);
    await expect(note).toHaveAttribute('data-kind', 'stop');
    await expect(form.locator('button[type="submit"]')).toBeDisabled();
    await expect(form.locator('.turnstile-slot')).toHaveAttribute('data-turnstile', 'none');
    await form.locator('input[type="email"]').press('Enter');
    await form.locator('form').evaluate((f) => f.requestSubmit());
    await page.waitForTimeout(300);
    expect(calls, 'a post with no token would only be refused').toEqual([]);
  });
}

test('enforce: a script that never arrives, a widget that never answers, and a final error are said too', async ({ page }) => {
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  await page.clock.install();
  await standIn(page, 'silent');
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const form = page.locator('.subscribe-shell').first();
  const note = form.locator('.turnstile-note');
  await form.locator('input[type="email"]').fill('slow@example.com');
  await expect(note).toHaveText(CHECKING);
  await page.clock.runFor(14_000);
  await expect(note).toHaveText(CHECKING);
  await page.clock.runFor(1_000);
  await expect(note).toHaveText(BLOCKED);
  await expect(form.locator('button[type="submit"]')).toBeDisabled();
});

test('enforce: a widget that gives nothing in 15 seconds, or a code Cloudflare never retries, is STUCK until a token comes', async ({ page }) => {
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  await page.clock.install();
  await standIn(page, 'manual');
  const calls = await librarian(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const forms = page.locator('.subscribe-shell');
  const quiet = forms.nth(0);
  await quiet.locator('input[type="email"]').fill('quiet@example.com');
  await expect.poll(() => widget(page, () => window.__ts && window.__ts.widgets.length)).toBe(1);
  await page.clock.runFor(15_000);
  await expect(quiet.locator('.turnstile-note')).toHaveText(STUCK);
  await expect(quiet.locator('.turnstile-note')).toHaveAttribute('data-kind', 'stop');
  await expect(quiet.locator('button[type="submit"]')).toBeDisabled();
  // A token that comes later frees it.
  await widget(page, () => window.__ts.token(0));
  await expect(quiet.locator('.turnstile-note')).toBeHidden();
  await expect(quiet.locator('button[type="submit"]')).toBeEnabled();

  const final = forms.nth(1);
  await final.locator('input[type="email"]').fill('final@example.com');
  await expect.poll(() => widget(page, () => window.__ts.widgets.length)).toBe(2);
  await widget(page, () => window.__ts.widgets[1]['error-callback']('110200'));
  await expect(final.locator('.turnstile-note')).toHaveText(STUCK);
  await expect(final.locator('button[type="submit"]')).toBeDisabled();
  expect(calls).toEqual([]);
});

test('enforce: an unsupported browser is said at once', async ({ page }) => {
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  await standIn(page, 'manual');
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const form = page.locator('.subscribe-shell').first();
  await form.locator('input[type="email"]').fill('old@example.com');
  await expect.poll(() => widget(page, () => window.__ts && window.__ts.widgets.length)).toBe(1);
  await widget(page, () => window.__ts.widgets[0]['unsupported-callback']());
  await expect(form.locator('.turnstile-note')).toHaveText(UNSUPPORTED);
  await expect(form.locator('button[type="submit"]')).toBeDisabled();
});

test('a retryable error keeps the button held while the widget retries; a checkbox is asked for and never given up on', async ({ page }) => {
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  await page.clock.install();
  await standIn(page, 'manual');
  const calls = await librarian(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const form = page.locator('.subscribe-shell').first();
  const note = form.locator('.turnstile-note');
  const button = form.locator('button[type="submit"]');
  await form.locator('input[type="email"]').fill('retry@example.com');
  await expect.poll(() => widget(page, () => window.__ts && window.__ts.widgets.length)).toBe(1);
  const returned = await widget(page, () => window.__ts.widgets[0]['error-callback']('600010'));
  expect(returned, 'Cloudflare handles the retry').toBe(false);
  await expect(note).toHaveText(CHECKING);
  await expect(button).toBeDisabled();

  await widget(page, () => window.__ts.widgets[0]['before-interactive-callback']());
  await expect(note).toHaveText(ASKING);
  await page.clock.runFor(10 * 15_000);
  await expect(note).toHaveText(ASKING);
  await expect(button).toBeDisabled();
  await widget(page, () => { window.__ts.widgets[0]['after-interactive-callback'](); window.__ts.token(0); });
  await expect(button).toBeEnabled();
  await button.click();
  await expect(form.locator('.subscribe-status')).toContainText('Check your inbox');
  expect(calls[0].token).toBe('token-1');

  // An error after a token had come starts a wait of its own: a retry that
  // stalls is said, not left on "Checking" for good.
  await widget(page, () => window.__ts.token(0));
  await expect(button).toBeEnabled();
  await widget(page, () => window.__ts.widgets[0]['error-callback']('300030'));
  await expect(note).toHaveText(CHECKING);
  await expect(button).toBeDisabled();
  await page.clock.runFor(15_000);
  await expect(note).toHaveText(STUCK);
});

test('a checkbox that shows after the wait ran out is asked for, not called a failure', async ({ page }) => {
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  await page.clock.install();
  await standIn(page, 'manual');
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const form = page.locator('.subscribe-shell').first();
  const note = form.locator('.turnstile-note');
  const button = form.locator('button[type="submit"]');
  await form.locator('input[type="email"]').fill('late-box@example.com');
  await expect.poll(() => widget(page, () => window.__ts && window.__ts.widgets.length)).toBe(1);
  await page.clock.runFor(15_000);
  await expect(note).toHaveText(STUCK);
  await widget(page, () => window.__ts.widgets[0]['before-interactive-callback']());
  await expect(note).toHaveText(ASKING);
  await expect(button).toBeDisabled();
  await page.clock.runFor(10 * 15_000);
  await expect(note).toHaveText(ASKING);
  await widget(page, () => window.__ts.widgets[0]['after-interactive-callback']());
  await page.clock.runFor(15_000);
  await expect(note).toHaveText(STUCK);
  await widget(page, () => window.__ts.token(0));
  await expect(button).toBeEnabled();
});

for (const [name, path, shell] of [
  ['subscribe', '/', '.subscribe-shell'],
  ['upgrade', '/members/', '.upgrade-shell'],
]) {
  test(`${name}: the form waits while a confirmation resend is out, so its token is never sent for another address`, async ({ page }) => {
    await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
    await standIn(page);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const calls = await librarian(page, async (body) => {
      if (body.action === 'check') return { json: { status: 'unconfirmed' } };
      if (body.action === 'resend_confirmation') {
        await gate;
        return { json: { status: 'reminder_sent', message: 'Confirmation email sent. Check your inbox.' } };
      }
      return null;
    });
    await page.goto(path, { waitUntil: 'domcontentloaded' });
    const form = page.locator(shell).first();
    const input = form.locator('input[type="email"]');
    const button = form.locator('button[type="submit"]');
    await input.fill('first@example.com');
    await expect(button).toBeEnabled();
    await button.click();
    const resend = form.locator('.subscribe-action-link');
    await expect(resend).toBeEnabled();
    await resend.click();
    await expect.poll(() => calls.length).toBe(2);
    await expect(button, 'held while the resend is out').toBeDisabled();
    await input.fill('second@example.com');
    await form.locator('form').evaluate((f) => f.requestSubmit());
    expect(calls.length, 'nothing sent for the edited address').toBe(2);
    release();
    await expect(form.locator('[role="status"], .subscribe-status, .upgrade-status').first()).toContainText('Confirmation email sent');
    expect(calls.map((c) => [c.action, c.email, c.token])).toEqual([
      ['check', 'first@example.com', 'token-1'],
      ['resend_confirmation', 'first@example.com', 'token-2'],
    ]);
  });
}

test('a token that expires holds the button again until the widget refreshes it', async ({ page }) => {
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  await standIn(page, 'manual');
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const form = page.locator('.subscribe-shell').first();
  const button = form.locator('button[type="submit"]');
  await form.locator('input[type="email"]').fill('expiry@example.com');
  await expect.poll(() => widget(page, () => window.__ts && window.__ts.widgets.length)).toBe(1);
  await widget(page, () => window.__ts.token(0));
  await expect(button).toBeEnabled();
  await widget(page, () => window.__ts.widgets[0]['expired-callback']());
  await expect(button).toBeDisabled();
  await expect(form.locator('.turnstile-note')).toHaveText(CHECKING);
  await widget(page, () => window.__ts.token(0));
  await expect(button).toBeEnabled();
});

test('a refusal or a network failure is shown once, and the next press waits for a new token', async ({ page }) => {
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  // Tokens by hand: a slow machine must not miss the moment the button is held.
  await standIn(page, 'manual');
  let reply = { status: 403, json: { status: 'turnstile_failed', error: REFUSED } };
  const calls = await librarian(page, () => reply);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const form = page.locator('.subscribe-shell').first();
  const button = form.locator('button[type="submit"]');
  await form.locator('input[type="email"]').fill('refused@example.com');
  await expect.poll(() => widget(page, () => window.__ts && window.__ts.widgets.length)).toBe(1);
  await widget(page, () => window.__ts.token(0));
  await button.click();
  await expect(form.locator('.subscribe-status')).toHaveText(REFUSED);
  await expect(page).toHaveURL(/127\.0\.0\.1/);
  expect(calls).toEqual([{ action: 'check', email: 'refused@example.com', token: 'token-1' }]);
  await expect(button).toBeDisabled();
  await widget(page, () => window.__ts.token(0));
  await expect(button).toBeEnabled();

  reply = 'abort';
  await button.click();
  await expect(form.locator('.subscribe-status')).toHaveText('Could not reach the subscription service. Please try again in a minute.');
  expect(calls.map((c) => c.token)).toEqual(['token-1', 'token-2']);
  expect(await widget(page, () => window.__ts.resets)).toBe(2);
  await expect(button).toBeDisabled();
  await widget(page, () => window.__ts.token(0));
  await expect(button).toBeEnabled();
});

test('observe: a check that cannot run frees the button and says the form still works', async ({ page }) => {
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  // The built site enforces; serve the front page as if set to observe.
  await page.route((url) => url.hostname === '127.0.0.1' && url.pathname === '/', async (route) => {
    const response = await route.fetch();
    const html = (await response.text()).replace('var HOLD = "enforce" !== \'observe\'', 'var HOLD = "observe" !== \'observe\'');
    expect(html).toContain('var HOLD = "observe"');
    await route.fulfill({ response, body: html });
  });
  await standIn(page, 'blocked');
  const calls = await librarian(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const form = page.locator('.subscribe-shell').first();
  await form.locator('input[type="email"]').fill('observed@example.com');
  await expect(form.locator('.turnstile-note')).toHaveText(`${BLOCKED} You can still subscribe.`);
  await expect(form.locator('.turnstile-note')).toHaveAttribute('data-kind', 'wait');
  await form.locator('button[type="submit"]').click();
  await expect(form.locator('.subscribe-status')).toContainText('Check your inbox');
  expect(calls.map((c) => [c.action, c.token])).toEqual([['check', undefined], ['subscribe', undefined]]);
});

test('the upgrade form waits for the widget too, and so does the check of a remembered address', async ({ page }) => {
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  const cloudflare = await standIn(page, 'manual');
  const calls = await librarian(page, (body) => ({ json: body.action === 'check' ? { status: 'not_found' } : { status: 'subscribed' } }));
  await page.goto('/members/', { waitUntil: 'domcontentloaded' });
  const shell = page.locator('.upgrade-shell');
  const button = shell.locator('button[type="submit"]');
  expect(cloudflare.loads).toBe(0);
  await expect(button).toBeEnabled();
  await shell.locator('input[type="email"]').fill('member@example.com');
  await expect(button).toBeDisabled();
  await expect(shell.locator('.turnstile-note')).toHaveText(CHECKING);
  // The note shows as soon as the form holds; the stand-in script may not have run yet.
  await expect.poll(() => widget(page, () => window.__ts && window.__ts.widgets.length)).toBe(1);
  expect(await widget(page, () => window.__ts.widgets[0].action)).toBe('members');
  await widget(page, () => window.__ts.token(0));
  await expect(button).toBeEnabled();
  await button.click();
  await expect(shell.locator('.upgrade-status')).toContainText('isn’t subscribed to the Weekly Thing yet');
  expect(calls).toEqual([{ action: 'check', email: 'member@example.com', token: 'token-1' }]);
  // Its own Subscribe button is a new press: held until the reset's token.
  const subscribe = shell.getByRole('button', { name: 'Subscribe me to the Weekly Thing' });
  await expect(subscribe).toBeDisabled();
  await widget(page, () => window.__ts.token(0));
  await expect(subscribe).toBeEnabled();
  await subscribe.click();
  await expect(shell.locator('.upgrade-status')).toContainText('to confirm your subscription');
  expect(calls[1]).toEqual({ action: 'subscribe', email: 'member@example.com', token: 'token-2' });

  // A remembered address is checked when the page opens, once there is a token.
  await page.addInitScript(() => window.localStorage.setItem('weeklyThingSubscriberEmail', 'remembered@example.com'));
  calls.length = 0;
  await page.goto('/members/', { waitUntil: 'domcontentloaded' });
  await expect(shell.locator('.turnstile-note')).toHaveText(CHECKING);
  await page.waitForTimeout(500);
  expect(calls, 'no check goes out without a token').toEqual([]);
  await expect.poll(() => widget(page, () => window.__ts && window.__ts.widgets.length)).toBe(1);
  await widget(page, () => window.__ts.token(0));
  await expect.poll(() => calls.length).toBe(1);
  expect(calls[0]).toEqual({ action: 'check', email: 'remembered@example.com', token: 'token-1' });
});

test('without scripts the forms are as they were: no widget, no words, nothing held', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const shell = page.locator('.subscribe-shell').first();
  await expect(shell.locator('form')).toBeHidden();
  // Its noscript note, as it was: the way to subscribe without scripts.
  await expect(shell.locator('noscript p')).toBeVisible();
  await expect(shell.locator('noscript p')).toHaveText('Subscribing here needs JavaScript. You can also subscribe on Buttondown.');
  await expect(shell.locator('noscript a')).toHaveAttribute('href', 'https://buttondown.com/weekly-thing');
  await page.goto('/members/', { waitUntil: 'domcontentloaded' });
  const upgrade = page.locator('.upgrade-shell');
  await expect(upgrade.locator('form')).toBeVisible();
  await expect(upgrade.locator('button[type="submit"]')).toBeEnabled();
  await expect(upgrade.locator('button[type="submit"]')).toHaveText('Become a Supporting Member');
  await expect(upgrade.locator('.turnstile-slot')).toBeHidden();
  await expect(upgrade.locator('.turnstile-note')).toBeHidden();
  await context.close();
});

test('main navigation stays on one row at mobile widths', async ({ page }) => {
  const sizes = [
    { width: 320, height: 568 },
    { width: 360, height: 740 },
    { width: 390, height: 844 },
    { width: 414, height: 896 },
    { width: 430, height: 932 },
  ];

  for (const viewport of sizes) {
    await page.setViewportSize(viewport);
    await page.goto('/', { waitUntil: 'domcontentloaded' });

    const navLayout = await page.locator('.site-nav').evaluate((nav) => {
      const links = Array.from(nav.querySelectorAll('a'));
      const rowTops = new Set(links.map((link) => Math.round(link.getBoundingClientRect().top)));
      const firstLink = links[0].getBoundingClientRect();

      return {
        rows: rowTops.size,
        bodyScrollWidth: document.documentElement.scrollWidth,
        viewportWidth: window.innerWidth,
        firstLinkLeft: Math.round(firstLink.left),
      };
    });

    expect(navLayout.rows, `${viewport.width}px nav rows`).toBe(1);
    expect(navLayout.bodyScrollWidth, `${viewport.width}px body width`).toBeLessThanOrEqual(navLayout.viewportWidth);
    expect(navLayout.firstLinkLeft, `${viewport.width}px first link`).toBeGreaterThanOrEqual(0);

    const lastLinkRight = await page.locator('.site-nav').evaluate((nav) => {
      nav.scrollLeft = nav.scrollWidth;
      return Math.round(nav.querySelector('a:last-child').getBoundingClientRect().right);
    });
    expect(lastLinkRight, `${viewport.width}px last link after scrolling`).toBeLessThanOrEqual(
      viewport.width,
    );
  }
});

test("the sites strip opens every page, with Weekly Thing marked current", async ({ page }) => {
  // The strip is rendered at build time from the vendored shared/sites.json
  // (npm run sites:sync). Nothing leaves the machine: every request off
  // 127.0.0.1 (Tinylytics, Google Fonts) is refused.
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  const { sites, strip_all: stripAll } = require('../../apps/site/_data/sites.json');
  expect(stripAll.label).toBe('All Things');
  const expected = sites
    .filter((s) => s.in_sites_strip)
    .map((s) => ({
      href: `${s.url}?ref=sites-strip-weekly`,
      title: s.description,
      text: s.strip_label,
      current: s.id === 'weekly',
    }));
  expect(expected.filter((s) => s.current)).toHaveLength(1);
  // One label per site everywhere: this site reads "Newsletter" here too, as on every other site.
  expect(expected.find((s) => s.current).text).toBe('Newsletter');

  await page.setViewportSize({ width: 1280, height: 800 });
  for (const path of ['/', '/archive/', '/archive/351/', '/topics/', '/about/', '/search/']) {
    await page.goto(path, { waitUntil: 'domcontentloaded' });
    // First thing in the body after the skip link, right above the header.
    await expect(page.locator('body > .skip-link + nav.sites-strip + header.site-header'), path).toHaveCount(1);
    const strip = page.getByRole('navigation', { name: "Jamie Thingelstad" });
    await expect(strip.locator('.sites-strip__label'), path).toHaveText("Jamie Thingelstad");
    await expect(strip.locator('.sites-strip__label'), path).toBeVisible();
    const links = await strip.locator('.sites-strip__item > a').evaluateAll((els) =>
      els.map((a) => ({
        href: a.getAttribute('href'),
        title: a.getAttribute('title'),
        text: a.textContent.trim(),
        current: a.getAttribute('aria-current') === 'true',
      })));
    expect(links, path).toEqual(expected);
    await expect(strip.locator('.sites-strip__item--current'), path).toHaveCount(1);
    await expect(strip.locator('.sites-strip__item--current'), path).toHaveClass(/sites-strip__item--weekly/);
    // All Things ends the strip, after the list and outside it, in ink, never current here.
    await expect(strip.getByRole('link'), path).toHaveCount(expected.length + 1);
    const all = strip.locator('.sites-strip__list + a.sites-strip__all');
    await expect(all, path).toHaveText(stripAll.label);
    await expect(all, path).toHaveAttribute('href', 'https://thingelstad.xyz/all/?ref=sites-strip-weekly');
    await expect(all, path).toHaveAttribute('title', stripAll.description);
    await expect(all, path).not.toHaveAttribute('aria-current');
    await expect(all, path).toHaveCSS('color', 'rgb(22, 22, 26)');
    await expect(all, path).toHaveCSS('font-weight', '600');
    await expect(all, path).toHaveCSS('text-decoration-line', 'underline');
  }

  // Colour marks from the contract: Another Thing crimson (#b3123f / dark #f58aa3)
  // and Things I've built green (#1d7348 / dark #74d3a0), since 2026-10-22.
  const marks = {};
  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    marks[scheme] = await page.locator('.sites-strip').evaluate((strip) => ({
      ...Object.fromEntries(['another', 'xyz'].map((id) =>
        [id, getComputedStyle(strip.querySelector(`.sites-strip__item--${id} a`)).color])),
      all: getComputedStyle(strip.querySelector('.sites-strip__all')).color,
    }));
  }
  await page.emulateMedia({ colorScheme: 'light' });
  expect(marks).toEqual({
    light: { another: 'rgb(179, 18, 63)', xyz: 'rgb(29, 115, 72)', all: 'rgb(22, 22, 26)' },
    dark: { another: 'rgb(245, 138, 163)', xyz: 'rgb(116, 211, 160)', all: 'rgb(236, 236, 240)' },
  });

  // Phones: one row, no label, and the page stays put. The list scrolls
  // sideways under All Things, which stays in view at the row's right end.
  for (const width of [320, 390, 430]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const layout = await page.locator('.sites-strip').evaluate((strip) => {
      const list = strip.querySelector('.sites-strip__list');
      const all = strip.querySelector('.sites-strip__all');
      const tops = new Set([...strip.querySelectorAll('.sites-strip__item'), all]
        .map((el) => Math.round(el.getBoundingClientRect().top)));
      list.scrollLeft = list.scrollWidth;
      const last = strip.querySelector('.sites-strip__item:last-child a').getBoundingClientRect();
      const listBox = list.getBoundingClientRect();
      const allBox = all.getBoundingClientRect();
      return {
        rows: tops.size,
        labelShown: strip.querySelector('.sites-strip__label').offsetParent !== null,
        listScrolls: list.scrollLeft > 0,
        lastRight: Math.round(last.right),
        listRight: Math.round(listBox.right),
        allLeft: Math.round(allBox.left),
        allRight: Math.round(allBox.right),
        pageWidth: document.documentElement.scrollWidth,
      };
    });
    expect(layout.rows, `${width}px strip rows`).toBe(1);
    expect(layout.labelShown, `${width}px label`).toBe(false);
    expect(layout.listScrolls, `${width}px the list scrolls`).toBe(true);
    expect(layout.lastRight, `${width}px last site after scrolling`).toBeLessThanOrEqual(layout.listRight);
    expect(layout.allLeft, `${width}px All Things after the list`).toBeGreaterThanOrEqual(layout.listRight - 7);
    expect(layout.allRight, `${width}px All Things in view`).toBeLessThanOrEqual(width);
    await expect(page.locator('.sites-strip__all'), `${width}px All Things`).toBeInViewport({ ratio: 1 });
    expect(layout.pageWidth, `${width}px page width`).toBeLessThanOrEqual(width);
  }
});

test("Jamie's h-card, rel=me and the ref on every link to his other sites", async ({ page }) => {
  // Conventions: thingelstad.com AGENTS.md, "Jamie on every site" and
  // "Links between the sites". Built pages only; nothing leaves the machine.
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  const { owner } = require('../../apps/site/_data/sites.json');

  for (const path of ['/', '/archive/', '/archive/353/', '/about/', '/podcast/', '/members/', '/search/', '/topics/']) {
    await page.goto(path, { waitUntil: 'domcontentloaded' });
    const me = await page.locator('head link[rel="me"]').evaluateAll((els) => els.map((l) => l.getAttribute('href')));
    expect(me, path).toEqual(owner.rel_me);
    const card = page.locator('.site-footer a.h-card');
    await expect(card, path).toHaveCount(1);
    await expect(card, path).toHaveAttribute('href', owner.url); // identity link: no ref
    await expect(card, path).toHaveAttribute('rel', 'me author');
    await expect(card.locator('img.u-photo'), path).toHaveAttribute('src', owner.avatar);
    await expect(card.locator('.p-name'), path).toHaveText(owner.name);
    // An explicit url: u-photo turns off the url mf2 would imply from the href.
    await expect(card.locator('data.u-url'), path).toHaveAttribute('value', owner.url);
    await expect(card.locator('data.p-note'), path).toHaveAttribute('value', owner.note);
    // Template links to Jamie's other sites carry a weekly ref (the strip keeps
    // its own sites-strip-weekly). Issue text and its audio chapters are content
    // and are left as written.
    const bare = await page.locator('a[href*=".thingelstad.com"]').evaluateAll((els) => els
      .filter((a) => !a.closest('.issue-content, .issue-chapters-section, .faq-page'))
      .filter((a) => !a.classList.contains('h-card'))
      .map((a) => a.getAttribute('href'))
      .filter((href) => /^https:\/\/(www|thingy|another)\.thingelstad\.com/.test(href))
      .filter((href) => !/[?&]ref=(weekly|sites-strip-weekly)\b/.test(href)));
    expect(bare, path).toEqual([]);
  }

  await page.goto('/archive/353/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.issue-byline-name a')).toHaveAttribute('href', `${owner.url}?ref=weekly-byline`);
  await expect(page.locator('.issue-byline-avatar')).toHaveAttribute('src', owner.avatar);
  await expect(page.locator('.issue-action-explore')).toHaveAttribute('href', /\/chat\/\?issue=353&ref=weekly-issue$/);
  // Thingy is in the sites strip, so the header nav no longer links it (Jamie, 2026-10-22).
  await expect(page.locator('.site-nav a[href*="thingy"]')).toHaveCount(0);
  await page.goto('/podcast/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('a[href="https://another.thingelstad.com/?ref=weekly-podcast"]')).toHaveCount(1);
});

test('legacy Thingy URL redirects to standalone chat', async ({ page }) => {
  await page.route('https://thingy.thingelstad.com/chat/?prompt=RSS', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><title>Thingy Chat</title><h1>Thingy Chat</h1>',
    });
  });

  await page.goto('/thingy/?prompt=RSS#sources');

  await expect(page).toHaveURL('https://thingy.thingelstad.com/chat/?prompt=RSS#sources');
  await expect(page.locator('h1')).toHaveText('Thingy Chat');
});

test('old librarian URL redirects to standalone chat', async ({ page }) => {
  await page.route('https://thingy.thingelstad.com/chat/', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><title>Thingy Chat</title><h1>Thingy Chat</h1>',
    });
  });

  await page.goto('/librarian/');

  await expect(page).toHaveURL('https://thingy.thingelstad.com/chat/');
  await expect(page.locator('h1')).toHaveText('Thingy Chat');
});

test('issue text and RSS carry no generated-file notice', async ({ request }) => {
  // 294 is a back-catalogue page re-rendered by WT Builder; 351 was authored there.
  for (const path of ['/archive/294.txt', '/archive/351.txt', '/rss']) {
    const res = await request.get(path);
    expect(res.ok(), path).toBeTruthy();
    const text = await res.text();
    expect(text, path).not.toContain('Generated by');
    expect(text, path).not.toContain('do not edit directly');
  }
});

// Outbound links carry the issue, never the reader (Jamie, 2026-12-06): the
// page, its chapters and the RSS full text, built from issue pages that keep
// the URLs as written (lib/outbound.js). The links feed is for programs and
// stays clean.
test('an issue tags its outbound links with the issue, and its links feed does not', async ({ page, request }) => {
  const tags = (n, medium = 'web') => `ref=weekly-thing-${n}&utm_source=weekly-thing-${n}&utm_medium=${medium}&utm_campaign=weekly-thing-${n}`;
  const searls = 'https://doc.searls.com/2026/04/24/the-other-reasons-why-podcasting-is-hot/';
  await page.goto('/archive/346/');
  const content = page.locator('.issue-content');
  await expect(content.locator(`a[href="${searls}?${tags(346)}"]`).first()).toBeAttached();
  // YouTube is an embed's URL, and the newsletter's own pages are navigation.
  await expect(content.locator('a[href="https://www.youtube.com/watch?v=Zi_XLOBDo_Y"]')).toBeAttached();
  await expect(content.locator('a[href="https://weekly.thingelstad.com/thingy/"]')).toBeAttached();

  await page.goto('/archive/351/');
  await expect(page.locator(`a.issue-chapter-title[href="https://a16z.com/the-incumbents-are-coming/?${tags(351)}"]`)).toBeAttached();

  const podcast = await (await request.get('/podcast.xml')).text();
  expect(podcast).toContain(`https://a16z.com/the-incumbents-are-coming/?${tags(351, 'podcast')}`.replace(/&/g, '&amp;'));
  // The RSS feed's full text: escaped twice, as every HTML-in-XML field is.
  const rss = await (await request.get('/rss')).text();
  const newest = (await (await request.get('/feed.json')).json()).items[0].url.match(/archive\/(\d+)\//)[1];
  expect(rss).toContain(`?${tags(newest).replace(/&/g, '&amp;amp;')}&quot;`);

  const links = await (await request.get('/archive/346/links.xml')).text();
  expect(links).toContain(`<link href="${searls}"/>`);
  expect(links).not.toContain('utm_');

  // The issue page in the repository keeps the URL as written.
  const source = await (await request.get('/archive/346.txt')).text();
  expect(source).not.toContain('ref=weekly-thing-346');
});

test('the JSON Feed carries every issue the Atom feed does', async ({ request }) => {
  const feed = await (await request.get('/feed.json')).json();
  const atom = await (await request.get('/feed.xml')).text();
  const atomIds = [...atom.matchAll(/<id>([^<]+\/archive\/[^<]+)<\/id>/g)].map((match) => match[1]);
  expect(feed.version).toBe('https://jsonfeed.org/version/1.1');
  expect(feed.feed_url).toBe('https://weekly.thingelstad.com/feed.json');
  expect(feed.items.map((item) => item.id)).toEqual(atomIds);
  const archive = await (await request.get('/archive.json')).json();
  expect(feed.items).toHaveLength(archive.total_issues);
  for (const item of feed.items) {
    expect(item.url, item.id).toBe(item.id);
    expect(Date.parse(item.date_published), item.id).not.toBeNaN();
    if (item.content_html) expect(item.content_html, item.id).toContain('/feed/');
  }
});

test('feeds escape text twice inside HTML content, once where it is plain text', async ({ page, request }) => {
  // A reader XML-decodes Atom type="html" content and RSS <description>, then
  // reads what is left as HTML, so WT3's "Gary Gygax D&D" must decode to
  // D&amp;D there (open-web audit G5, 2026-10-25). Atom type="text"
  // summaries and itunes:summary are plain text and decode to D&D.
  const paths = ['/feed.xml', '/podcast.xml', '/archive/101/links.xml', '/archive/103/links.xml', '/archive/105/links.xml', '/archive/134/links.xml'];
  const xml = [];
  for (const path of paths) {
    const res = await request.get(path);
    expect(res.ok(), path).toBeTruthy();
    xml.push(await res.text());
  }
  const got = await page.evaluate((sources) => {
    const docs = sources.map((s) => new DOMParser().parseFromString(s, 'application/xml'));
    const tag = (el, name) => el.getElementsByTagName(name)[0];
    // Text left bare once the HTML is read: an & that starts no character
    // reference, or a < that starts no tag.
    const bare = (html) => /&(?![A-Za-z][A-Za-z0-9]*;|#\d+;|#x[0-9A-Fa-f]+;)|<(?![A-Za-z/!])/.test(html);
    const text = (html) => new DOMParser().parseFromString(html, 'text/html').body.textContent;
    const [atom, podcast, ...links] = docs;
    const htmlContent = [atom, ...links].flatMap((d) => [...d.getElementsByTagName('content')]
      .filter((c) => c.getAttribute('type') === 'html').map((c) => c.textContent));
    const descriptions = [...podcast.getElementsByTagName('item')].map((i) => tag(i, 'description').textContent);
    const wt3 = [...atom.getElementsByTagName('entry')].find((e) => tag(e, 'id').textContent.endsWith('/archive/3/'));
    const item3 = [...podcast.getElementsByTagName('item')].find((i) => tag(i, 'link').textContent.endsWith('/archive/3/'));
    const lidar = htmlContent.find((c) => c.includes('Crappy Range Imaging'));
    return {
      parseErrors: docs.map((d) => d.getElementsByTagName('parsererror').length),
      htmlCount: htmlContent.length + descriptions.length,
      bare: [...htmlContent, ...descriptions].filter(bare),
      atomContent: tag(wt3, 'content').textContent,
      atomContentText: text(tag(wt3, 'content').textContent),
      atomSummary: tag(wt3, 'summary').textContent,
      podcastDescription: tag(item3, 'description').textContent,
      podcastDescriptionText: text(tag(item3, 'description').textContent),
      itunesSummary: item3.getElementsByTagNameNS('http://www.itunes.com/dtds/podcast-1.0.dtd', 'summary')[0].textContent,
      lidar,
      lidarText: text(lidar),
    };
  }, xml);
  expect(got.parseErrors).toEqual(paths.map(() => 0));
  expect(got.htmlCount).toBeGreaterThan(700);
  expect(got.bare).toEqual([]);
  expect(got.atomContent).toContain('Gary Gygax D&amp;D,');
  expect(got.atomContentText).toContain('Gary Gygax D&D,');
  expect(got.atomSummary).toContain('Gary Gygax D&D,');
  expect(got.podcastDescription).toContain('Gary Gygax D&amp;D,');
  expect(got.podcastDescriptionText).toContain('Gary Gygax D&D,');
  expect(got.itunesSummary).toContain('Gary Gygax D&D,');
  expect(got.lidar).toContain('for &lt; $175');
  expect(got.lidarText).toContain("for < $175, But Still No Moore's Law");
});

test('an issue\'s links feed names entries by tag: ids and prints headings as text', async ({ request }) => {
  // The ids were addresses under /archive/N/links/, which is no page, so
  // crawlers that read the feed fetched each one: about 6,000 404s a day by
  // 2026-11-23. The "From" line printed the heading's Markdown source.
  const res = await request.get('/archive/346/links.xml');
  expect(res.ok()).toBeTruthy();
  const xml = await res.text();
  const ids = [...xml.matchAll(/<id>([^<]+)<\/id>/g)].map((match) => match[1]);
  const entries = xml.split('<entry>').length - 1;
  expect(entries).toBeGreaterThan(10);
  expect(ids[0]).toBe('tag:weekly.thingelstad.com,2026:wt346-links');
  expect(ids.slice(1)).toEqual(Array.from({ length: entries }, (_, i) => `tag:weekly.thingelstad.com,2026:wt346-link-${i + 1}`));
  expect(xml).not.toMatch(/archive\/346\/links\//);
  expect(xml).toContain('<summary type="text">From "The Other Reasons Why Podcasting is Hot" in Weekly Thing 346');
  expect(xml).toContain('From "&lt;a href="https://doc.searls.com/2026/04/24/the-other-reasons-why-podcasting-is-hot/"&gt;The Other Reasons Why Podcasting is Hot&lt;/a&gt;" in');
  expect(xml).not.toContain('](');
  // The feed is still what a program reads for an issue's links: each entry's
  // own link is the outside page, and the issue page still advertises it.
  expect(xml).toContain('<link href="https://doc.searls.com/2026/04/24/the-other-reasons-why-podcasting-is-hot/"/>');
  const page = await (await request.get('/archive/346/')).text();
  expect(page).toContain('<link rel="alternate" type="application/atom+xml" title="Links from WT346" href="/archive/346/links.xml">');
});

test('archive.json is listed in llms.txt, never advertised as a feed', async ({ request }) => {
  // application/json is JSON Feed 1.0's discovery type, so a head link let a
  // reader offer the archive index as a feed (open-web audit G4, 2026-10-25).
  for (const path of ['/', '/archive/', '/archive/353/', '/podcast/', '/topics/']) {
    const head = (await (await request.get(path)).text()).split('</head>')[0];
    expect(head, path).not.toContain('/archive.json');
    expect(head, path).not.toMatch(/<link rel="alternate" type="application\/json"/);
    expect(head, path).toContain('<link rel="alternate" type="application/feed+json" title="Weekly Thing" href="/feed.json">');
  }
  const llms = await (await request.get('/llms.txt')).text();
  expect(llms).toMatch(/^- \[[^\]]+\]\(https:\/\/weekly\.thingelstad\.com\/archive\.json\): \S/m);
});

test('what the site says about the newsletter is true', async ({ page, request }) => {
  // The content audit's facts table, 2026-11-06. A year is a full year, and the
  // sections are the ones issues have now. "Every weekend" and "this weekend" stay
  // on purpose (Jamie, 2026-11-06: "breaks are exceptions").
  await page.goto('/');
  const home = await page.locator('main').innerText();
  expect(home).not.toMatch(/unbroken|sources read/i);
  const { fullYearsBetween } = require('../../apps/site/lib/siteTime.js');
  const newestIssue = (await (await request.get('/feed.json')).json()).items[0];
  const years = fullYearsBetween('2017-05-13', newestIssue.date_published);
  const issueCount = await page.locator('.p-issue-count').getAttribute('value');
  const yearsCard = page.locator('.home-num', { hasText: 'years running' });
  await expect(yearsCard.locator('.home-num-value')).toHaveText(String(years));
  await expect(page.locator('.home-prop-tag')).toHaveText(['Currently', 'Notable', 'Journal', 'Briefly', 'Haiku', 'Echoes']);
  await expect(page.locator('.home-prop-list')).not.toContainText(/Featured|a dozen|\d.\d stories/i);

  await page.goto('/about/');
  await expect(page.locator('.about-lede')).toContainText(`${years} years`);

  await page.goto('/search/');
  await expect(page.locator('.search-tip-cta')).toContainText('You can ask Thingy');
  await expect(page.locator('.search-title')).toContainText(`${years} years`);

  await page.goto('/archive/');
  await expect(page.locator('.archive-hero-title')).toContainText(`${years} years`);

  await page.goto('/faq/');
  const faq = await page.locator('main').innerText();
  expect(faq).not.toMatch(/Selected issues|bidirectionally|Just Jamie|digital citizenship/);
  expect(faq).toContain(`over ${years} years`);
  expect(faq).toContain('Every issue has a Listen control');
  expect(faq).toContain('writes the Supporting Membership section and Echoes');

  await page.goto('/topics/');
  const lede = await page.locator('.topics-index-lede').innerText();
  expect(lede).toContain(`${years} years`);
  const fewest = Number(lede.match(/appears in (\d+) or more issues/)[1]);
  const graph = require('../../data/librarian/graph.json');
  expect(fewest).toBe(Math.min(...graph.topics.map((topic) => topic.issues.length)));

  const llms = await (await request.get('/llms.txt')).text();
  expect(llms).toContain(`- Years active: ${years}`);
  expect(llms).toContain(`- Total issues: ${issueCount}`);
  expect(llms).toContain('- **Echoes**');
  expect(llms).toMatch(/\*\*Featured\*\*.*WT309/);
});

test('the podcast page and feed are in the sitemap and in llms.txt', async ({ request }) => {
  // Open-web audit G6 and G7, 2026-10-25: /podcast/ is indexable, and was in
  // neither file.
  const sitemap = await (await request.get('/sitemap.xml')).text();
  const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
  for (const path of ['/', '/archive/', '/topics/', '/about/', '/members/', '/search/', '/faq/', '/podcast/']) {
    expect(locs, path).toContain(`https://weekly.thingelstad.com${path}`);
  }
  expect(await (await request.get('/podcast/')).text()).not.toContain('name="robots"');
  // llmstxt.org list items: [name](url): note
  const llms = await (await request.get('/llms.txt')).text();
  expect(llms).toMatch(/^- \[Podcast feed\]\(https:\/\/weekly\.thingelstad\.com\/podcast\.xml\): \S/m);
  expect(llms).toMatch(/^- \[Podcast\]\(https:\/\/weekly\.thingelstad\.com\/podcast\/\): \S/m);
});

test('every sitemap url has a W3C lastmod from the content, never the build time', async ({ request }) => {
  // Google reads <lastmod> only where it is accurate (2026-10-28): issues
  // carry their page's last commit, the hand-written pages their sources'
  // last commit or the newest issue they show (_data/pageEdited.js).
  const sitemap = await (await request.get('/sitemap.xml')).text();
  const urls = [...sitemap.matchAll(/<url>([\s\S]*?)<\/url>/g)].map((match) => match[1]);
  expect(urls.length).toBeGreaterThan(300);
  const w3c = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;
  const now = Date.now();
  const stamps = new Set();
  for (const url of urls) {
    const loc = /<loc>([^<]+)<\/loc>/.exec(url)?.[1];
    const lastmod = /<lastmod>([^<]+)<\/lastmod>/.exec(url)?.[1];
    expect(lastmod, loc).toMatch(w3c);
    const time = Date.parse(lastmod);
    expect(time, loc).toBeLessThanOrEqual(now);
    expect(time, loc).toBeGreaterThan(Date.parse('2017-05-01'));
    stamps.add(lastmod);
  }
  // A build-time stamp would make them all one value. Repair rounds commit
  // many issues at once, so the archive holds a few dozen distinct dates.
  expect(stamps.size).toBeGreaterThan(10);
});

test('the IndexNow key file is served as the bare key and listed nowhere', async ({ request }) => {
  const { KEY } = await import('../../scripts/indexnow.mjs');
  const keyFile = await request.get(`/${KEY}.txt`);
  expect(keyFile.status()).toBe(200);
  expect(await keyFile.text()).toBe(KEY);
  for (const path of ['/sitemap.xml', '/llms.txt', '/feed.xml', '/feed.json', '/rss', '/pagefind/pagefind-entry.json']) {
    expect(await (await request.get(path)).text(), path).not.toContain(KEY);
  }
});

test('llms.txt reads in the llmstxt.org reference parser: one link per line under every heading', async ({ request }) => {
  // The reference parser (llms-txt's parse_llms_file) starts a section at every
  // line beginning "##" and reads each non-empty line under it as
  // "- [name](url): note". One line without a link fails the whole file, a
  // second link on a line is dropped, and a name ends at its first "]". Prose
  // goes above the first "##", under the title and summary (2026-10-25).
  const llms = await (await request.get('/llms.txt')).text();
  const lines = llms.split('\n');
  const first = lines.findIndex((line) => line.startsWith('##'));
  expect(first).toBeGreaterThan(0);
  expect(lines[0]).toMatch(/^# \S/);
  expect(lines.slice(1, first).filter((line) => line.startsWith('#')), 'headings above the first ##').toEqual([]);
  const sections = {};
  const bad = [];
  let current;
  for (const line of lines.slice(first)) {
    if (line.startsWith('#')) {
      if (!/^## \S/.test(line)) bad.push(line);
      current = line.replace(/^#+\s*/, '');
      sections[current] = 0;
    } else if (line.trim()) {
      if (/^- \[[^[\]]+\]\(https?:[^)\s]+\)(: \S.*)?$/.test(line) && line.split('](').length === 2) {
        sections[current] += 1;
      } else {
        bad.push(line);
      }
    }
  }
  expect(bad, 'lines under a heading that are not one "- [name](url): note" item').toEqual([]);
  expect(Object.keys(sections)).toEqual(['Core Files', 'Recent Issues', 'Site Pages', 'Optional']);
  expect(sections['Recent Issues']).toBe(12);
  const archive = await (await request.get('/archive.json')).json();
  expect(sections.Optional).toBe(archive.total_issues);
});

test('a transcript that is not there is said, never an empty panel', async ({ page }) => {
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  await page.route(/\.vtt$/, (route) =>
    route.fulfill({ status: 404, contentType: 'text/plain', headers: { 'Access-Control-Allow-Origin': '*' }, body: 'Not found' }),
  );
  await page.goto('/archive/351/', { waitUntil: 'domcontentloaded' });
  await page.locator('.issue-transcript summary').click();
  await expect(page.locator('.issue-transcript-body')).toHaveText('The transcript could not be loaded.');
});

test('the transcript panel shows WebVTT escapes as the characters they stand for, never as markup', async ({ page }) => {
  // WT Builder writes cue text with the standard WebVTT escapes (&amp; &lt;
  // &gt;); the panel decodes them and still sets each cue as text. Nothing
  // leaves the machine: every request off 127.0.0.1 is refused, and the
  // .vtt is served here.
  const vtt = [
    'WEBVTT',
    '',
    '00:00:00.000 --> 00:00:02.000',
    '<v Jamie>Procter &amp; Gamble say 3 &lt; 4, and &lt;b&gt;this&lt;/b&gt; is not bold --&gt; ever.',
    '',
    '00:00:02.000 --> 00:00:03.000',
    '<v Thingy>&lt;img src=x onerror="window.pwned=1"&gt; and &amp;amp; stays one escape.',
    '',
  ].join('\n');
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  await page.route(/\.vtt$/, (route) =>
    route.fulfill({ status: 200, contentType: 'text/vtt', headers: { 'Access-Control-Allow-Origin': '*' }, body: vtt }),
  );

  await page.goto('/archive/351/', { waitUntil: 'domcontentloaded' });
  await page.locator('.issue-transcript summary').click();

  const cues = page.locator('.issue-transcript-body .issue-cue > span:last-child');
  await expect(cues).toHaveText([
    'Procter & Gamble say 3 < 4, and <b>this</b> is not bold --> ever.',
    '<img src=x onerror="window.pwned=1"> and &amp; stays one escape.',
  ]);
  await expect(page.locator('.issue-transcript-body b')).toHaveCount(0);
  await expect(page.locator('.issue-transcript-body img[src="x"]')).toHaveCount(0);
  expect(await page.evaluate(() => window.pwned)).toBeUndefined();
});

test('Thingy wears his concert outfit on the Membership lines of a transcript, and only there', async ({ page }) => {
  // WT354's chapters: Supporting Membership runs 636.563 to 673.002. A hand-off
  // from Jamie opens the chapter, and Echoes later is Thingy in his usual self.
  const vtt = [
    'WEBVTT',
    '',
    '00:10:36.563 --> 00:10:39.020',
    '<v Jamie>Next, a word about membership, from Thingy.',
    '',
    '00:10:39.620 --> 00:10:40.678',
    '<v Thingy>Hello, this is Thingy.',
    '',
    '00:10:41.178 --> 00:11:11.602',
    '<v Thingy>A word about membership.',
    '',
    '00:11:13.002 --> 00:11:14.442',
    '<v Jamie>Now, the Journal section.',
    '',
    '00:18:33.900 --> 00:18:37.500',
    '<v Thingy>Echoes from the archive.',
    '',
  ].join('\n');
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  await page.route(/\.vtt$/, (route) =>
    route.fulfill({ status: 200, contentType: 'text/vtt', headers: { 'Access-Control-Allow-Origin': '*' }, body: vtt }),
  );

  await page.goto('/archive/354/', { waitUntil: 'domcontentloaded' });
  await page.locator('.issue-transcript summary').click();

  await expect(page.locator('.issue-transcript-body .issue-cue')).toHaveCount(5);
  // One label for the run of two Membership lines, then Echoes gets its own.
  const avatars = page.locator('.issue-transcript-body .issue-cue-avatar');
  await expect(avatars).toHaveCount(2);
  await expect(avatars.nth(0)).toHaveAttribute('src', '/img/thingy-concert-avatar.png');
  await expect(avatars.nth(1)).toHaveAttribute('src', '/img/thingy.png');
  const loaded = await avatars.nth(0).evaluate((img) => img.decode().then(() => img.naturalWidth));
  expect(loaded).toBeGreaterThan(0);
});

test('Thingy appears where he has a job, follows his home, and stays off Jamie\'s pages', async ({ page }) => {
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  const support = require('../../apps/site/_data/support.json');

  // He hosts the Members page, from the Concert, with figures from their owner.
  await page.goto('/members/', { waitUntil: 'domcontentloaded' });
  const host = page.locator('.thingy-host');
  await expect(host.locator('img')).toHaveAttribute('src', /\/character\/latest\/poses\/concert-present\.webp$/);
  await expect(host.locator('h1')).toContainText(`$${support.yearly_price} a year`);
  await expect(host.locator('h1')).toContainText(`all of it goes to ${support.current.short_name}`);
  await expect(host).toContainText('I’m Thingy');
  await expect(host.locator('a[href="#join"]')).toHaveCount(1);
  await expect(page.locator('#join .support-how-grid')).toHaveCount(1);
  const record = page.locator('.support-table');
  for (const org of support.past.filter((o) => o.amount_raised)) {
    const raised = org.amount_raised.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    await expect(record.locator('tr', { hasText: org.nonprofit })).toContainText(`$${raised}`);
    await expect(record.locator('tr', { hasText: org.nonprofit })).toContainText(`${org.year}`);
  }
  // A why is Jamie's own words, set apart and linked.
  await expect(page.locator('.thingy-quote').first()).toHaveText(support.current.why.quote);
  await expect(page.locator(`.thingy-quote-source a[href="${support.current.why.url}"]`)).toHaveCount(1);

  // An issue's two boxes are his two jobs: Membership the Concert, Echoes the Library.
  await page.goto('/archive/354/', { waitUntil: 'domcontentloaded' });
  const faces = await page.locator('.issue-content .from-thingy-label').evaluateAll((labels) =>
    labels.map((label) => getComputedStyle(label, '::before').backgroundImage));
  expect(faces).toHaveLength(2);
  expect(faces[0]).toContain('/character/latest/poses/concert-present.webp');
  expect(faces[1]).toContain('/character/latest/poses/library-hello-idle.webp');

  // The front page and About are Jamie's, in his words and with his face.
  for (const path of ['/', '/about/']) {
    await page.goto(path, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.thingy-head, .thingy-figure, .thingy-host')).toHaveCount(0);
  }
});

test('a firewalled address is told it is under review, on subscribe and on check', async ({ page }) => {
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  await standIn(page);
  const review = 'This email address was flagged as suspicious and has been recorded for review. It isn’t subscribed yet.';
  let checkAnswer = { status: 200, body: { status: 'not_found' } };
  await page.route('https://librarian.thingelstad.com/auth', (route) => {
    const { action } = route.request().postDataJSON();
    const answer = action === 'check' ? checkAnswer : { status: 200, body: { status: 'needs_jamie', subscriber_status: 'blocked', error: review } };
    return route.fulfill({ status: answer.status, contentType: 'application/json', body: JSON.stringify(answer.body) });
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const form = page.locator('.subscribe-shell').first();
  const status = form.locator('.subscribe-status');
  await form.locator('input[type="email"]').fill('flagged@example.com');
  await form.locator('button[type="submit"]').click();
  await expect(status).toContainText('recorded for review');
  await expect(status).not.toContainText('Check your inbox');

  checkAnswer = { status: 403, body: { status: 'inactive', under_review: true, error: review } };
  await form.locator('input[type="email"]').fill('flagged2@example.com');
  await form.locator('button[type="submit"]').click();
  await expect(status).toContainText('recorded for review');
  await expect(form.getByRole('button', { name: 'Resubscribe' })).toHaveCount(0);
});

test('the home page draws three reader quotes and three issue excerpts on each visit', async ({ browser }) => {
  const quotes = require('../../apps/site/_data/quotes.json');
  const samples = require('../../apps/site/_data/voiceSamples.json');
  const visibleTexts = (page, selector) => page.locator(selector).evaluateAll((els) =>
    els.filter((el) => el.offsetParent !== null).map((el) => el.querySelector('p').textContent.trim()));

  // Without JavaScript the featured quotes and the first excerpts show.
  const noJs = await browser.newContext({ javaScriptEnabled: false });
  const plain = await noJs.newPage();
  await plain.goto('/', { waitUntil: 'domcontentloaded' });
  const featured = quotes.filter((q) => q.featured).slice(0, 3).map((q) => `“${q.text}”`);
  expect(await visibleTexts(plain, '.home-readers-quotes > .home-q')).toEqual(featured);
  expect(await visibleTexts(plain, '.home-voice-grid > .home-voice-card'))
    .toEqual(samples.slice(0, 3).map((s) => `“${s.text}”`));
  await noJs.close();

  // With it, every quote is in the page, three show, and the wide lead slot
  // gets a long one. Pin Math.random so the draw is a known one.
  const js = await browser.newContext();
  const page = await js.newPage();
  await page.addInitScript(() => { Math.random = () => 0; });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  expect(await page.locator('.home-readers-quotes > .home-q').count()).toBe(quotes.length);
  expect(await page.locator('.home-voice-grid > .home-voice-card').count()).toBe(samples.length);
  const shown = await visibleTexts(page, '.home-readers-quotes > .home-q');
  expect(shown).toHaveLength(3);
  expect(shown[0].length).toBeGreaterThanOrEqual(90 + 2);
  expect(shown).not.toEqual(featured);
  expect(await visibleTexts(page, '.home-voice-grid > .home-voice-card')).toHaveLength(Math.min(3, samples.length));
  await js.close();
});

test('an issue shares its own card, a topic its cover, every other page the newsletter card', async ({ request }) => {
  const shared = async (path) => {
    const html = await (await request.get(path)).text();
    return {
      image: html.match(/<meta property="og:image" content="([^"]*)"/)?.[1],
      card: html.match(/<meta name="twitter:card" content="([^"]*)"/)?.[1],
    };
  };
  const home = await shared('/');
  expect(home.image).toMatch(/^https:\/\/cards\.thingelstad\.com\/weekly\/index\.png\?v=[0-9a-f]{10}$/);
  expect(home.card).toBe('summary_large_image');
  for (const path of ['/about/', '/faq/', '/members/', '/topics/']) {
    expect(await shared(path), path).toEqual(home);
  }
  // A topic page shows its own newest cover; WT351 carries its own.
  const topics = await (await request.get('/topics/')).text();
  const topic = topics.match(/href="(\/topics\/[^"/]+\/)"/)[1];
  expect((await shared(topic)).image, topic).toMatch(/^https:\/\/files\.thingelstad\.com\//);
  // Every issue, cover or not, shares its card from cards.thingelstad.com,
  // which reads the page's h-entry below.
  for (const n of [351, 1]) {
    const issue = await shared(`/archive/${n}/`);
    expect(issue.image, `WT${n}`).toMatch(new RegExp(`^https://cards\\.thingelstad\\.com/weekly/archive/${n}\\.png\\?v=[0-9a-f]{10}$`));
    expect(issue.card, `WT${n}`).toBe('summary_large_image');
  }
});

test('an issue page is an h-entry the card maker can read', async ({ page }) => {
  await page.goto('/archive/351/');
  const entry = page.locator('.h-entry');
  await expect(entry).toHaveCount(1);
  await expect(entry.locator('.p-name')).toHaveText(/\S/);
  await expect(entry.locator('.dt-published')).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}/);
  await expect(entry.locator('.p-summary')).toHaveText(/\S/);
  await expect(entry.locator('.u-url')).toHaveAttribute('value', 'https://weekly.thingelstad.com/archive/351/');
  await expect(entry.locator('.u-featured')).toHaveAttribute('value', 'https://files.thingelstad.com/weekly-thing/351/cover.jpg');
  await expect(entry.locator('.p-link-count')).toHaveAttribute('value', /^[1-9]\d*$/);
  await expect(entry.locator('.p-journal-count')).toHaveAttribute('value', /^\d+$/);
  // WT1 has no cover: no u-featured, so its card is the plain one.
  await page.goto('/archive/1/');
  await expect(page.locator('.h-entry .u-featured')).toHaveCount(0);
  await expect(page.locator('.h-entry .p-link-count')).toHaveAttribute('value', /^[1-9]\d*$/);
});

test('the front page shows the newest issue as the card it shares, its controls under it', async ({ request }) => {
  const home = await (await request.get('/')).text();
  const [, href, src] = home.match(/<a href="(\/archive\/\d+\/)" class="home-issue-card">\s*<img src="([^"]*)"/);
  const issue = await (await request.get(href)).text();
  // The same URL the issue names, so the card maker draws it once for both.
  expect(src).toBe(issue.match(/<meta property="og:image" content="([^"]*)"/)[1]);
  expect(src).toMatch(/^https:\/\/cards\.thingelstad\.com\/weekly\/archive\/\d+\.png\?v=[0-9a-f]{10}$/);
  expect(home).toMatch(/<img src="https:\/\/cards[^"]*" width="1200" height="630" alt="WT\d+[^"]+"/);
  const actions = home.match(/<p class="home-issue-actions">([\s\S]*?)<\/p>/)[1];
  expect(actions).toContain('home-issue-action-read');
  expect(actions).toContain('home-issue-action-chat');
});

test('the front page is an h-feed the card maker can read', async ({ page }) => {
  await page.goto('/');
  const feed = page.locator('.h-feed');
  await expect(feed).toHaveCount(1);
  await expect(feed.locator('data.p-name')).toHaveAttribute('value', 'Weekly Thing');
  await expect(feed.locator('.p-kicker')).toHaveText(/\S/);
  // The hero line keeps its breaks and its accent: the card draws both.
  await expect(feed.locator('.e-summary br')).not.toHaveCount(0);
  await expect(feed.locator('.e-summary em')).not.toHaveCount(0);
  await expect(feed.locator('.u-featured')).toHaveAttribute('value', /^https:\/\/files\.thingelstad\.com\/weekly-thing\/\d+\/cover\.jpg$/);
  await expect(feed.locator('.p-issue-count')).toHaveAttribute('value', /^[1-9]\d*$/);
  await expect(feed.locator('.p-link-count')).toHaveAttribute('value', /^[1-9]\d*$/);
  // No h-entry inside it: the card maker reads the feed's own properties.
  await expect(feed.locator('.h-entry')).toHaveCount(0);
});

test('the archive opens on the newest year with an issue, in January before one too', async ({ page, request }) => {
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  const newest = (await (await request.get('/archive/')).text()).match(/<section class="archive-year" data-year="(\d+)"/)[1];
  // A new year with no issue yet: the calendar's year is not in the archive.
  await page.clock.setFixedTime(new Date(`${Number(newest) + 1}-01-03T12:00:00-06:00`));
  const shown = page.locator('.archive-year:visible');
  for (const [path, year] of [['/archive/', newest], ['/archive/?year=1999', newest], ['/archive/?year=2019', '2019']]) {
    await page.goto(path, { waitUntil: 'domcontentloaded' });
    await expect(shown, path).toHaveCount(1);
    await expect(shown, path).toHaveAttribute('data-year', year);
    await expect(page.locator('.archive-year-tab.is-active'), path).toHaveAttribute('data-year', year);
  }
  await page.locator('.archive-year-tab[data-year="all"]').click();
  expect(await shown.count()).toBeGreaterThan(5);
  await page.locator('.archive-year-tab[data-year="2018"]').click();
  await page.goBack();
  await page.goBack();
  await expect(shown).toHaveAttribute('data-year', '2019');
});

test('the winter break shows on the home and signed-up pages, and ends by itself at midnight Central on January 16', async ({ page }) => {
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  const line = page.locator('.home-cta-title');
  const expects = page.locator('.subscribed-step', { hasText: 'What to expect' }).locator('p');
  const breakLine = 'I’m on my winter break: the next issue arrives January 16.';
  for (const [now, inBreak] of [['2026-12-24T12:00:00-06:00', true], ['2027-01-15T23:59:59-06:00', true], ['2027-01-16T00:00:00-06:00', false], ['2027-07-01T12:00:00-05:00', false]]) {
    await page.clock.setFixedTime(new Date(now));
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(line, now).toHaveText(inBreak ? 'Read along from January 16.' : 'Read along this weekend.');
    await page.goto('/subscribed/', { waitUntil: 'domcontentloaded' });
    await expect(expects, now).toHaveText(new RegExp(`typically Saturday\\. ${inBreak ? `${breakLine} ` : ''}Each issue`));
  }
});

test('the archive and each topic page are h-feeds with an h-entry per issue', async ({ page, request }) => {
  // Open-web audit G8, 2026-10-25: classes on the rows already there, so
  // IndieWeb readers can follow the lists. Nothing readers see changes.
  const rowsOf = (feed) => feed.locator('.h-entry').evaluateAll((els) => els.map((el) => ({
    name: el.querySelector('a.u-url.p-name')?.textContent.trim(),
    url: el.querySelector('a.u-url.p-name')?.getAttribute('href'),
    published: el.querySelector('time.dt-published')?.getAttribute('datetime'),
    summary: el.querySelectorAll('.p-summary').length,
    nested: el.querySelectorAll('.h-entry, .h-feed, .h-card').length,
  })));
  const expectRows = (rows) => {
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.name, row.url).toMatch(/\S/);
      expect(row.url).toMatch(/^\/archive\/[^/]+\/$/);
      expect(row.published, row.url).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(row.nested, row.url).toBe(0);
    }
  };

  const archive = await (await request.get('/archive.json')).json();
  await page.goto('/archive/', { waitUntil: 'domcontentloaded' });
  const feed = page.locator('.h-feed');
  await expect(feed).toHaveCount(1);
  await expect(feed.locator(':scope > data.p-name')).toHaveAttribute('value', 'Archive — Weekly Thing');
  const rows = await rowsOf(feed);
  expectRows(rows);
  // Every issue, newest first, each with its dek when it has one.
  expect(rows.map((row) => `${archive.url}${row.url}`)).toEqual(archive.issues.map((issue) => issue.url));
  expect(rows.map((row) => row.summary)).toEqual(archive.issues.map((issue) => (issue.description ? 1 : 0)));

  const topics = await (await request.get('/topics/')).text();
  const topic = topics.match(/href="(\/topics\/[^"/]+\/)"/)[1];
  await page.goto(topic, { waitUntil: 'domcontentloaded' });
  const topicFeed = page.locator('.h-feed');
  await expect(topicFeed, topic).toHaveCount(1);
  await expect(topicFeed.locator('h1.p-name'), topic).toHaveText(/\S/);
  const topicRows = await rowsOf(topicFeed);
  expectRows(topicRows);
  expect(topicRows, topic).toHaveLength(await page.locator('.archive-entry').count());
});

test('topic pages are for people: noindex, follow; the index and issues stay indexed', async ({ request }) => {
  const robots = async (path) => (await (await request.get(path)).text()).match(/<meta name="robots" content="([^"]*)">/)?.[1];
  const topics = await (await request.get('/topics/')).text();
  const topic = topics.match(/href="(\/topics\/[^"/]+\/)"/)[1];
  expect(await robots(topic), topic).toBe('noindex, follow');
  for (const path of ['/', '/topics/', '/archive/', '/archive/351/']) {
    expect(await robots(path), path).toBeUndefined();
  }
});

test('the redirect map names every redirect page, and the function knows every extensionless file', async () => {
  // On CloudFront these paths are 301s from the key value store, so the map the deploy copies there
  // must be exactly the redirect pages the build writes (infra/viewer-request.mjs).
  const fs = require('node:fs');
  const path = require('node:path');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
  const files = walk('_site').map((f) => '/' + path.relative('_site', f).split(path.sep).join('/'));
  const pages = {};
  for (const file of files.filter((f) => f.endsWith('/index.html'))) {
    const html = fs.readFileSync(path.join('_site', file), 'utf8');
    const target = html.match(/<meta http-equiv="refresh" content="0; url=([^"]+)">/);
    if (target) pages[file.replace(/index\.html$/, '')] = target[1];
  }
  const map = JSON.parse(fs.readFileSync('_site/_redirects.json', 'utf8'));
  expect(Object.keys(pages).length).toBeGreaterThan(200);
  expect(map).toEqual(pages);
  const { FILES } = await import('../../infra/viewer-request.mjs');
  const bare = files.filter((f) => !f.split('/').pop().includes('.'));
  expect(bare.sort()).toEqual([...FILES].sort());
});
