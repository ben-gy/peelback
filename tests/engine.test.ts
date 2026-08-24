// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Ben Richardson <hi@ben.gy>
// Additional terms apply under AGPL-3.0 section 7(b) — see ADDITIONAL-TERMS.md

/*
 * The parts of the reader that are pure functions over bytes: the object
 * lexer, the PNG predictor, the two date formats, the XMP scanner, the
 * signature range arithmetic and the producer table.
 *
 * Several of these test a specific way of being wrong that a real PDF writer
 * has been observed to cause. Those are marked, because a test whose reason is
 * recorded survives a refactor and one whose reason is not gets deleted.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import {
  PdfName, PdfRef, PdfString, PdfSyntaxError,
  indexOfBytes, lastIndexOfBytes, parseObject, readToken, skipWhite, asciiBytes,
} from '../src/pdf/lexer.ts';
import { applyPredictor, paeth } from '../src/pdf/predictor.ts';
import { flateDecode } from '../src/pdf/inflate.ts';
import { parsePdfDate, parseXmpDate } from '../src/pdf/dates.ts';
import { parseXmp } from '../src/pdf/xmp.ts';
import { identifyProducer } from '../src/pdf/producers.ts';
import { isSaneByteRange } from '../src/pdf/signatures.ts';
import { analyse, isPdf } from '../src/analyse.ts';
import { scanRevisions } from '../src/pdf/revisions.ts';
import { decodeTextString } from '../src/pdf/doc.ts';

const SAMPLES = join(fileURLToPath(new URL('..', import.meta.url)), 'public', 'samples');
const bytes = (text: string) => new Uint8Array(Buffer.from(text, 'latin1'));
const load = (name: string) => new Uint8Array(readFileSync(join(SAMPLES, name)));

/* ── the lexer ─────────────────────────────────────────────────────── */

describe('the object lexer', () => {
  it('reads a dictionary with nested values', () => {
    const { value } = parseObject(bytes('<< /Type /Page /MediaBox [0 0 595 842] /Count 2 >>'), 0);
    expect(value).toBeInstanceOf(Map);
    const dict = value as Map<string, unknown>;
    expect((dict.get('Type') as PdfName).name).toBe('Page');
    expect(dict.get('MediaBox')).toEqual([0, 0, 595, 842]);
    expect(dict.get('Count')).toBe(2);
  });

  it('reads an indirect reference, and does not mistake two numbers for one', () => {
    const ref = parseObject(bytes('12 0 R'), 0).value as PdfRef;
    expect(ref).toBeInstanceOf(PdfRef);
    expect(ref.num).toBe(12);
    // "12 0" with no R is just the number 12 followed by something else.
    expect(parseObject(bytes('12 0'), 0).value).toBe(12);
    // A real number can never begin a reference.
    expect(parseObject(bytes('12.0 0 R'), 0).value).toBe(12);
  });

  it('handles escaped parentheses in a literal string', () => {
    // ReportLab really writes this: 'ReportLab PDF Library - \(opensource\)'.
    // A regex like /\(([^)]*)\)/ truncates it at the first escaped bracket.
    const s = parseObject(bytes('(ReportLab PDF Library - \\(open source\\))'), 0).value as PdfString;
    expect(decodeTextString(s)).toBe('ReportLab PDF Library - (open source)');
  });

  it('handles balanced unescaped parentheses, which are also legal', () => {
    const s = parseObject(bytes('(Acrobat Distiller 24.1 (Macintosh))'), 0).value as PdfString;
    expect(decodeTextString(s)).toBe('Acrobat Distiller 24.1 (Macintosh)');
  });

  it('handles octal and backslash escapes', () => {
    const s = parseObject(bytes('(A\\101\\n\\(\\\\)'), 0).value as PdfString;
    expect(decodeTextString(s)).toBe('AA\n(\\');
  });

  it('reads a hex string, padding an odd digit count with a trailing zero', () => {
    expect((parseObject(bytes('<48656C6C6F>'), 0).value as PdfString).bytes).toEqual(
      new Uint8Array([0x48, 0x65, 0x6c, 0x6c, 0x6f]),
    );
    // §7.3.4.3: an odd final digit is padded with 0, so <414> is 0x41 0x40.
    expect((parseObject(bytes('<414>'), 0).value as PdfString).bytes).toEqual(new Uint8Array([0x41, 0x40]));
  });

  it('decodes a UTF-16BE text string, which is how non-ASCII titles are written', () => {
    // <FEFF 0043 0061 0066 00E9> = "Café"
    const s = parseObject(bytes('<FEFF00430061006600E9>'), 0).value as PdfString;
    expect(decodeTextString(s)).toBe('Café');
  });

  it('decodes a name with #xx escapes', () => {
    expect((parseObject(bytes('/application#2Fpdf'), 0).value as PdfName).name).toBe('application/pdf');
  });

  it('skips comments, which may appear anywhere whitespace may', () => {
    const src = bytes('% a comment containing %%EOF\n<< /A 1 >>');
    const dict = parseObject(src, 0).value as Map<string, unknown>;
    expect(dict.get('A')).toBe(1);
  });

  it('throws rather than guessing at something it does not understand', () => {
    expect(() => parseObject(bytes('<< /A'), 0)).toThrow(PdfSyntaxError);
    expect(() => parseObject(bytes('@nonsense'), 0)).toThrow(PdfSyntaxError);
    expect(() => parseObject(bytes('(unterminated'), 0)).toThrow(PdfSyntaxError);
  });

  it('finds byte sequences forwards and backwards', () => {
    const hay = bytes('aa%%EOFbb%%EOFcc');
    const needle = asciiBytes('%%EOF');
    expect(indexOfBytes(hay, needle)).toBe(2);
    expect(indexOfBytes(hay, needle, 3)).toBe(9);
    expect(lastIndexOfBytes(hay, needle)).toBe(9);
    expect(indexOfBytes(hay, asciiBytes('zzz'))).toBe(-1);
  });

  it('reads tokens and steps over whitespace of every kind', () => {
    const src = bytes('\r\n\t \f\0startxref\n1234');
    const first = readToken(src, 0);
    expect(first.token).toBe('startxref');
    expect(readToken(src, first.end).token).toBe('1234');
    expect(skipWhite(bytes('   x'), 0)).toBe(3);
  });
});

