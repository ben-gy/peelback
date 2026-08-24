// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Ben Richardson <hi@ben.gy>
// Additional terms apply under AGPL-3.0 section 7(b) — see ADDITIONAL-TERMS.md

/*
 * Builds the demo samples in public/samples/, which double as the test suite's
 * fixtures.
 *
 * Every byte is written here, by hand, so the ground truth is known exactly:
 * this file is the only place in the project that knows how many revisions
 * each sample really contains, and the tests assert against those numbers
 * rather than against whatever the parser happens to produce.
 *
 * Three of the five samples are TRAPS. They are the shapes that make a
 * scan-for-%%EOF implementation report earlier versions of a document that was
 * saved exactly once — a linearised file, a file with a PDF attached to it,
 * and a file with %%EOF inside a content stream. A tool that hands a landlord
 * a fabricated "earlier version" of a tenant's bank statement has done
 * something much worse than nothing, so these ship as samples, visible in the
 * interface, rather than hiding in a test directory.
 *
 * All content is written for this project. No third-party document is embedded.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT = join(ROOT, 'public', 'samples');
mkdirSync(OUT, { recursive: true });

const enc = (s) => Buffer.from(s, 'latin1');

/* ── a tiny PDF writer ─────────────────────────────────────────────── */

class Doc {
  constructor(header = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n') {
    this.parts = [enc(header)];
    this.len = this.parts[0].length;
    /** object number → byte offset, for the section currently being written */
    this.offsets = new Map();
    this.maxObj = 0;
  }

  raw(text) {
    const b = enc(text);
    this.parts.push(b);
    this.len += b.length;
    return this;
  }

  /** Writes `n 0 obj … endobj` and records its offset. */
  obj(n, body) {
    this.offsets.set(n, this.len);
    this.maxObj = Math.max(this.maxObj, n);
    this.raw(`${n} 0 obj\n${body}\nendobj\n`);
    return this;
  }

  /** Writes a stream object, computing /Length as a direct integer. */
  streamObj(n, dictBody, data) {
    const bytes = typeof data === 'string' ? enc(data) : data;
    this.offsets.set(n, this.len);
    this.maxObj = Math.max(this.maxObj, n);
    this.raw(`${n} 0 obj\n<< ${dictBody} /Length ${bytes.length} >>\nstream\n`);
    this.parts.push(bytes);
    this.len += bytes.length;
    this.raw('\nendstream\nendobj\n');
    return this;
  }

  /**
   * Writes a classic cross-reference table covering exactly the objects
   * written since the last section, plus the trailer, startxref and %%EOF.
   * Returns the byte offset of the `xref` keyword.
   */
  xrefTable({ size, root, info, prev = null, id, extraTrailer = '' }) {
    const at = this.len;
    const nums = [...this.offsets.keys()].sort((a, b) => a - b);

    // Group consecutive object numbers into subsections. Object 0 is only
    // written in the first section, where the free-list head belongs.
    const groups = [];
    for (const n of nums) {
      const last = groups[groups.length - 1];
      if (last && n === last.start + last.items.length) last.items.push(n);
      else groups.push({ start: n, items: [n] });
    }

    let out = 'xref\n';
    if (prev === null) {
      out += `0 1\n0000000000 65535 f \n`;
    }
    for (const g of groups) {
      out += `${g.start} ${g.items.length}\n`;
      for (const n of g.items) {
        out += `${String(this.offsets.get(n)).padStart(10, '0')} 00000 n \n`;
      }
    }

    out += 'trailer\n<< /Size ' + size + ' /Root ' + root + ' 0 R';
    if (info !== undefined) out += ` /Info ${info} 0 R`;
    if (prev !== null) out += ` /Prev ${prev}`;
    if (id) out += ` /ID [<${id}> <${id}>]`;
    out += `${extraTrailer} >>\nstartxref\n${at}\n%%EOF\n`;

    this.raw(out);
    this.offsets = new Map();
    return at;
  }

