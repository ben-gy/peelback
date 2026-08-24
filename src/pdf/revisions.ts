// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Ben Richardson <hi@ben.gy>
// Additional terms apply under AGPL-3.0 section 7(b) — see ADDITIONAL-TERMS.md

/*
 * Turning a cross-reference chain into saved versions of the document.
 *
 * ISO 32000-1 §7.5.6: an incremental update appends the changed objects, a new
 * cross-reference section and a new trailer to the END of the existing file
 * and changes nothing before it. The bytes [0, end-of-section-N] are therefore
 * still, exactly, the file as it stood at save N — not a reconstruction of it.
 * That is what makes this recoverable at all, and it is why a recovered
 * revision is a complete PDF you can open rather than a report about one.
 *
 * Everything else in this file exists to stop that being claimed when it is
 * not true. Three gates, all of which must pass before a revision is offered:
 *
 *   1. REACHABILITY. The section is on the /Prev chain from the last
 *      startxref. Nothing is ever found by scanning.
 *   2. STRUCTURE. The truncated bytes re-parse from scratch, with a fresh
 *      strict parser, into a document with a catalogue and at least one page.
 *      This is what kills the linearisation artefact: the first-page table
 *      yields a ~500-byte file that has /Root and no pages at all.
 *   3. RENDER. pdf.js opens the truncated bytes and reports the same page
 *      count. Applied on the main thread, in gate.ts, because pdf.js brings
 *      its own worker.
 *
 * A revision that fails a gate is not silently dropped — it is reported as
 * unreadable, with the reason. Silence would be indistinguishable from "this
 * file was saved once", which is a different and much more consequential
 * statement.
 */

import { PdfDocument, decodeTextString } from './doc.ts';
import { parseXrefChain, type XrefChain, type XrefSection } from './xref.ts';
import { indexOfBytes, asciiBytes, PdfName, PdfRef, type PdfDict, type PdfValue } from './lexer.ts';

export type RevisionChange =
  | 'signature'
  | 'validation-data'
  | 'annotation'
  | 'form-fill'
  | 'page-content'
  | 'structure'
  | 'unclassified';

export interface Revision {
  /** 1 = the first save. */
  index: number;
  /** Byte length of this revision — the file, as it stood at that save. */
  byteLength: number;
  /** One past the `%%EOF` that closes it. */
  endOffset: number;
  kind: XrefSection['kind'];
  /** Object numbers written in this save. */
  changedObjects: number[];
  /** What kind of change the objects in this save represent. */
  changes: RevisionChange[];
  pageCount: number;
  /** Whether the truncated bytes re-parsed cleanly on their own. */
  structureOk: boolean;
  /** Why they did not, when they did not. */
  structureError: string | null;
  /** Filled in later by the pdf.js gate on the main thread. */
  renderOk: boolean | null;
  renderError: string | null;
  /** The document information as it stood at this save. */
  info: RevisionInfo;
}

export interface RevisionInfo {
  producer: string | null;
  creator: string | null;
  creationDate: string | null;
  modDate: string | null;
  author: string | null;
  title: string | null;
}

export interface RevisionScan {
  revisions: Revision[];
  chain: XrefChain;
  /** The document as it stands now — the newest revision. */
  doc: PdfDocument;
  /** True when the file is linearised, which is web-optimisation, not history. */
  linearized: boolean;
  /**
   * Byte offset of `%PDF-` within the delivered file. Every cross-reference
   * offset in a PDF is measured from the header, NOT from byte zero, and mail
   * gateways, scanners and fax bridges really do prepend junk. Every offset in
   * `revisions` is relative to this, so a caller slicing a revision out must
   * start here.
   */
  headerOffset: number;
  warnings: string[];
}

const LINEARIZED = asciiBytes('/Linearized');

/**
 * True when the file opens with a linearisation parameter dictionary. Checked
 * only in the first 2 kB, where Annex F requires it to be — an occurrence
 * anywhere else belongs to an attachment or to page content.
 */
export function isLinearized(buf: Uint8Array): boolean {
  const head = buf.subarray(0, Math.min(buf.length, 2048));
  return indexOfBytes(head, LINEARIZED) !== -1;
}

