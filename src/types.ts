// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Ben Richardson <hi@ben.gy>
// Additional terms apply under AGPL-3.0 section 7(b) — see ADDITIONAL-TERMS.md

import type { RevisionChange, RevisionInfo } from './pdf/revisions.ts';
import type { SignatureFinding } from './pdf/signatures.ts';
import type { XmpSummary } from './pdf/xmp.ts';

export type FindingLevel = 'good' | 'info' | 'warn' | 'bad';

export interface Finding {
  level: FindingLevel;
  title: string;
  detail: string;
}

export interface RevisionView {
  index: number;
  byteLength: number;
  endOffset: number;
  kind: 'table' | 'stream';
  changedObjectCount: number;
  changes: RevisionChange[];
  pageCount: number;
  structureOk: boolean;
  structureError: string | null;
  /** Set on the main thread once pdf.js has been asked to open the slice. */
  renderOk: boolean | null;
  renderError: string | null;
  renderPageCount: number | null;
  info: RevisionInfo;
  /** Bytes added by this save relative to the one before it. */
  addedBytes: number;
}

export interface Analysis {
  fileName: string;
  fileBytes: number;
  /**
   * Byte offset of `%PDF-` in the delivered file. Every revision offset is
   * relative to this, because that is how a PDF measures itself — a caller
   * slicing a revision out must start here, not at zero.
   */
  headerOffset: number;
  pdfVersion: string | null;
  /** How many times the file was saved, per the cross-reference chain. */
  saveCount: number;
  /** How many `%%EOF` markers the bytes contain — shown only as a contrast. */
  eofMarkerCount: number;
  linearized: boolean;
  encrypted: boolean;
  revisions: RevisionView[];
  signatures: SignatureFinding[];
  attachments: string[];
  xmp: XmpSummary;
  current: RevisionInfo;
  objectCount: number;
  unreadableObjectCount: number;
  warnings: string[];
  findings: Finding[];
}

export type WorkerRequest =
  | { kind: 'analyse'; fileName: string; buffer: ArrayBuffer }
  | { kind: 'extract'; endOffset: number };

export type WorkerResponse =
  | { kind: 'progress'; phase: string; done: number; total: number }
  | { kind: 'analysed'; analysis: Analysis; buffer: ArrayBuffer }
  | { kind: 'failed'; message: string };