  /** A cross-reference table whose startxref value is forced (linearisation). */
  xrefTableWithStartxref(opts, startxrefValue) {
    const at = this.len;
    const saved = this.parts.length;
    this.xrefTable(opts);
    // Rewrite the startxref value that xrefTable just emitted.
    const written = Buffer.concat(this.parts.slice(saved)).toString('latin1');
    const patched = written.replace(/startxref\n\d+\n%%EOF\n$/, `startxref\n${startxrefValue}\n%%EOF\n`);
    this.len -= Buffer.byteLength(written, 'latin1');
    this.parts.length = saved;
    this.raw(patched);
    return at;
  }

  bytes() {
    return Buffer.concat(this.parts);
  }
}

/* ── shared page furniture ─────────────────────────────────────────── */

const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
const FONT_BOLD = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>';

function page(contents, parent = 2) {
  return (
    `<< /Type /Page /Parent ${parent} 0 R /MediaBox [0 0 595 842] ` +
    `/Resources << /Font << /F1 7 0 R /F2 8 0 R >> >> /Contents ${contents} 0 R >>`
  );
}

/** A page of text. Lines are [x, y, size, font, text]. */
function textStream(lines) {
  let out = 'BT\n';
  for (const [x, y, size, font, text] of lines) {
    const escaped = String(text).replace(/([()\\])/g, '\\$1');
    out += `/${font} ${size} Tf\n1 0 0 1 ${x} ${y} Tm\n(${escaped}) Tj\n`;
  }
  return `${out}ET\n`;
}

const INFO = (producer, creator, created, modified) =>
  `<< /Producer (${producer}) /Creator (${creator}) /CreationDate (${created})` +
  (modified ? ` /ModDate (${modified})` : '') +
  ' /Author (Meridian Payroll Services) /Title (Payslip) >>';

/* ── 1. statement-edited.pdf — three genuine saves ─────────────────── */

function statementEdited() {
  const d = new Doc();

  const p1 = textStream([
    [60, 780, 18, 'F2', 'MERIDIAN PAYROLL SERVICES'],
    [60, 756, 10, 'F1', 'Statement of earnings — sample document, not a real payslip'],
    [60, 720, 11, 'F1', 'Employee: A. Sample          Payroll no: 004821'],
    [60, 700, 11, 'F1', 'Period ending: 30 June 2026'],
    [60, 660, 11, 'F1', 'This file has been saved three times. Page 2 shows the figure'],
    [60, 644, 11, 'F1', 'that changed between saves. Both earlier versions are still'],
    [60, 628, 11, 'F1', 'physically present in these bytes and peelback can pull them out.'],
  ]);

  const p2 = (net, gross) =>
    textStream([
      [60, 780, 14, 'F2', 'Summary'],
      [60, 740, 11, 'F1', `Gross pay this period      ${gross}`],
      [60, 720, 11, 'F1', 'Tax deducted               1,242.00'],
      [60, 700, 11, 'F1', 'Pension contribution         310.50'],
      [60, 664, 12, 'F2', `NET PAY                    ${net}`],
    ]);

  d.obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  d.obj(2, '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>');
  d.obj(3, page(5));
  d.obj(4, page(6));
  d.streamObj(5, '', p1);
  d.streamObj(6, '', p2('2,657.50', '4,210.00'));
  d.obj(7, FONT);
  d.obj(8, FONT_BOLD);
  d.obj(
    9,
    INFO(
      'Meridian Payroll Engine 7.2',
      'Meridian Payroll Engine 7.2',
      "D:20260701090412+01'00'",
      "D:20260701090412+01'00'",
    ),
  );
  const x1 = d.xrefTable({ size: 10, root: 1, info: 9, id: '4D45524944494131', prev: null });

  // Save two: the net pay figure changes, and the producer changes with it.
  d.streamObj(6, '', p2('3,657.50', '5,210.00'));
  d.obj(
    9,
    INFO(
      'Acrobat Distiller 24.1 (Macintosh)',
      'Meridian Payroll Engine 7.2',
      "D:20260701090412+01'00'",
      "D:20260714221806+01'00'",
    ),
  );
  const x2 = d.xrefTable({ size: 10, root: 1, info: 9, prev: x1, id: '4D45524944494131' });

  // Save three: a further change, this time from a browser print.
  d.streamObj(6, '', p2('4,657.50', '6,210.00'));
  d.obj(
    9,
    INFO(
      'Skia/PDF m124',
      'Chromium',
      "D:20260701090412+01'00'",
      "D:20260715084430+01'00'",
    ),
  );
  d.xrefTable({ size: 10, root: 1, info: 9, prev: x2, id: '4D45524944494131' });

  return d.bytes();
}

