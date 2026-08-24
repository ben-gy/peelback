// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Ben Richardson <hi@ben.gy>
// Additional terms apply under AGPL-3.0 section 7(b) — see ADDITIONAL-TERMS.md

/*
 * The build gate.
 *
 * The privacy modal makes four checkable promises: nothing is uploaded,
 * nothing is written to disk, no part of a document reaches a console, and the
 * only origins that can see anything are the three named. A promise nobody
 * checks is a wish, so this runs after every build and fails it rather than
 * shipping a page whose copy has quietly stopped being true.
 *
 * It reads dist/** rather than src/**: what matters is what is served, and a
 * dependency could introduce any of these without a line of first-party code
 * changing. pdf.js in particular is a large third-party bundle that this tool
 * hands people's bank statements to.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'dist');

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const failures = [];
const fail = (message) => failures.push(message);

let files;
try {
  files = walk(DIST);
} catch {
  console.error('gate: dist/ does not exist — run the build first.');
  process.exit(1);
}

const scripts = files.filter((f) => (f.endsWith('.js') || f.endsWith('.mjs')) && !f.endsWith('.map'));
if (scripts.length === 0) fail('no JavaScript was emitted, so nothing was checked');

/*
 * Storage. The claim is "nothing is written to disk". The service worker's
 * precache uses the Cache API, which is disclosed in the privacy modal as the
 * browser's own copy of the bundle — these four are the ones that would let a
 * document persist, and none of them may appear in first-party code.
 */
const STORAGE = [
  ['indexedDB', /\bindexedDB\b/],
  ['localStorage', /\blocalStorage\b/],
  ['sessionStorage', /\bsessionStorage\b/],
  ['the Origin Private File System', /navigator\s*\.\s*storage\s*\.\s*getDirectory|storage\.getDirectory/],
];

/*
 * Exfiltration. `fetch` itself is permitted — the samples and the app shell are
 * same-origin GETs — but every API whose purpose is to SEND is banned, as is a
 * fetch carrying a body.
 */
