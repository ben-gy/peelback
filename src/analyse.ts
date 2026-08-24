// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Ben Richardson <hi@ben.gy>
// Additional terms apply under AGPL-3.0 section 7(b) — see ADDITIONAL-TERMS.md

/*
 * Everything the tool has to say about one file, assembled in one place.
 *
 * The findings list is written to a rule the whole product depends on: it
 * describes, and it never concludes. There is no score, no verdict and no word
 * for "suspicious" anywhere in this file, and a test asserts that the ban
 * holds — see tests/language.test.ts.
 *
 * The reason is measurable rather than squeamish. Six official PDFs published
 * by the IRS, HUD and the US Government Publishing Office were measured while
 * this was designed: five of the six carry more than one end-of-file marker,
 * and in every one of those five at least one marker is not an earlier version
 * of the document. Where an earlier version really was there, a digital
 * signature had put it there. So both halves of the naive reading are wrong,
 * and a tool that treated either as a warning would be telling an American
 * landlord something alarming about the IRS's own W-4 form.
 */

import { PdfDocument } from './pdf/doc.ts';
import { countEofMarkers, scanRevisions } from './pdf/revisions.ts';
import { readSignatures } from './pdf/signatures.ts';
import { parseXmp } from './pdf/xmp.ts';
import { identifyProducer } from './pdf/producers.ts';
import { asciiBytes, indexOfBytes } from './pdf/lexer.ts';
import type { Analysis, Finding, RevisionView } from './types.ts';

/** The `%PDF-1.n` header, which is a claim by the writer, not a measurement. */
function readVersion(buf: Uint8Array): string | null {
  const at = indexOfBytes(buf.subarray(0, 1024), asciiBytes('%PDF-'));
  if (at === -1) return null;
  let out = '';
  for (let i = at + 5; i < at + 12 && i < buf.length; i += 1) {
    const c = String.fromCharCode(buf[i]);
    if (!/[\d.]/.test(c)) break;
    out += c;
  }
  return out || null;
}

export function isPdf(buf: Uint8Array): boolean {
  // §7.5.2 allows the header to be preceded by junk, and readers accept it
  // within the first kilobyte.
  return indexOfBytes(buf.subarray(0, 1024), asciiBytes('%PDF-')) !== -1;
}

export function analyse(fileName: string, bytes: Uint8Array): Analysis {
  const scan = scanRevisions(bytes);
  const { revisions, doc, linearized, headerOffset, warnings } = scan;

  const xmp = parseXmp(doc.metadataBytes());
  const attachments = doc.embeddedFileNames();
  // Measured against the file as the PDF itself measures it — from the header.
  const signatures = readSignatures(doc, bytes.length - headerOffset, revisions);

  const views: RevisionView[] = revisions.map((r, i) => ({
    index: r.index,
    byteLength: r.byteLength,
    endOffset: r.endOffset,
    kind: r.kind,
    changedObjectCount: r.changedObjects.length,
    changes: r.changes,
    pageCount: r.pageCount,
    structureOk: r.structureOk,
    structureError: r.structureError,
    renderOk: null,
    renderError: null,
    renderPageCount: null,
    info: r.info,
    addedBytes: i === 0 ? r.byteLength : r.byteLength - revisions[i - 1].byteLength,
  }));

  const current = revisions.length > 0
    ? revisions[revisions.length - 1].info
    : { producer: null, creator: null, creationDate: null, modDate: null, author: null, title: null };

  return {
    fileName,
    fileBytes: bytes.length,
    headerOffset,
    pdfVersion: readVersion(bytes),
    saveCount: revisions.length,
    eofMarkerCount: countEofMarkers(bytes),
    linearized,
    encrypted: doc.isEncrypted,
    revisions: views,
    signatures,
    attachments,
    xmp,
    current,
    objectCount: doc.objectCount,
    unreadableObjectCount: doc.unreadable.size,
    warnings,
    findings: buildFindings(bytes, doc, scan, xmp, attachments, signatures, views),
  };
}