/* ── 2. signed-then-appended.pdf — a signature, then more bytes ────── */

function signedThenAppended() {
  const d = new Doc();

  const body = textStream([
    [60, 780, 18, 'F2', 'CERTIFICATE OF EMPLOYMENT'],
    [60, 748, 11, 'F1', 'This sample document was digitally signed, and then more bytes'],
    [60, 732, 11, 'F1', 'were appended to the file afterwards.'],
    [60, 700, 11, 'F1', 'Appending after a signature is completely ordinary — a second'],
    [60, 684, 11, 'F1', 'signature, a form being filled in, or a validation timestamp all'],
    [60, 668, 11, 'F1', 'do it. peelback reports that it happened and refuses to tell you'],
    [60, 652, 11, 'F1', 'what it means, because the bytes do not say.'],
  ]);

  d.obj(1, '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [10 0 R] /SigFlags 3 >> >>');
  d.obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  d.obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Annots [10 0 R] ' +
    '/Resources << /Font << /F1 7 0 R /F2 8 0 R >> >> /Contents 5 0 R >>');
  d.streamObj(5, '', body);
  d.obj(7, FONT);
  d.obj(8, FONT_BOLD);
  d.obj(9, INFO('Meridian HR Suite 3.0', 'Meridian HR Suite 3.0', "D:20260710101500+01'00'", "D:20260710101500+01'00'"));

  // The signature field. /ByteRange and /Contents are written with
  // fixed-width placeholders and patched once the layout is final.
  const CONTENTS_HEX_LEN = 512; // bytes of hex inside <>
  const brPlaceholder = '[0000000000 0000000000 0000000000 0000000000]';
  d.obj(
    10,
    `<< /Type /Annot /Subtype /Widget /FT /Sig /Rect [60 560 320 620] /T (Employer signature) /P 3 0 R /V 11 0 R /F 4 >>`,
  );
  d.obj(
    11,
    `<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached ` +
      `/Name (H. Okonjo, Meridian HR) /M (D:20260710101530+01'00') ` +
      `/Reason (Confirming employment) /Location (London) ` +
      `/ByteRange ${brPlaceholder} /Contents <${'0'.repeat(CONTENTS_HEX_LEN)}> >>`,
  );
  const x1 = d.xrefTable({ size: 12, root: 1, info: 9, id: '5349474E45443031', prev: null });

  // A second save appends an annotation — the ordinary case this sample
  // exists to demonstrate.
  d.obj(
    12,
    '<< /Type /Annot /Subtype /Text /Rect [400 700 424 724] /Contents (Received 14 July.) ' +
      '/T (HR Admin) /M (D:20260714113000+01\'00\') >>',
  );
  d.obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Annots [10 0 R 12 0 R] ' +
    '/Resources << /Font << /F1 7 0 R /F2 8 0 R >> >> /Contents 5 0 R >>');
  d.xrefTable({ size: 13, root: 1, info: 9, prev: x1, id: '5349474E45443031' });

  // Now patch /ByteRange. The signed ranges are everything except the
  // /Contents hex string, exactly as a real signer would write them.
  let buf = d.bytes();
  const text = buf.toString('latin1');
  const contentsAt = text.indexOf('/Contents <');
  const hexStart = contentsAt + '/Contents <'.length;
  const hexEnd = text.indexOf('>', hexStart) + 1; // include the '>'
  const a = 0;
  const b = hexStart - 1; // up to and including the '<'
  const c = hexEnd;
  // The second range runs to the end of the FIRST revision only, which is what
  // makes the appended second revision detectable.
  const firstEof = text.indexOf('%%EOF') + '%%EOF\n'.length;
  const dLen = firstEof - c;
  const br = `[${a} ${b} ${c} ${dLen}]`;
  const padded = br + ' '.repeat(brPlaceholder.length - br.length);
  if (padded.length !== brPlaceholder.length) throw new Error('ByteRange placeholder too small');
  buf = Buffer.from(text.replace(brPlaceholder, padded), 'latin1');
  return buf;
}

