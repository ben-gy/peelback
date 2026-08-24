// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Ben Richardson <hi@ben.gy>
// Additional terms apply under AGPL-3.0 section 7(b) — see ADDITIONAL-TERMS.md

/*
 * The whole product rests on one number: how many times a file was saved.
 *
 * Three of these six fixtures are traps — a linearised file, a file with a PDF
 * attached to it, and a file that prints `%%EOF` on the page. Each of them
 * makes a scan-based reader report earlier versions of a document that was
 * saved exactly once. The `naive %%EOF count` assertions below are there to
 * prove the traps are really armed: if a fixture stops containing the extra
 * markers, the test that says peelback ignores them stops meaning anything.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { scanRevisions, countEofMarkers, isLinearized } from '../src/pdf/revisions.ts';
import { parseXrefChain } from '../src/pdf/xref.ts';
import { PdfDocument } from '../src/pdf/doc.ts';

const SAMPLES = join(fileURLToPath(new URL('..', import.meta.url)), 'public', 'samples');

function load(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(SAMPLES, name)));
}

describe('revision counting', () => {
  it('finds all three saves in a file that really was saved three times', () => {
    const buf = load('statement-edited.pdf');
    const { revisions } = scanRevisions(buf);
    expect(revisions).toHaveLength(3);
    expect(revisions.every((r) => r.structureOk)).toBe(true);
    expect(revisions.map((r) => r.pageCount)).toEqual([2, 2, 2]);
    // Each revision is a prefix of the next, and the last is the whole file.
    expect(revisions[0].byteLength).toBeLessThan(revisions[1].byteLength);
    expect(revisions[1].byteLength).toBeLessThan(revisions[2].byteLength);
    expect(revisions[2].byteLength).toBe(buf.length);
  });

  it('reads the producer as it stood at each save, not just the current one', () => {
    const { revisions } = scanRevisions(load('statement-edited.pdf'));
    expect(revisions.map((r) => r.info.producer)).toEqual([
      'Meridian Payroll Engine 7.2',
      'Acrobat Distiller 24.1 (Macintosh)',
      'Skia/PDF m124',
    ]);
  });

  it('reads a modern file whose cross-reference tables are compressed streams', () => {
    const buf = load('modern-payslip.pdf');
    // The keywords a scanning reader looks for are not in this file. (Matched
    // with their delimiters: `xref` also occurs inside `startxref`, and a byte
    // pair inside a compressed stream can spell anything.)
    const text = Buffer.from(buf).toString('latin1');
    expect(text).not.toMatch(/(^|[\r\n])xref[\r\n]/);
    expect(text).not.toMatch(/(^|[\r\n])trailer[\r\n]/);

    const { revisions, chain } = scanRevisions(buf);
    expect(chain.sections.every((s) => s.kind === 'stream')).toBe(true);
    expect(revisions).toHaveLength(2);
    expect(revisions.every((r) => r.structureOk)).toBe(true);
    expect(revisions.map((r) => r.pageCount)).toEqual([2, 2]);
  });

  it('resolves objects that live inside an object stream', () => {
    const buf = load('modern-payslip.pdf');
    const chain = parseXrefChain(buf);
    const doc = new PdfDocument(buf, chain.sections);
    expect(doc.catalog).not.toBeNull();
    expect(doc.countPages()).toBe(2);
    expect(doc.info?.size).toBeGreaterThan(0);
  });
});

describe('the traps — a save that never happened must never be reported', () => {
  it('reports ONE save for a linearised file, which has two %%EOF markers', () => {
    const buf = load('linearized-trap.pdf');
    // Two structural markers, plus the ones the page prints while explaining
    // itself. A scan-based reader would report three earlier versions.
    expect(countEofMarkers(buf)).toBeGreaterThanOrEqual(2); // the trap is armed
    expect(isLinearized(buf)).toBe(true);

    const { revisions, warnings } = scanRevisions(buf);
    expect(revisions).toHaveLength(1);
    expect(revisions[0].byteLength).toBe(buf.length);
    expect(warnings.join(' ')).toContain('web-optimised');
  });

  it('reports ONE save for a file with a three-save PDF attached to it', () => {
    const buf = load('attachment-trap.pdf');
    // The attachment brings its own markers along; a byte scan sees all of them.
    expect(countEofMarkers(buf)).toBeGreaterThanOrEqual(4);

    const { revisions, doc } = scanRevisions(buf);
    expect(revisions).toHaveLength(1);
    expect(revisions[0].byteLength).toBe(buf.length);
    expect(revisions[0].pageCount).toBe(1);
    // ...and the attachment is named rather than ignored.
    expect(doc.embeddedFileNames()).toContain('statement.pdf');
  });

  it('reports ONE save for a file that prints %%EOF and startxref on the page', () => {
    const buf = load('eof-in-stream.pdf');
    expect(countEofMarkers(buf)).toBeGreaterThanOrEqual(2); // the trap is armed
    const { revisions } = scanRevisions(buf);
    expect(revisions).toHaveLength(1);
    expect(revisions[0].byteLength).toBe(buf.length);
  });

  it('never yields a revision with no pages in it', () => {
    for (const name of ['linearized-trap.pdf', 'attachment-trap.pdf', 'statement-edited.pdf', 'modern-payslip.pdf']) {
      const { revisions } = scanRevisions(load(name));
      for (const r of revisions) {
        if (r.structureOk) expect(r.pageCount).toBeGreaterThan(0);
      }
    }
  });
});

describe('what a save did', () => {
  it('calls a save that adds a signature a signature', () => {
    const { revisions } = scanRevisions(load('signed-then-appended.pdf'));
    expect(revisions).toHaveLength(2);
    expect(revisions[0].changes).toContain('signature');
  });

  it('calls a save that adds a comment an annotation', () => {
    const { revisions } = scanRevisions(load('signed-then-appended.pdf'));
    expect(revisions[1].changes).toContain('annotation');
  });

  it('calls a save that rewrites page content page content', () => {
    const { revisions } = scanRevisions(load('statement-edited.pdf'));
    expect(revisions[1].changes).toContain('page-content');
    expect(revisions[2].changes).toContain('page-content');
  });
});

describe('a recovered revision is a real PDF, not a report about one', () => {
  it('each earlier revision re-parses on its own with a fresh strict parser', () => {
    const buf = load('statement-edited.pdf');
    const { revisions } = scanRevisions(buf);
    for (const r of revisions) {
      const slice = buf.subarray(0, r.endOffset);
      const chain = parseXrefChain(slice);
      const doc = new PdfDocument(slice, chain.sections);
      expect(doc.catalog).not.toBeNull();
      expect(doc.countPages()).toBe(2);
    }
  });

  it('the earlier revisions really do differ — the net-pay figure changes', () => {
    const buf = load('statement-edited.pdf');
    const { revisions } = scanRevisions(buf);
    const figures = revisions.map((r) => {
      const slice = Buffer.from(buf.subarray(0, r.endOffset)).toString('latin1');
      // The page-two content stream is uncompressed in this fixture.
      const match = slice.match(/NET PAY\s+([\d,\.]+)/g);
      return match ? match[match.length - 1] : null;
    });
    expect(new Set(figures).size).toBe(3);
  });

  it('every recovered revision ends with %%EOF, so it is a complete file', () => {
    const buf = load('statement-edited.pdf');
    const { revisions } = scanRevisions(buf);
    for (const r of revisions) {
      const tail = Buffer.from(buf.subarray(Math.max(0, r.endOffset - 16), r.endOffset)).toString('latin1');
      expect(tail).toContain('%%EOF');
    }
  });
});