function readInfo(doc: PdfDocument): RevisionInfo {
  const info = doc.info;
  // §7.6.1: encryption covers every string in the document, with the trailer's
  // /ID and the Encrypt dictionary as the only exceptions. peelback does not
  // hold the key, so these are ciphertext. Showing them would print a line of
  // mojibake into a report about somebody's payslip and invite it to be read
  // as a finding, which it is not.
  const encrypted = doc.isEncrypted;
  const str = (key: string) => {
    if (encrypted) return null;
    const s = doc.string(info, key);
    if (!s) return null;
    const text = decodeTextString(s).trim();
    return text.length > 0 ? text : null;
  };
  return {
    producer: str('Producer'),
    creator: str('Creator'),
    creationDate: str('CreationDate'),
    modDate: str('ModDate'),
    author: str('Author'),
    title: str('Title'),
  };
}

/**
 * Names what a save did, from the objects it wrote.
 *
 * This is deliberately coarse and deliberately non-judgmental. "This save
 * added a signature" is a fact about the bytes. "This save is suspicious" is
 * not a fact about anything, and nothing in this function can produce it.
 */
function classify(doc: PdfDocument, objects: number[]): RevisionChange[] {
  const found = new Set<RevisionChange>();
  const pageContentStreams = collectContentStreamNumbers(doc);

  for (const num of objects) {
    const value: PdfValue | undefined = doc.getObject(num);
    if (value === undefined) continue;
    const dict = doc.dict(value);

    if (!dict) {
      if (pageContentStreams.has(num)) found.add('page-content');
      continue;
    }

    const type = doc.name(dict, 'Type');
    const subtype = doc.name(dict, 'Subtype');
    const fieldType = doc.name(dict, 'FT');

    if (type === 'Sig' || type === 'DocTimeStamp' || fieldType === 'Sig') {
      // ISO 32000-2 treats a document security store and a document timestamp
      // as validation data rather than a change to the document, and Adobe
      // Reader adds them by itself when a signed file is opened.
      found.add(type === 'DocTimeStamp' ? 'validation-data' : 'signature');
      continue;
    }
    if (dict.has('DSS') || type === 'DSS' || dict.has('VRI')) {
      found.add('validation-data');
      continue;
    }
    if (type === 'Annot') {
      if (subtype === 'Widget') found.add(fieldType ? 'form-fill' : 'annotation');
      else found.add('annotation');
      continue;
    }
    if (type === 'Page') {
      found.add('page-content');
      continue;
    }
    if (type === 'Catalog' || type === 'Pages' || type === 'XRef' || type === 'ObjStm') {
      found.add('structure');
      continue;
    }
    if (pageContentStreams.has(num)) {
      found.add('page-content');
      continue;
    }
    // The Info dictionary has no /Type, so it is recognised by its keys.
    if (dict.has('Producer') || dict.has('CreationDate') || dict.has('ModDate')) {
      found.add('structure');
      continue;
    }
    found.add('unclassified');
  }

  if (found.size === 0) found.add('unclassified');
  return [...found];
}

/** Object numbers of every stream named by a page's /Contents. */
function collectContentStreamNumbers(doc: PdfDocument): Set<number> {
  const out = new Set<number>();
  const catalog = doc.catalog;
  if (!catalog) return out;
  const seen = new Set<number>();

  const walk = (node: PdfDict | null, depth: number) => {
    if (!node || depth > 32 || out.size > 5000) return;
    const contents = node.get('Contents');
    if (contents instanceof PdfRef) out.add(contents.num);
    else if (Array.isArray(contents)) {
      for (const c of contents) if (c instanceof PdfRef) out.add(c.num);
    }
    const kids = doc.array(node, 'Kids');
    if (!kids) return;
    for (const kid of kids) {
      if (kid instanceof PdfRef) {
        if (seen.has(kid.num)) continue;
        seen.add(kid.num);
      }
      walk(doc.dict(kid), depth + 1);
    }
  };
  walk(doc.dict(catalog.get('Pages')), 0);
  return out;
}

/**
 * Reads a file's saved versions.
 *
 * The `%%EOF` count is deliberately not an input to anything here. It is
 * computed elsewhere only so the interface can show the reader the difference
 * between what a byte scan would have said and what the chain actually says.
 */