/* ── 3. modern-payslip.pdf — cross-reference streams + object streams ─ */

function modernPayslip() {
  // Written by hand because this is the shape that a scan-based reader gets
  // wrong most quietly: there is no `xref` keyword and no `trailer` anywhere
  // in the file, so a reader that looks for them finds nothing and reports a
  // single-save document no matter how many times it was saved.
  const zlib = require('node:zlib');
  const d = new Doc('%PDF-1.5\n%\xe2\xe3\xcf\xd3\n');

  const p1 = textStream([
    [60, 780, 18, 'F2', 'MERIDIAN PAYROLL SERVICES'],
    [60, 750, 11, 'F1', 'This sample is written the modern way: its cross-reference'],
    [60, 734, 11, 'F1', 'tables are compressed streams and most of its objects live'],
    [60, 718, 11, 'F1', 'inside another compressed stream.'],
    [60, 686, 11, 'F1', 'There is no "xref" keyword and no "trailer" keyword in this'],
    [60, 670, 11, 'F1', 'file at all. A reader that searches for those words concludes'],
    [60, 654, 11, 'F1', 'the file was saved once. It was saved twice.'],
  ]);
  const p2 = (net) =>
    textStream([
      [60, 780, 14, 'F2', 'Summary'],
      [60, 740, 11, 'F1', 'Gross pay this period      4,210.00'],
      [60, 704, 12, 'F2', `NET PAY                    ${net}`],
    ]);

  // Objects 1–4 and 7–9 are packed into object stream 12; the two content
  // streams and the cross-reference streams stay outside, as they must.
  const packed = [
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>'],
    [3, page(5)],
    [4, page(6)],
    [7, FONT],
    [8, FONT_BOLD],
    [9, INFO('Meridian Payroll Engine 8.0', 'Meridian Payroll Engine 8.0', "D:20260801081500+01'00'", "D:20260801081500+01'00'")],
  ];
  let header = '';
  let bodyText = '';
  for (const [n, text] of packed) {
    header += `${n} ${bodyText.length} `;
    bodyText += `${text}\n`;
  }
  const objStmPlain = Buffer.from(header + bodyText, 'latin1');
  const first = header.length;

  d.streamObj(5, '', p1);
  d.streamObj(6, '', p2('2,657.50'));
  d.streamObj(
    12,
    `/Type /ObjStm /N ${packed.length} /First ${first} /Filter /FlateDecode`,
    zlib.deflateSync(objStmPlain),
  );

  // Cross-reference stream 13 covers objects 0–13.
  const xrefAt1 = d.len;
  const rows1 = [];
  const push = (rows, type, f2, f3) => {
    rows.push(Buffer.from([type, (f2 >> 24) & 0xff, (f2 >> 16) & 0xff, (f2 >> 8) & 0xff, f2 & 0xff, f3 & 0xff]));
  };
  push(rows1, 0, 0, 0xff); // object 0, free
  for (let n = 1; n <= 13; n += 1) {
    const inStm = packed.findIndex(([num]) => num === n);
    if (inStm >= 0) push(rows1, 2, 12, inStm);
    else if (d.offsets.has(n)) push(rows1, 1, d.offsets.get(n), 0);
    else if (n === 13) push(rows1, 1, xrefAt1, 0);
    else push(rows1, 0, 0, 0xff);
  }
  d.streamObj(
    13,
    `/Type /XRef /Size 14 /W [1 4 1] /Root 1 0 R /Info 9 0 R /ID [<4D4F4445524E3031> <4D4F4445524E3031>] /Filter /FlateDecode`,
    zlib.deflateSync(predictorEncode(Buffer.concat(rows1), 6)),
  );
  // predictorEncode above emits /Predictor 12 rows; declare it.
  patchLastDict(d, '/Filter /FlateDecode', '/Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 6 >>');
  d.raw(`startxref\n${xrefAt1}\n%%EOF\n`);
  d.offsets = new Map();

  // Save two: page 2's figure changes.
  d.streamObj(6, '', p2('3,657.50'));
  const xrefAt2 = d.len;
  const rows2 = [];
  push(rows2, 1, d.offsets.get(6), 0); // object 6
  push(rows2, 1, xrefAt2, 0); // object 14, this stream
  d.streamObj(
    14,
    `/Type /XRef /Size 15 /W [1 4 1] /Index [6 1 14 1] /Prev ${xrefAt1} /Root 1 0 R /Info 9 0 R /ID [<4D4F4445524E3031> <4D4F4445524E3031>] /Filter /FlateDecode`,
    zlib.deflateSync(predictorEncode(Buffer.concat(rows2), 6)),
  );
  patchLastDict(d, '/Filter /FlateDecode', '/Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 6 >>');
  d.raw(`startxref\n${xrefAt2}\n%%EOF\n`);

  return d.bytes();
}