/* ── the predictor ─────────────────────────────────────────────────── */

describe('PNG predictor un-filtering', () => {
  it('computes the Paeth predictor as RFC 2083 defines it', () => {
    // RFC 2083 §6.6: p = a+b-c; if pa<=pb AND pa<=pc → a; else if pb<=pc → b;
    // else c. The tie-breaking is the part everyone gets wrong, so the cases
    // below are chosen to land on each of the three branches.
    expect(paeth(0, 0, 0)).toBe(0);
    // p=15, pa=5, pb=5, pc=0. pa<=pc is FALSE and pb<=pc is FALSE, so c wins
    // even though it is the furthest from p in the naive reading.
    expect(paeth(10, 20, 15)).toBe(15);
    // p=110, pa=10, pb=60, pc=70 → a.
    expect(paeth(100, 50, 40)).toBe(100);
    // p=0, pa=1, pb=2, pc=3 → a.
    expect(paeth(1, 2, 3)).toBe(1);
    // p=200, pa=100, pb=0, pc=100 → b.
    expect(paeth(100, 200, 100)).toBe(200);
  });

  it('reverses the Up filter, which is what /Predictor 12 means', () => {
    // Two rows of five, each prefixed with filter type 2 (Up).
    const original = [
      [1, 0, 0, 0, 10],
      [1, 0, 0, 0, 20],
    ];
    const encoded: number[] = [];
    let prev = [0, 0, 0, 0, 0];
    for (const row of original) {
      encoded.push(2, ...row.map((v, i) => (v - prev[i]) & 0xff));
      prev = row;
    }
    const out = applyPredictor(new Uint8Array(encoded), {
      predictor: 12, colors: 1, bitsPerComponent: 8, columns: 5,
    });
    expect([...out]).toEqual([...original[0], ...original[1]]);
  });

  it('reverses every filter type', () => {
    const rows = [
      [0, 5, 9, 200, 255],
      [1, 5, 9, 200, 255],
      [2, 5, 9, 200, 255],
      [3, 5, 9, 200, 255],
      [4, 5, 9, 200, 255],
    ];
    const out = applyPredictor(new Uint8Array(rows.flat()), {
      predictor: 12, colors: 1, bitsPerComponent: 8, columns: 4,
    });
    expect(out.length).toBe(20);
    // Row 0 is filter None, so it passes straight through.
    expect([...out.subarray(0, 4)]).toEqual([5, 9, 200, 255]);
  });

  it('passes data through untouched when there is no predictor', () => {
    const data = new Uint8Array([1, 2, 3]);
    expect(applyPredictor(data, { predictor: 1, colors: 1, bitsPerComponent: 8, columns: 3 })).toBe(data);
  });

  it('refuses a filter type outside 0–4 rather than producing noise', () => {
    expect(() =>
      applyPredictor(new Uint8Array([9, 1, 2, 3, 4]), {
        predictor: 12, colors: 1, bitsPerComponent: 8, columns: 4,
      }),
    ).toThrow(/filter type 9/);
  });

  it('refuses a stream too short to hold one row', () => {
    expect(() =>
      applyPredictor(new Uint8Array([2, 1]), { predictor: 12, colors: 1, bitsPerComponent: 8, columns: 5 }),
    ).toThrow(/less than one/);
  });
});

