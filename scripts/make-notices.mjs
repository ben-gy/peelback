// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Ben Richardson <hi@ben.gy>
// Additional terms apply under AGPL-3.0 section 7(b) — see ADDITIONAL-TERMS.md

/*
 * Assembles THIRD-PARTY-NOTICES.md and public/third-party-notices.txt from the
 * licence files already on disk in node_modules.
 *
 * Nothing here composes, paraphrases or retypes a licence body: every word of
 * every third-party licence is copied verbatim from that package's own file.
 * The component list is taken from what is ACTUALLY IN THE BUILD OUTPUT —
 * the `sources` arrays of dist/**\/*.js.map, plus whatever the service worker
 * bundle pulled in — rather than from `npm ls`, which over-reports by an order
 * of magnitude because it lists build tooling that ships nothing.
 */

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'dist');
const MODULES = join(ROOT, 'node_modules');

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

if (!existsSync(DIST)) {
  console.error('make-notices: dist/ does not exist — run the build first.');
  process.exit(1);
}

const files = walk(DIST);
const packages = new Set();

// 1. Everything the bundler recorded as coming from node_modules.
const PKG = /node_modules\/((?:@[^/]+\/)?[^/]+)/g;
for (const file of files.filter((f) => f.endsWith('.js.map') || f.endsWith('.mjs.map'))) {
  const map = JSON.parse(readFileSync(file, 'utf8'));
  for (const source of map.sources ?? []) {
    for (const match of String(source).matchAll(PKG)) packages.add(match[1]);
  }
}

// 2. pdf.js is emitted as a pre-built asset (build/pdf.worker.mjs is copied
//    rather than compiled from source), so it may not appear in any source
//    map. It is unambiguously in the output, so detect it by filename.
if (files.some((f) => /pdf\.worker/.test(relative(DIST, f)))) packages.add('pdfjs-dist');

// 3. The service worker has no sourcemap; workbox inlines its runtime into it.
const swFiles = files.filter((f) => /(^|\/)(sw|workbox-[^/]+)\.js$/.test(relative(DIST, f)));
if (swFiles.length > 0 && existsSync(MODULES)) {
  const body = swFiles.map((f) => readFileSync(f, 'utf8')).join('\n');
  for (const name of readdirSync(MODULES)) {
    if (!name.startsWith('workbox-')) continue;
    if (body.includes(name) || body.includes(name.replace('workbox-', ''))) packages.add(name);
  }
  for (const always of ['workbox-precaching', 'workbox-routing', 'workbox-core', 'workbox-strategies']) {
    if (existsSync(join(MODULES, always))) packages.add(always);
  }
}

const LICENCE_FILES = [
  'LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENCE', 'LICENCE.md', 'LICENCE.txt',
  'COPYING', 'COPYING.md', 'license', 'license.md',
];
const NOTICE_FILES = ['NOTICE', 'NOTICE.md', 'NOTICE.txt'];

const entries = [];
for (const name of [...packages].sort()) {
  const dir = join(MODULES, name);
  if (!existsSync(dir)) continue;

  let meta = {};
  try {
    meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  } catch { /* a package without a readable manifest still gets a stub entry */ }

  const licenceFile = LICENCE_FILES.map((f) => join(dir, f)).find((f) => existsSync(f));
  const noticeFile = NOTICE_FILES.map((f) => join(dir, f)).find((f) => existsSync(f));

  const repository =
    typeof meta.repository === 'string' ? meta.repository : meta.repository?.url ?? meta.homepage ?? '';

  entries.push({
    name,
    version: meta.version ?? 'unknown',
    spdx: typeof meta.license === 'string' ? meta.license : meta.license?.type ?? 'see below',
    repository: String(repository).replace(/^git\+/, '').replace(/\.git$/, ''),
    // Copied verbatim. Never retyped, never summarised.
    licence: licenceFile ? readFileSync(licenceFile, 'utf8').trimEnd() : null,
    notice: noticeFile ? readFileSync(noticeFile, 'utf8').trimEnd() : null,
  });
}

const INTRO_MD = `# Third-party notices

peelback's PDF reader is first-party code under the licence in [LICENSE](./LICENSE): the object lexer,
the cross-reference table and cross-reference stream parsers, the object-stream reader, the PNG
predictor un-filtering, the XMP scanner, the date parsers, the signature range arithmetic and the
producer table are all written for this project.

Two third-party components ship in the build. \`fflate\` performs FlateDecode. \`pdfjs-dist\` is used as
an independent second opinion — it is asked whether a recovered revision opens and what it looks like,
never whether it is real — and to draw the page images.

The components listed below are the ones actually present in the deployed build output, determined by
reading the \`sources\` arrays of the emitted source maps and the service-worker bundle — not from the
dependency tree, most of which is build tooling that ships nothing to a browser.

Each component's licence text below is reproduced verbatim from the copy shipped in that package.
`;

const INTRO_TXT = `peelback — third-party notices
==============================

peelback's PDF reader is first-party code under the licence in LICENSE (AGPL-3.0-or-later, with
additional terms under section 7(b)). Two third-party components ship in the build: fflate performs
FlateDecode, and pdfjs-dist is used as an independent second opinion and to draw the page images.

The components listed below are the ones actually present in the deployed build output. Each
licence text is reproduced verbatim from the copy shipped in that package.
`;

function renderMarkdown() {
  const out = [INTRO_MD];
  if (entries.length === 0) {
    out.push('\nNo third-party component is present in the build output.\n');
    return out.join('\n');
  }
  out.push('\n## Components\n');
  for (const e of entries) {
    out.push(`| | |\n|---|---|\n| Component | \`${e.name}\` ${e.version} |\n| Licence | ${e.spdx} |${e.repository ? `\n| Source | ${e.repository} |` : ''}\n`);
  }
  out.push('\n---\n');
  for (const e of entries) {
    out.push(`\n## ${e.name} ${e.version}\n\nSPDX-License-Identifier: ${e.spdx}${e.repository ? `\n\nSource: ${e.repository}` : ''}\n`);
    if (e.licence) out.push(`\n\`\`\`\n${e.licence}\n\`\`\`\n`);
    else out.push('\nThis package ships no licence file. Its declared licence is above; see its source repository for the text.\n');
    if (e.notice) out.push(`\n### NOTICE\n\n\`\`\`\n${e.notice}\n\`\`\`\n`);
  }
  return out.join('\n');
}

function renderText() {
  const out = [INTRO_TXT];
  if (entries.length === 0) {
    out.push('\nNo third-party component is present in the build output.\n');
    return out.join('\n');
  }
  for (const e of entries) {
    out.push(`\n${'='.repeat(72)}\n${e.name} ${e.version}  —  ${e.spdx}${e.repository ? `\n${e.repository}` : ''}\n${'='.repeat(72)}\n`);
    if (e.licence) out.push(`${e.licence}\n`);
    else out.push('This package ships no licence file; its declared licence is above.\n');
    if (e.notice) out.push(`\n-- NOTICE --\n${e.notice}\n`);
  }
  return out.join('\n');
}

writeFileSync(join(ROOT, 'THIRD-PARTY-NOTICES.md'), renderMarkdown());
writeFileSync(join(ROOT, 'public', 'third-party-notices.txt'), renderText());

console.log(
  `make-notices: ${entries.length} component${entries.length === 1 ? '' : 's'} in the build output${
    entries.length > 0 ? ` — ${entries.map((e) => e.name).join(', ')}` : ''
  }`,
);
