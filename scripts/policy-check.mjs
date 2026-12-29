// Opens every page of the built site under its own _headers policy, in Chromium, and fails
// if the policy refuses anything, if a page's visit doesn't reach Plausible, if the contact
// form doesn't reach the mailer, or if a page scrolls sideways at 390 or 767 px (DS §3).
// Without this, a host that drops out of connect-src goes unnoticed: the form says "Network
// error" and visits aren't counted.
//
// Nothing leaves this machine: the pages are served from disk, and Turnstile, Plausible, and
// the mailer are stand-ins. The hosts come from the pages themselves. This file is the same
// in each repo that has it; change them together.
//
//   node scripts/policy-check.mjs <site folder>
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { chromium } from 'playwright';

const ROOT = process.argv[2] ?? '.';
const SITE = 'https://site.test';
const SKIP = ['node_modules', 'scripts', '_site'];
const MIME = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.mp4': 'video/mp4',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json',
};

// The "/*" block of _headers.
const headers = {};
let inAll = false;
for (const line of readFileSync(join(ROOT, '_headers'), 'utf8').split('\n')) {
  if (/^\S/.test(line)) inAll = line.trim() === '/*';
  const header = inAll && line.match(/^\s+([\w-]+):\s*(.+)$/);
  if (header) headers[header[1].toLowerCase()] = header[2].trim();
}
if (!headers['content-security-policy']) throw new Error('no policy in _headers');

const pages = [];
(function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || SKIP.includes(entry.name)) continue;
    if (entry.isDirectory()) walk(join(dir, entry.name));
    else if (entry.name.endsWith('.html')) pages.push('/' + relative(ROOT, join(dir, entry.name)).replace(/(^|\/)index\.html$/, '$1'));
  }
})(ROOT);

let mail = [];
let visits = 0;
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
const context = await browser.newContext();
await context.addInitScript(() => {
  window.refused = [];
  document.addEventListener('securitypolicyviolation', (e) => window.refused.push(`${e.effectiveDirective} ${e.blockedURI}`));
});
await context.route(/^https?:/, (route) => {
  const url = new URL(route.request().url());
  if (url.origin === SITE) {
    let file = join(ROOT, decodeURIComponent(url.pathname));
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
    if (!existsSync(file)) return route.fulfill({ status: 404, headers, body: '' });
    return route.fulfill({ headers: { ...headers, 'content-type': MIME[extname(file)] ?? 'application/octet-stream' }, body: readFileSync(file) });
  }
  if (url.pathname.startsWith('/contact/')) {
    mail.push(route.request().postDataJSON());
    return route.fulfill({ headers: cors, json: { sent: true } });
  }
  if (url.pathname === '/api/event') {
    visits++;
    return route.fulfill({ status: 202, headers: cors, body: 'ok' });
  }
  const script = (body) => route.fulfill({ contentType: 'text/javascript', body });
  if (url.pathname.startsWith('/turnstile/')) {
    return script(`document.querySelector('.cf-turnstile').innerHTML = '<input type="hidden" name="cf-turnstile-response" value="stand-in">';`);
  }
  // Like Plausible's own script, it posts to the host it came from.
  if (url.pathname.startsWith('/js/')) {
    return script(`fetch(new URL('/api/event', document.currentScript.src), { method: 'POST', body: '{}' }).catch(() => {});`);
  }
  return route.fulfill({ status: 404, body: '' });
});

const problems = [];
let counted = 0;
let forms = 0;
for (const path of pages) {
  const page = await context.newPage();
  mail = [];
  visits = 0;
  const until = async (done) => { for (let i = 0; i < 50 && !done(); i++) await page.waitForTimeout(100); };
  await page.goto(SITE + path, { waitUntil: 'load' });

  if (await page.locator('script[src*="//plausible."]').count()) {
    await until(() => visits > 0);
    if (visits === 1) counted++;
    else problems.push(`${path}: ${visits} visits reached Plausible, not 1`);
  }

  const form = page.locator('#contact-form');
  if (await form.count()) {
    forms++;
    await form.locator('[name=name]').fill('Pat Doe');
    await form.locator('[name=email]').fill('pat@example.test');
    await form.locator('[name=subject]').fill('Test');
    await form.locator('[name=message]').fill('A made-up message');
    await form.locator('[type=submit]').click();
    await until(() => mail.length > 0);
    await page.waitForTimeout(200);
    if (mail.length !== 1 || mail[0].email !== 'pat@example.test') {
      problems.push(`${path}: the form didn't reach the mailer; it says "${(await form.locator('[role=status]').textContent()).trim()}"`);
    }
  }

  for (const width of [390, 767]) {
    await page.setViewportSize({ width, height: 844 });
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (wide > 0) problems.push(`${path}: scrolls sideways by ${wide} px at ${width} px`);
  }

  for (const refused of await page.evaluate(() => window.refused)) problems.push(`${path}: the policy refuses ${refused}`);
  await page.close();
}
await browser.close();

if (!counted && !problems.length) problems.push('no page counts a visit');
for (const problem of problems) console.log(`::error::${problem}`);
console.log(`policy check: ${pages.length} pages, ${counted} counted a visit, ${forms} with a form, ${problems.length} problems`);
process.exit(problems.length ? 1 : 0);