/* ── Flate ─────────────────────────────────────────────────────────── */

describe('FlateDecode', () => {
  const payload = Buffer.from('x'.repeat(800) + 'the end', 'latin1');

  it('reads an ordinary zlib stream', () => {
    expect(Buffer.from(flateDecode(new Uint8Array(deflateSync(payload))))).toEqual(payload);
  });

  it('IGNORES TRAILING BYTES — the property PDF actually needs', () => {
    // A stream's extent comes from /Length, which writers make generous, and
    // the end-of-line before `endstream` is itself trailing data.
    // DecompressionStream throws here, by specification; this must not.
    const withJunk = Buffer.concat([deflateSync(payload), Buffer.from('\nendstream\nendobj\n')]);
    expect(Buffer.from(flateDecode(new Uint8Array(withJunk)))).toEqual(payload);
  });

  it('refuses a truncated stream rather than returning half a table', () => {
    const cut = deflateSync(payload).subarray(0, 20);
    expect(() => flateDecode(new Uint8Array(cut))).toThrow(/not readable Flate data/);
  });

  it('returns empty input unchanged', () => {
    expect(flateDecode(new Uint8Array(0)).length).toBe(0);
  });
});

/* ── dates ─────────────────────────────────────────────────────────── */

describe('PDF dates', () => {
  it('reads the dominant real-world form, with its trailing apostrophe', () => {
    const d = parsePdfDate("D:20260701090412+01'00'");
    expect(d?.epochMs).toBe(Date.UTC(2026, 6, 1, 8, 4, 12));
    expect(d?.offsetMinutes).toBe(60);
    expect(d?.display).toContain('1 July 2026');
  });

  it('reads the spec-illegal Z00\'00\' that macOS and Ghostscript emit', () => {
    // Z should terminate the string; Quartz and Ghostscript append an offset
    // anyway. A parser that rejects trailing data fails on every Mac printout.
    const d = parsePdfDate("D:20240115103000Z00'00'");
    expect(d?.epochMs).toBe(Date.UTC(2024, 0, 15, 10, 30, 0));
    expect(d?.offsetMinutes).toBe(0);
  });

  it('reads a bare date with no time and no offset', () => {
    expect(parsePdfDate('D:20240102')?.display).toBe('2 January 2024');
  });

  it('reads a negative offset', () => {
    const d = parsePdfDate("D:19970915110347-08'00'");
    expect(d?.epochMs).toBe(Date.UTC(1997, 8, 15, 19, 3, 47));
  });

  it('keeps the raw string and reports it unreadable rather than inventing a date', () => {
    // 'D:191030127180504' — 15 digits, emitted by Acrobat Distiller 3.0.
    const d = parsePdfDate('D:191030127180504');
    expect(d?.epochMs).toBeNull();
    expect(d?.raw).toBe('D:191030127180504');
    expect(parsePdfDate('not a date at all')?.epochMs).toBeNull();
  });

  it('tolerates a missing D: prefix', () => {
    expect(parsePdfDate('20240102030405Z')?.epochMs).toBe(Date.UTC(2024, 0, 2, 3, 4, 5));
  });

  it('returns null for nothing', () => {
    expect(parsePdfDate(null)).toBeNull();
    expect(parsePdfDate('   ')).toBeNull();
  });

  it('reads XMP dates, which are ISO 8601 and a different format entirely', () => {
    const d = parseXmpDate('2020-06-01T09:46:54+10:00');
    expect(d?.epochMs).toBe(Date.parse('2020-06-01T09:46:54+10:00'));
    expect(parseXmpDate('not a date')?.epochMs).toBeNull();
  });
});