function buildFindings(
  bytes: Uint8Array,
  doc: PdfDocument,
  scan: ReturnType<typeof scanRevisions>,
  xmp: ReturnType<typeof parseXmp>,
  attachments: string[],
  signatures: ReturnType<typeof readSignatures>,
  views: RevisionView[],
): Finding[] {
  const out: Finding[] = [];
  const eofCount = countEofMarkers(bytes);
  const saves = views.length;

  /* The headline, stated structurally. */
  if (saves === 1) {
    out.push({
      level: 'info',
      title: 'This file was saved once',
      detail:
        'There is one cross-reference section, so there is no earlier version of the document inside these bytes. ' +
        'That does not mean the document was never changed: saving a PDF with “Save As”, printing it, ' +
        'flattening it or passing it through almost any online tool rewrites the whole file and leaves no earlier version behind.',
    });
  } else if (saves > 1) {
    out.push({
      level: 'info',
      title: `This file was saved ${saves} times`,
      detail:
        'Saving a PDF again appends to it rather than rewriting it, so each earlier version is still present in the bytes. ' +
        'Signing a document, filling in a form, adding a comment and annotating a page each add one save. ' +
        'Of six PDFs published by the IRS, HUD and the US Government Publishing Office that were measured while this tool was built, ' +
        'five carry more than one end-of-file marker, and in each of those five at least one marker is not an earlier version at all. ' +
        'Where a real earlier version was there, it was a digital signature that had put it there.',
    });
  }

  /* The contrast between the honest count and the naive one. This is the
     single most useful thing the tool can show a reader who has read an
     article telling them to count %%EOF markers in a text editor. */
  if (eofCount > saves) {
    out.push({
      level: 'good',
      title: `Counting end-of-file markers would have said ${eofCount}`,
      detail:
        `There are ${eofCount} “%%EOF” markers in these bytes but ${saves} save${saves === 1 ? '' : 's'}. ` +
        'The extra ones belong to web-optimisation, to an attached file, or to text printed on a page. ' +
        'peelback follows the cross-reference chain instead, so it cannot report a version that never existed.',
    });
  }

  if (scan.linearized) {
    out.push({
      level: 'info',
      title: 'This file is web-optimised',
      detail:
        'It is arranged so a reader can display page one before the rest has downloaded, which puts a second cross-reference table near the start. ' +
        'Banks and payroll portals switch this on as a matter of course. It says nothing about the document’s history and it is not counted as a save.',
    });
  }

  if (attachments.length > 0) {
    out.push({
      level: 'info',
      title: `This file carries ${attachments.length} attachment${attachments.length === 1 ? '' : 's'}`,
      detail:
        `${attachments.slice(0, 6).join(', ')}${attachments.length > 6 ? ', and others' : ''}. ` +
        'Anything inside an attachment — its own saves, its own signature, its own metadata — belongs to that file and not to this one, ' +
        'and peelback does not read it as this document’s history.',
    });
  }

  if (doc.isEncrypted) {
    out.push({
      level: 'warn',
      title: 'This file is encrypted, so the labels below cannot be read',
      detail:
        'The specification exempts cross-reference streams from encryption, which is why the saves above could still be counted — ' +
        'that part of the reading is unaffected. Everything else is not: the producer, the creator, the dates and any XMP are ' +
        'stored as ciphertext, and peelback does not hold the key. They are shown as unreadable rather than as nonsense. ' +
        'Note that a PDF can be encrypted with an owner password and an empty user password, in which case it opens in every ' +
        'reader without prompting — so a document being encrypted is not something you would have noticed.',
    });
  }

  /* Signatures. */
  for (const sig of signatures) {
    out.push({
      level: 'info',
      title:
        sig.total > 1
          ? `Signature ${sig.order} of ${sig.total}${sig.signerName ? `: ${sig.signerName}` : ''}`
          : `This document is signed${sig.signerName ? ` by ${sig.signerName}` : ''}`,
      detail: sig.afterDescription,
    });
    if (sig.byteRange && !sig.startsAtZero) {
      out.push({
        level: 'warn',
        title: 'A signature does not cover the start of the file',
        detail:
          `Its covered range begins at byte ${sig.byteRange[0]} rather than byte 0. A signature is normally written to cover ` +
          'everything except its own value, so this is unusual enough to be worth asking the issuer about.',
      });
    }
  }

  /* The production chain. Reported as what wrote the file, never as who. */
  const chain = views
    .map((v) => v.info.producer)
    .filter((p, i, arr): p is string => Boolean(p) && arr.indexOf(p) === i);
  if (chain.length > 1) {
    out.push({
      level: 'info',
      title: 'The saves were made by different software',
      detail:
        `${chain.map((c) => identifyProducer(c)?.label ?? c).join(' → ')}. ` +
        'This is ordinary in a document that has been through more than one pair of hands — an employer’s system, then a reader, then a scanner. ' +
        'Each application stamps its own name in when it saves.',
    });
  }

  if (xmp.history.length > 0) {
    out.push({
      level: 'info',
      title: `The file keeps its own record of ${xmp.history.length} edit${xmp.history.length === 1 ? '' : 's'}`,
      detail:
        'Some applications write an XMP history listing what saved the file and when. It is below, in full. ' +
        'It is written by the application and can be incomplete or absent — most files have none at all.',
    });
  }

  if (doc.unreadable.size > 0) {
    out.push({
      level: 'warn',
      title: `${doc.unreadable.size} object${doc.unreadable.size === 1 ? '' : 's'} could not be read`,
      detail:
        'Parts of this file did not parse. That is common in files written by unusual software or repaired by a viewer, ' +
        'and it means anything below may be incomplete.',
    });
  }

  for (const warning of scan.warnings) {
    if (warning.includes('web-optimised')) continue; // already said above
    out.push({ level: 'warn', title: 'While reading this file', detail: warning });
  }

  return out;
}