/** Wraps rows in PNG "Up" filter bytes, which is what /Predictor 12 means. */
function predictorEncode(data, columns) {
  const rows = data.length / columns;
  const out = Buffer.alloc(rows * (columns + 1));
  let prev = Buffer.alloc(columns);
  for (let r = 0; r < rows; r += 1) {
    const src = data.subarray(r * columns, (r + 1) * columns);
    out[r * (columns + 1)] = 2; // Up
    for (let i = 0; i < columns; i += 1) {
      out[r * (columns + 1) + 1 + i] = (src[i] - prev[i]) & 0xff;
    }
    prev = src;
  }
  return out;
}

/** Rewrites the most recently emitted dictionary text. */
function patchLastDict(doc, from, to) {
  for (let i = doc.parts.length - 1; i >= 0; i -= 1) {
    const s = doc.parts[i].toString('latin1');
    if (s.includes(from)) {
      const replaced = s.replace(from, to);
      doc.len += Buffer.byteLength(replaced, 'latin1') - doc.parts[i].length;
      doc.parts[i] = Buffer.from(replaced, 'latin1');
      return;
    }
  }
  throw new Error(`patchLastDict: "${from}" not found`);
}

/* ── 4. linearized-trap.pdf — one save that looks like two ─────────── */

function linearizedTrap() {
  // Annex F. A first-page cross-reference table sits near byte 0 with its own
  // %%EOF, and its trailer's /Prev points FORWARD to the main table at the end
  // of the file. Scanning for %%EOF yields a ~500-byte "earlier version" with
  // no pages in it; following /Prev — and noticing that it points forward —
  // yields the truth, which is one save.
  const d = new Doc();

  const body = textStream([
    [60, 780, 18, 'F2', 'ONE SAVE THAT LOOKS LIKE TWO'],
    [60, 748, 11, 'F1', 'This file was written once. It is linearised — optimised so'],
    [60, 732, 11, 'F1', 'that a reader can paint page one before the rest arrives — and'],
    [60, 716, 11, 'F1', 'that puts a second cross-reference table and a second %%EOF'],
    [60, 700, 11, 'F1', 'near the beginning of the file.'],
    [60, 668, 11, 'F1', 'Every bank and payroll portal turns this on. A tool that counts'],
    [60, 652, 11, 'F1', '%%EOF markers reports an earlier version of this document that'],
    [60, 636, 11, 'F1', 'has never existed, and hands you a 500-byte file with no pages.'],
  ]);

  // The linearisation parameter dictionary must be the first object.
  const LIN_PLACEHOLDER = '0000000000';
  d.obj(
    1,
    `<< /Linearized 1 /L ${LIN_PLACEHOLDER} /H [${LIN_PLACEHOLDER} 0000] /O 4 /E ${LIN_PLACEHOLDER} /N 1 /T ${LIN_PLACEHOLDER} >>`,
  );

  // First-page cross-reference table. Its /Prev is patched afterwards.
  const firstPageXrefAt = d.len;
  const PREV_PLACEHOLDER = '0000000000';
  d.raw(
    `xref\n0 1\n0000000000 65535 f \n1 1\n${String(d.offsets.get(1)).padStart(10, '0')} 00000 n \n` +
      `trailer\n<< /Size 10 /Root 2 0 R /Info 9 0 R /Prev ${PREV_PLACEHOLDER} /ID [<4C494E45415230> <4C494E45415230>] >>\n` +
      `startxref\n0\n%%EOF\n`,
  );
  d.offsets = new Map();

  d.obj(2, '<< /Type /Catalog /Pages 3 0 R >>');
  d.obj(3, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>');
  d.obj(4, '<< /Type /Page /Parent 3 0 R /MediaBox [0 0 595 842] ' +
    '/Resources << /Font << /F1 7 0 R /F2 8 0 R >> >> /Contents 5 0 R >>');
  d.streamObj(5, '', body);
  d.obj(7, FONT);
  d.obj(8, FONT_BOLD);
  d.obj(9, INFO('Meridian Statement Portal 2.4', 'Meridian Statement Portal 2.4', "D:20260805143000+01'00'", "D:20260805143000+01'00'"));

  const mainXrefAt = d.len;
  // The main table, whose own startxref value is 0 per Annex F, and whose
  // %%EOF is the last one in the file. The file's final startxref (written
  // below) names the FIRST-PAGE table.
  const nums = [...d.offsets.keys()].sort((a, b) => a - b);
  let table = 'xref\n';
  for (const n of nums) table += `${n} 1\n${String(d.offsets.get(n)).padStart(10, '0')} 00000 n \n`;
  table += `trailer\n<< /Size 10 /Root 2 0 R /Info 9 0 R /ID [<4C494E45415230> <4C494E45415230>] >>\n`;
  table += `startxref\n${firstPageXrefAt}\n%%EOF\n`;
  d.raw(table);

  let text = d.bytes().toString('latin1');
  text = text.replace(`/Prev ${PREV_PLACEHOLDER}`, `/Prev ${String(mainXrefAt).padStart(10, '0')}`);
  const total = Buffer.byteLength(text, 'latin1');
  text = text
    .replace(`/L ${LIN_PLACEHOLDER}`, `/L ${String(total).padStart(10, '0')}`)
    .replace(`/H [${LIN_PLACEHOLDER} 0000]`, `/H [${String(firstPageXrefAt).padStart(10, '0')} 0000]`)
    .replace(`/E ${LIN_PLACEHOLDER}`, `/E ${String(mainXrefAt).padStart(10, '0')}`)
    .replace(`/T ${LIN_PLACEHOLDER}`, `/T ${String(mainXrefAt).padStart(10, '0')}`);
  return Buffer.from(text, 'latin1');
}

/* ── 5. attachment-trap.pdf — a PDF carrying a PDF ─────────────────── */

function attachmentTrap() {
  const inner = statementEdited(); // three revisions, three %%EOF, a ByteRange-free but complete PDF
  const d = new Doc();

  const body = textStream([
    [60, 780, 18, 'F2', 'A PDF WITH A PDF INSIDE IT'],
    [60, 748, 11, 'F1', 'This file was written once and has one page. Attached to it is'],
    [60, 732, 11, 'F1', 'another PDF — the three-save payslip sample — exactly as an'],
    [60, 716, 11, 'F1', 'email-to-PDF gateway, a portfolio or a combined bundle would'],
    [60, 700, 11, 'F1', 'attach one.'],
    [60, 668, 11, 'F1', 'The attachment brings its own %%EOF markers, its own startxref'],
    [60, 652, 11, 'F1', 'and its own cross-reference tables along with it. A tool that'],
    [60, 636, 11, 'F1', 'scans bytes reads all of them as this document’s own history and'],
    [60, 620, 11, 'F1', 'reports three earlier versions of a file that was saved once.'],
  ]);

  d.obj(1, '<< /Type /Catalog /Pages 2 0 R /Names << /EmbeddedFiles << /Names [(statement.pdf) 10 0 R] >> >> >>');
  d.obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  d.obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] ' +
    '/Resources << /Font << /F1 7 0 R /F2 8 0 R >> >> /Contents 5 0 R >>');
  d.streamObj(5, '', body);
  d.obj(7, FONT);
  d.obj(8, FONT_BOLD);
  d.obj(9, INFO('Meridian Mail Gateway 1.9', 'Meridian Mail Gateway 1.9', "D:20260810120000+01'00'", "D:20260810120000+01'00'"));
  d.obj(10, '<< /Type /Filespec /F (statement.pdf) /UF (statement.pdf) /EF << /F 11 0 R >> >>');
  // Deliberately UNCOMPRESSED, so the inner file's markers really are present
  // as bytes in the outer file. That is the trap.
  d.streamObj(11, '/Type /EmbeddedFile /Subtype /application#2Fpdf', inner);

  d.xrefTable({ size: 12, root: 1, info: 9, id: '415454414348454421', prev: null });
  return d.bytes();
}