/* ── XMP ───────────────────────────────────────────────────────────── */

describe('the XMP reader', () => {
  const HISTORY = `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>
    <x:xmpmeta xmlns:x="adobe:ns:meta/">
      <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
        <rdf:Description rdf:about=""
          xmlns:xmp="http://ns.adobe.com/xap/1.0/"
          xmlns:pdf="http://ns.adobe.com/pdf/1.3/"
          xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
          xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#"
          xmp:CreatorTool="Adobe Illustrator 24.1 (Macintosh)"
          xmpMM:DocumentID="xmp.did:AAAA"
          xmpMM:InstanceID="xmp.iid:BBBB">
          <pdf:Producer>Adobe PDF library 15.00</pdf:Producer>
          <xmp:ModifyDate>2020-06-01T09:46:54+10:00</xmp:ModifyDate>
          <xmpMM:History>
            <rdf:Seq>
              <rdf:li rdf:parseType="Resource">
                <stEvt:action>created</stEvt:action>
                <stEvt:when>2020-05-30T11:00:00+10:00</stEvt:when>
                <stEvt:softwareAgent>Adobe Illustrator 24.1 (Macintosh)</stEvt:softwareAgent>
              </rdf:li>
              <rdf:li rdf:parseType="Resource">
                <stEvt:action>saved</stEvt:action>
                <stEvt:when>2020-06-01T09:46:54+10:00</stEvt:when>
                <stEvt:softwareAgent>Adobe Illustrator 24.1 (Macintosh)</stEvt:softwareAgent>
                <stEvt:changed>/</stEvt:changed>
              </rdf:li>
            </rdf:Seq>
          </xmpMM:History>
        </rdf:Description>
      </rdf:RDF>
    </x:xmpmeta><?xpacket end="w"?>`;

  it('reads properties written as child elements', () => {
    const xmp = parseXmp(new Uint8Array(Buffer.from(HISTORY, 'utf8')));
    expect(xmp.present).toBe(true);
    expect(xmp.producer).toBe('Adobe PDF library 15.00');
    expect(xmp.modifyDate).toBe('2020-06-01T09:46:54+10:00');
  });

  it('reads properties written as attributes — the other legal spelling', () => {
    // A reader that handles only one of the two spellings silently returns
    // nothing on about half the files in the world.
    const xmp = parseXmp(new Uint8Array(Buffer.from(HISTORY, 'utf8')));
    expect(xmp.creatorTool).toBe('Adobe Illustrator 24.1 (Macintosh)');
    expect(xmp.documentId).toBe('xmp.did:AAAA');
    expect(xmp.instanceId).toBe('xmp.iid:BBBB');
  });

  it('reads the save history in order', () => {
    const xmp = parseXmp(new Uint8Array(Buffer.from(HISTORY, 'utf8')));
    expect(xmp.history).toHaveLength(2);
    expect(xmp.history[0].action).toBe('created');
    expect(xmp.history[1].action).toBe('saved');
    expect(xmp.history[1].softwareAgent).toBe('Adobe Illustrator 24.1 (Macintosh)');
    expect(xmp.history[1].changed).toBe('/');
  });

  it('reads a history written entirely in attribute form', () => {
    const attrs = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description>
      <xmpMM:History><rdf:Seq>
        <rdf:li stEvt:action="converted" stEvt:when="2021-01-01T00:00:00Z" stEvt:softwareAgent="Ghostscript" rdf:parseType="Resource"/>
      </rdf:Seq></xmpMM:History>
    </rdf:Description></rdf:RDF></x:xmpmeta>`;
    const xmp = parseXmp(new Uint8Array(Buffer.from(attrs, 'utf8')));
    expect(xmp.history).toHaveLength(1);
    expect(xmp.history[0].softwareAgent).toBe('Ghostscript');
    expect(xmp.history[0].action).toBe('converted');
  });

  it('unescapes entities and skips comments and CDATA', () => {
    const xml = `<rdf:Description><!-- a comment --><pdf:Producer>A &amp; B &lt;3</pdf:Producer></rdf:Description>`;
    expect(parseXmp(new Uint8Array(Buffer.from(xml, 'utf8'))).producer).toBe('A & B <3');
  });

  it('reports absence as absence rather than throwing', () => {
    expect(parseXmp(null).present).toBe(false);
    expect(parseXmp(new Uint8Array(0)).present).toBe(false);
    expect(parseXmp(new Uint8Array(Buffer.from('not xml at all'))).present).toBe(false);
    // A packet with no history is the overwhelmingly common case — it must
    // produce an empty list, never an error.
    const bare = `<rdf:Description xmlns:pdf="x"><pdf:Producer>Word</pdf:Producer></rdf:Description>`;
    const xmp = parseXmp(new Uint8Array(Buffer.from(bare, 'utf8')));
    expect(xmp.present).toBe(true);
    expect(xmp.history).toEqual([]);
  });

  it('does not need DOMParser, which does not exist in a Web Worker', () => {
    // The reader runs in a worker. This is the reason it is hand-rolled, and
    // this assertion is what stops somebody "simplifying" it back.
    const source = readFileSync(join(fileURLToPath(new URL('..', import.meta.url)), 'src', 'pdf', 'xmp.ts'), 'utf8');
    expect(source).not.toMatch(/new\s+DOMParser/);
  });
});

/* ── producers ─────────────────────────────────────────────────────── */

describe('the producer table', () => {
  it('identifies the strings that matter, with their benign explanation', () => {
    expect(identifyProducer('Skia/PDF m151')?.label).toMatch(/Chrome or Edge/);
    expect(identifyProducer('macOS Version 26.5.2 (Build 25F84) Quartz PDFContext')?.label).toMatch(/macOS/);
    expect(identifyProducer('Microsoft® Word for Microsoft 365')?.label).toBe('Microsoft Word');
    expect(identifyProducer('pdfTeX-1.40.25')?.label).toMatch(/pdfTeX/);
    expect(identifyProducer('Microsoft: Print To PDF')?.label).toMatch(/Windows/);
  });

  it('prefers the most specific match — a longer pattern is never shadowed', () => {
    // 'Adobe PDF Library' must beat 'Adobe Acrobat'-style general matches.
    expect(identifyProducer('Adobe PDF Library 25.1.40')?.label).toBe('Adobe PDF Library');
    expect(identifyProducer('iTextSharp 5.5.13')?.label).toMatch(/iTextSharp/);
    expect(identifyProducer('iText® Core 7.2.3')?.label).toBe('iText');
  });

  it('says out loud that a general-purpose library is what real institutions use', () => {
    // The whole point of the table. The US Government Publishing Office
    // publishes the Code of Federal Regulations with iText.
    expect(identifyProducer('iText® Core 7.2.3')?.benign).toMatch(/Government Publishing Office/);
  });

  it('returns null rather than guessing at an unknown string', () => {
    expect(identifyProducer('Meridian Payroll Engine 7.2')).toBeNull();
    expect(identifyProducer(null)).toBeNull();
    expect(identifyProducer('')).toBeNull();
  });
});

/* ── signature ranges ──────────────────────────────────────────────── */

describe('the /ByteRange sanity gate', () => {
  it('accepts the ordinary shape', () => {
    expect(isSaneByteRange([0, 1000, 2000, 500], 2500)).toBe(true);
  });

  it('rejects the shapes that would let a file induce a false claim', () => {
    // "bytes were appended after signing" is the most accusatory sentence the
    // tool can produce, so it is exactly the one to induce with a crafted range.
    expect(isSaneByteRange([100, 1000, 2000, 500], 2500)).toBe(false); // not from 0
    expect(isSaneByteRange([0, 0, 2000, 500], 2500)).toBe(false); // empty first span
    expect(isSaneByteRange([0, 3000, 2000, 500], 2500)).toBe(false); // spans overlap
    expect(isSaneByteRange([0, 1000, 2000, 5000], 2500)).toBe(false); // past the end
    expect(isSaneByteRange([0, -1, 2000, 500], 2500)).toBe(false); // negative
    expect(isSaneByteRange([0, 1000, 2000], 2500)).toBe(false); // wrong length
    expect(isSaneByteRange(null, 2500)).toBe(false);
    expect(isSaneByteRange([0, 10, 20, 5], 0)).toBe(false); // empty file
  });

  it('reads the signature in the sample and says the appended bytes are ordinary', () => {
    const a = analyse('signed-then-appended.pdf', load('signed-then-appended.pdf'));
    expect(a.signatures).toHaveLength(1);
    const sig = a.signatures[0];
    expect(sig.byteRange).not.toBeNull();
    expect(sig.startsAtZero).toBe(true);
    expect(sig.signerName).toBe('H. Okonjo, Meridian HR');
    expect(sig.bytesAfter).toBeGreaterThan(0);
    // The description must name what the later save did, and must not judge it.
    expect(sig.afterDescription).toMatch(/come after/);
    expect(sig.afterDescription).toMatch(/comment or annotation/);
    expect(sig.afterDescription).toMatch(/approval signature/);
  });
});

/* ── whole-file behaviour ──────────────────────────────────────────── */

describe('reading a whole file', () => {
  it('recognises a PDF by its header, not by its name', () => {
    expect(isPdf(bytes('%PDF-1.7\n...'))).toBe(true);
    expect(isPdf(bytes('PK this is a zip'))).toBe(false);
  });

  it('measures offsets from the header when a gateway has prepended junk', () => {
    // §7.5.2 permits bytes before %PDF-, and every offset inside the file is
    // then relative to the header. Mail gateways, scanners and fax bridges do
    // this to real payslips. Measuring from byte zero rejects a perfectly good
    // document — or worse, cuts a revision in the wrong place.
    const original = load('statement-edited.pdf');
    const junk = Buffer.from('Received: from mail.example.invalid\r\n\r\n', 'latin1');
    const prefixed = new Uint8Array(junk.length + original.length);
    prefixed.set(junk, 0);
    prefixed.set(original, junk.length);

    const scan = scanRevisions(prefixed);
    expect(scan.headerOffset).toBe(junk.length);
    expect(scan.revisions).toHaveLength(3);
    expect(scan.revisions.every((r) => r.structureOk)).toBe(true);
    // The last revision ends at the end of the PDF, not of the delivered file.
    expect(scan.revisions[2].endOffset).toBe(original.length);
    expect(scan.warnings.join(' ')).toContain('in front of');
  });

  it('a revision sliced from a junk-prefixed file is itself a valid PDF', () => {
    const original = load('statement-edited.pdf');
    const junk = Buffer.from('X'.repeat(64), 'latin1');
    const prefixed = new Uint8Array(junk.length + original.length);
    prefixed.set(junk, 0);
    prefixed.set(original, junk.length);

    const scan = scanRevisions(prefixed);
    for (const rev of scan.revisions) {
      const slice = prefixed.slice(scan.headerOffset, scan.headerOffset + rev.endOffset);
      expect(isPdf(slice)).toBe(true);
      // And it re-reads on its own, with no knowledge of where it came from.
      const again = scanRevisions(slice);
      expect(again.headerOffset).toBe(0);
      expect(again.revisions.length).toBeGreaterThan(0);
    }
  });

  it('refuses an empty file and a file that is not a PDF', () => {
    expect(isPdf(new Uint8Array(0))).toBe(false);
    expect(() => analyse('x.pdf', bytes('not a pdf'))).toThrow();
  });

  it('produces a complete analysis for every sample', () => {
    for (const name of [
      'statement-edited.pdf', 'signed-then-appended.pdf', 'modern-payslip.pdf',
      'linearized-trap.pdf', 'attachment-trap.pdf', 'eof-in-stream.pdf',
    ]) {
      const a = analyse(name, load(name));
      expect(a.saveCount).toBeGreaterThan(0);
      expect(a.revisions).toHaveLength(a.saveCount);
      expect(a.pdfVersion).toMatch(/^1\.\d$/);
      expect(a.findings.length).toBeGreaterThan(0);
      expect(a.objectCount).toBeGreaterThan(0);
      // The last revision is always the whole document.
      expect(a.revisions[a.revisions.length - 1].byteLength).toBe(a.fileBytes - a.headerOffset);
    }
  });

  it('always states the base rate when the file was saved more than once', () => {
    const a = analyse('statement-edited.pdf', load('statement-edited.pdf'));
    const text = a.findings.map((f) => `${f.title} ${f.detail}`).join(' ');
    expect(text).toMatch(/saved 3 times/);
    expect(text).toMatch(/IRS/);
  });

  it('says explicitly that one save proves nothing', () => {
    const a = analyse('eof-in-stream.pdf', load('eof-in-stream.pdf'));
    const text = a.findings.map((f) => `${f.title} ${f.detail}`).join(' ');
    expect(text).toMatch(/saved once/);
    expect(text).toMatch(/does not mean the document was never changed/i);
  });
});