export function scanRevisions(delivered: Uint8Array): RevisionScan {
  // §7.5.2 permits a PDF to be preceded by other bytes, and every offset in the
  // file is then measured from the header rather than from byte zero. Mail
  // gateways, scanners and fax bridges do this to real payslips. Working from
  // the header onwards is what pdf.js does too (checkHeader → moveStart), and
  // it is also what makes a recovered revision a valid file: the junk is not
  // part of the document.
  const headerOffset = Math.max(0, indexOfBytes(delivered.subarray(0, 1024), asciiBytes('%PDF-')));
  const buf = headerOffset > 0 ? delivered.subarray(headerOffset) : delivered;

  const chain = parseXrefChain(buf);
  const warnings = [...chain.warnings];
  const linearized = isLinearized(buf);

  if (headerOffset > 0) {
    warnings.push(
      `There are ${headerOffset} bytes in front of this file's %PDF- header. That is legal, and it is what a mail ` +
        'gateway or a scanner leaves behind — but every position inside the file is measured from the header, so those ' +
        'bytes are not part of any version and are left out of the ones recovered here.',
    );
  }

  const doc = new PdfDocument(buf, chain.sections);

  // A section whose /Prev points forward is a linearised file's first-page
  // table (Annex F). It and the section it points at are one save, so it is
  // not a boundary. This test is structural and needs no /Linearized keyword,
  // which matters because the keyword can also be sitting inside an
  // attachment.
  const boundaries = chain.sections.filter((s) => !chain.linearFirstPageOffsets.has(s.offset));

  if (boundaries.length !== chain.sections.length) {
    warnings.push(
      'This file is web-optimised, so it carries a second cross-reference table near its start. ' +
        'That is one save, not two — counting end-of-file markers here would have reported a version that never existed.',
    );
  }

  // Oldest first, which is the order a reader thinks in — and de-duplicated by
  // where the revision ENDS, not by which section produced it. Two sections
  // that resolve to the same boundary are one save, and reporting them twice
  // would hand the reader two identical "earlier versions".
  const byEnd = new Map<number, XrefSection>();
  for (const section of boundaries) {
    if (!byEnd.has(section.revisionEnd)) byEnd.set(section.revisionEnd, section);
  }
  const ordered = [...byEnd.values()].sort((a, b) => a.revisionEnd - b.revisionEnd);

  const revisions: Revision[] = [];
  ordered.forEach((section, i) => {
    const endOffset = section.revisionEnd;
    const slice = buf.subarray(0, endOffset);

    let structureOk = false;
    let structureError: string | null = null;
    let pageCount = 0;
    let info: RevisionInfo = {
      producer: null, creator: null, creationDate: null, modDate: null, author: null, title: null,
    };
    let changes: RevisionChange[] = ['unclassified'];

    // GATE 2. Re-parse the truncated bytes from scratch, with no knowledge of
    // the file they came from. A revision that cannot stand on its own is not
    // a revision — it is a coincidence.
    try {
      const sliceChain = parseXrefChain(slice);
      const sliceDoc = new PdfDocument(slice, sliceChain.sections);
      if (!sliceDoc.catalog) throw new Error('it has no document catalogue');
      pageCount = sliceDoc.countPages();
      if (pageCount === 0) throw new Error('it contains no pages');
      info = readInfo(sliceDoc);
      changes = classify(sliceDoc, [...section.entries.keys()].sort((a, b) => a - b));
      structureOk = true;
    } catch (err) {
      structureError = (err as Error).message;
    }

    revisions.push({
      index: i + 1,
      byteLength: endOffset,
      endOffset,
      kind: section.kind,
      changedObjects: [...section.entries.keys()].sort((a, b) => a - b),
      changes,
      pageCount,
      structureOk,
      structureError,
      renderOk: null,
      renderError: null,
      info,
    });
  });

  return { revisions, chain, doc, linearized, headerOffset, warnings };
}

/**
 * How many `%%EOF` markers the file contains. Shown to the reader ONLY as a
 * contrast with the real answer — never used to decide anything.
 */
export function countEofMarkers(buf: Uint8Array): number {
  const marker = asciiBytes('%%EOF');
  let count = 0;
  let at = indexOfBytes(buf, marker, 0);
  while (at !== -1) {
    count += 1;
    at = indexOfBytes(buf, marker, at + marker.length);
  }
  return count;
}

export { PdfName };