/* ── 6. eof-in-stream.pdf — %%EOF inside page content ──────────────── */

function eofInStream() {
  const d = new Doc();
  const body = textStream([
    [60, 780, 18, 'F2', 'THE MARKER INSIDE THE TEXT'],
    [60, 748, 11, 'F1', 'This document was saved once. Its page content contains the'],
    [60, 732, 11, 'F1', 'characters %%EOF and the word startxref, because it is a page'],
    [60, 716, 11, 'F1', 'about PDF structure and it prints them.'],
    [60, 684, 11, 'F1', '%%EOF'],
    [60, 668, 11, 'F1', 'startxref 12345'],
    [60, 636, 11, 'F1', 'A reader that scans bytes finds those and invents a version of'],
    [60, 620, 11, 'F1', 'this document that was never saved.'],
  ]);

  d.obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  d.obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  d.obj(3, page(5, 2).replace('/Parent 2 0 R', '/Parent 2 0 R'));
  d.streamObj(5, '', body);
  d.obj(7, FONT);
  d.obj(8, FONT_BOLD);
  d.obj(9, INFO('Meridian Docs 1.0', 'Meridian Docs 1.0', "D:20260812093000+01'00'", "D:20260812093000+01'00'"));
  d.xrefTable({ size: 10, root: 1, info: 9, id: '454F46494E535452', prev: null });
  return d.bytes();
}