const SENDING = [
  ['FormData', /\bnew\s+FormData\b/],
  ['XMLHttpRequest', /\bXMLHttpRequest\b/],
  ['navigator.sendBeacon', /sendBeacon/],
  ['a WebSocket', /\bnew\s+WebSocket\b/],
  ['an EventSource', /\bnew\s+EventSource\b/],
  ['a fetch carrying a body', /fetch\([^)]*\{[^}]*\bbody\s*:/],
  ['a POST', /method\s*:\s*["'`]POST["'`]/i],
];

const CONSOLE = /\bconsole\s*\.\s*(log|warn|error|info|debug|trace|dir|table)\s*\(/;

/*
 * Scan CODE, not prose.
 *
 * The privacy modal's own text names every API this gate bans — that is the
 * point of the modal — and those sentences are string literals in the bundle.
 * A gate that greps the raw file therefore fails on the page truthfully
 * describing itself. Blanking every string, template and regex literal first
 * leaves only the executable text, which is the only place a violation can
 * actually live.
 */
function stripLiterals(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];

    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      out += ' ';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        // A template's ${...} holds real code, so it is kept.
        if (quote === '`' && source[i] === '$' && source[i + 1] === '{') {
          let depth = 1;
          i += 2;
          const start = i;
          while (i < source.length && depth > 0) {
            if (source[i] === '{') depth += 1;
            else if (source[i] === '}') depth -= 1;
            i += 1;
          }
          out += ` ${stripLiterals(source.slice(start, i - 1))} `;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      out += '""';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/*
 * Third-party bundles that these rules cannot apply to, and why.
 *
 * pdf.js is ~2.7 MB and legitimately carries an XMLHttpRequest transport for
 * the case where it is handed a URL to fetch. peelback never does that: it
 * passes bytes, sets `useWorkerFetch: false` and gives pdf.js no network
 * target at all (see src/gate.ts). It is split into its own chunk by
 * vite.config.ts precisely so this exemption is narrow — everything else in
 * dist/ is first-party and is checked in full.
 *
 * workbox's service worker uses the Cache API to hold the app shell, which is
 * disclosed in the privacy modal as the browser's own copy of the bundle, and
 * does its own logging that esbuild's `drop` cannot reach.
 */
const THIRD_PARTY = /^(pdfjs-|assets\/pdfjs-|assets\/pdf\.worker|sw\.js$|workbox-)/;

let checkedFirstParty = 0;
let sawPdfjsChunk = false;

for (const file of scripts) {
  const raw = readFileSync(file, 'utf8');
  const source = stripLiterals(raw);
  const name = relative(ROOT, file);
  const rel = relative(DIST, file);

  if (THIRD_PARTY.test(rel)) {
    if (/pdfjs-|pdf\.worker/.test(rel)) {
      sawPdfjsChunk = true;
      // The one thing that WOULD matter in pdf.js: it must only ever GET.
      if (/method\s*:\s*["'`]POST["'`]/i.test(source) || /\bsendBeacon\b/.test(source)) {
        fail(`${name} contains a send API — pdf.js is only ever handed bytes and must never transmit`);
      }
    }
    continue;
  }

  checkedFirstParty += 1;
  for (const [label, pattern] of STORAGE) {
    if (pattern.test(source)) {
      fail(`${name} uses ${label}, but the privacy modal says nothing is written to disk`);
    }
  }
  for (const [label, pattern] of SENDING) {
    if (pattern.test(source)) {
      fail(`${name} uses ${label}, but the privacy modal says nothing is uploaded`);
    }
  }
  if (CONSOLE.test(source)) {
    fail(
      `${name} still contains a console call — a payslip’s contents could be printed into the developer tools of a machine that is not its owner’s`,
    );
  }
}

// If pdf.js ever stops being its own chunk it lands back inside the
// application bundle, and the exemption above silently starts covering every
// line of first-party code with it. That must fail loudly, not quietly.
if (!sawPdfjsChunk) {
  fail('no separate pdf.js chunk was emitted — the third-party exemption would swallow first-party code');
}
if (checkedFirstParty === 0) fail('no first-party script was checked');

/*
 * The CSP. An origin granted here but never contacted would still appear to a
 * reader as somebody who can see something, which is a claim about their
 * exposure that is not true — so the allow-lists are matched exactly, not
 * merely checked for the ones that must be present.
 */
const html = readFileSync(join(DIST, 'index.html'), 'utf8');
const cspMatch = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
if (!cspMatch) {
  fail('index.html ships no Content-Security-Policy meta tag');
} else {
  const csp = cspMatch[1];
  const directive = (name) => {
    const found = csp.split(';').map((d) => d.trim()).find((d) => d.startsWith(`${name} `));
    return found ? found.slice(name.length).trim().split(/\s+/).sort() : null;
  };

  const script = directive('script-src');
  const connect = directive('connect-src');

  // Both of these are load-bearing for the feedback widget: script-src loads
  // the cross-origin w.js, connect-src carries its /submit POST. Miss either
  // and the widget fails with nothing but a console violation the reader's
  // browser has already been told to drop.
  for (const [name, list] of [['script-src', script], ['connect-src', connect]]) {
    if (!list) {
      fail(`the CSP has no ${name} directive`);
      continue;
    }
    if (!list.includes('https://feedback.benrichardson.dev')) {
      fail(`the CSP's ${name} is missing https://feedback.benrichardson.dev — the feedback widget would fail silently`);
    }
  }
  if (script && !script.includes('https://static.cloudflareinsights.com')) {
    fail("the CSP's script-src is missing https://static.cloudflareinsights.com — the analytics beacon would be blocked");
  }
  if (connect && !connect.includes('https://cloudflareinsights.com')) {
    fail("the CSP's connect-src is missing https://cloudflareinsights.com — the analytics beacon would be blocked");
  }

  // blob: and data: are not origins anyone can receive anything at — they name
  // the tab's own memory. Every remote host, by contrast, is disclosed.
  const allowedConnect = new Set([
    "'self'",
    'blob:',
    'data:',
    'https://cloudflareinsights.com',
    'https://static.cloudflareinsights.com',
    'https://feedback.benrichardson.dev',
  ]);
  for (const origin of connect ?? []) {
    if (!allowedConnect.has(origin)) {
      fail(`the CSP's connect-src grants ${origin}, which the privacy modal does not disclose`);
    }
  }
}

/*
 * The stylesheet. A stylesheet that is never imported emits no file and breaks
 * nothing loudly: the page still renders, every button still works, and every
 * scripted check still passes, because the DOM is correct and only the
 * presentation is gone. So: assert the CSS exists, assert index.html links it,
 * and assert it carries the `[hidden]` guard — the author-origin `display`
 * rule that outranks the UA's `[hidden]{display:none}` has shipped a
 * tap-swallowing overlay in this fleet twice.
 */
const styles = files.filter((f) => f.endsWith('.css'));
if (styles.length === 0) {
  fail('no stylesheet was emitted — main.css is probably never imported');
} else {
  const css = styles.map((f) => readFileSync(f, 'utf8')).join('\n');
  if (!/\[hidden\]\s*\{[^}]*display\s*:\s*none\s*!important/.test(css)) {
    fail('the stylesheet is missing the [hidden]{display:none!important} guard');
  }
  if (!/\.icon-btn/.test(css) || !/\.modal-backdrop/.test(css)) {
    fail('the stylesheet is missing the overlay rules, so the emitted CSS is not this tool’s');
  }
  const linked = styles.some((f) => html.includes(relative(DIST, f).split('/').pop()));
  if (!linked) fail('index.html does not link the emitted stylesheet');
}

/* The manifest and the icon set — an SVG-only icon does not install on iOS. */
const manifestFile = files.find((f) => f.endsWith('.webmanifest') || f.endsWith('manifest.json'));
if (!manifestFile) {
  fail('no web app manifest was emitted, so the tool is not installable');
} else {
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  const icons = manifest.icons ?? [];
  if (!icons.some((i) => i.purpose?.includes('maskable'))) fail('the manifest has no maskable icon');
  if (!icons.some((i) => i.type === 'image/png' && i.sizes === '192x192')) fail('the manifest has no 192×192 PNG icon');
  if (!icons.some((i) => i.type === 'image/png' && i.sizes === '512x512')) fail('the manifest has no 512×512 PNG icon');
  for (const key of ['name', 'short_name', 'start_url', 'scope', 'display', 'id']) {
    if (!manifest[key]) fail(`the manifest is missing ${key}`);
  }
}

for (const required of [
  'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png',
  'og.png', 'CNAME', 'robots.txt', 'sitemap.xml', 'third-party-notices.txt',
]) {
  if (!files.some((f) => relative(DIST, f) === required)) fail(`dist/${required} is missing`);
}

/* The samples must be precached, or the one-click demo 404s offline. */
const swFile = files.find((f) => relative(DIST, f) === 'sw.js');
if (!swFile) {
  fail('no service worker was emitted, so the tool does not work offline');
} else {
  const sw = readFileSync(swFile, 'utf8');
  for (const sample of [
    'statement-edited.pdf', 'signed-then-appended.pdf', 'modern-payslip.pdf',
    'linearized-trap.pdf', 'attachment-trap.pdf', 'eof-in-stream.pdf', 'index.json',
  ]) {
    if (!sw.includes(sample)) fail(`the service worker does not precache samples/${sample}, so the demo would 404 offline`);
  }
}

if (failures.length > 0) {
  console.error(`\ngate: ${failures.length} problem${failures.length === 1 ? '' : 's'} — this build must not ship.\n`);
  for (const message of failures) console.error(`  ✗ ${message}`);
  console.error('');
  process.exit(1);
}

console.log(
  `gate: ok — ${checkedFirstParty} first-party script(s) checked in full (of ${scripts.length} emitted), ` +
    'no storage, no sending, no console; CSP, manifest and samples sound.',
);