/* ── write them ────────────────────────────────────────────────────── */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const SAMPLES = [
  {
    file: 'statement-edited.pdf',
    build: statementEdited,
    label: 'A payslip saved three times',
    blurb: 'Both earlier versions are still inside the file. The net-pay figure is different in each one.',
    revisions: 3,
  },
  {
    file: 'signed-then-appended.pdf',
    build: signedThenAppended,
    label: 'Signed, then added to',
    blurb: 'A digital signature, and then more bytes after it — which is ordinary, and which peelback describes without judging.',
    revisions: 2,
  },
  {
    file: 'modern-payslip.pdf',
    build: modernPayslip,
    label: 'A modern file with no “xref” in it',
    blurb: 'Compressed cross-reference and object streams. Two saves, invisible to anything that searches for keywords.',
    revisions: 2,
  },
  {
    file: 'linearized-trap.pdf',
    build: linearizedTrap,
    label: 'Trap: one save that looks like two',
    blurb: 'Web-optimised, so there is a second %%EOF near the start. peelback reports one save.',
    revisions: 1,
  },
  {
    file: 'attachment-trap.pdf',
    build: attachmentTrap,
    label: 'Trap: a PDF with a PDF inside it',
    blurb: 'The attachment brings four %%EOF markers of its own. peelback reports one save, and names the attachment.',
    revisions: 1,
  },
  {
    file: 'eof-in-stream.pdf',
    build: eofInStream,
    label: 'Trap: %%EOF printed on the page',
    blurb: 'The marker appears in the page text. peelback reports one save.',
    revisions: 1,
  },
];

const index = [];
for (const sample of SAMPLES) {
  const bytes = sample.build();
  writeFileSync(join(OUT, sample.file), bytes);
  index.push({
    file: sample.file,
    label: sample.label,
    blurb: sample.blurb,
    revisions: sample.revisions,
    bytes: bytes.length,
  });
  console.log(`samples: ${sample.file} — ${bytes.length.toLocaleString()} bytes, ${sample.revisions} save(s)`);
}

writeFileSync(join(OUT, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
console.log(`samples: wrote index.json with ${index.length} entries`);
