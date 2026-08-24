// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Ben Richardson <hi@ben.gy>
// Additional terms apply under AGPL-3.0 section 7(b) — see ADDITIONAL-TERMS.md

/*
 * A read-only view of a PDF's object graph, reached only through the
 * cross-reference chain.
 *
 * That restriction is the point. Everything this class can see is an object
 * the document's own cross-reference table points at. An attachment's
 * internals, a stale object left behind by an earlier save, or bytes that
 * merely look like a signature dictionary are all unreachable — so they can
 * never be reported as this document's.
 *
 * Object streams (§7.5.7) are supported because without them a modern file's
 * catalogue, page tree and metadata are all invisible: PDF 1.5+ writers pack
 * every non-stream object into one compressed blob by default.
 */

import { decodeStream, mergeEntries, type XrefEntry, type XrefSection } from './xref.ts';
import {
  isDict,
  isStream,
  parseIndirectObjectAt,
  parseObject,
  PdfName,
  PdfRef,
  PdfString,
  readToken,
  type PdfDict,
  type PdfStream,
  type PdfValue,
} from './lexer.ts';

const MAX_DEPTH = 64;

export class PdfDocument {
  private readonly entries: Map<number, XrefEntry>;
  private readonly cache = new Map<number, PdfValue | undefined>();
  private readonly objStmCache = new Map<number, Map<number, PdfValue>>();
  /** Objects whose parse failed, with the reason. Surfaced, never swallowed. */
  readonly unreadable = new Map<number, string>();

  constructor(readonly buf: Uint8Array, readonly sections: XrefSection[]) {
    this.entries = mergeEntries(sections);
  }

  get objectCount(): number {
    return this.entries.size;
  }

  /** True when the trailer names /Encrypt: strings and streams are ciphertext. */
  get isEncrypted(): boolean {
    return this.sections.some((s) => s.trailer.has('Encrypt'));
  }

  getObject(numRef: number): PdfValue | undefined {
    if (this.cache.has(numRef)) return this.cache.get(numRef);
    this.cache.set(numRef, undefined); // breaks reference cycles

    const entry = this.entries.get(numRef);
    if (!entry || entry.type === 0) return undefined;

    try {
      let value: PdfValue | undefined;
      if (entry.type === 1) {
        value = parseIndirectObjectAt(this.buf, entry.offset, numRef, (ref) => {
          const len = this.resolve(ref);
          return typeof len === 'number' ? len : null;
        });
      } else {
        value = this.fromObjectStream(entry.offset, entry.gen, numRef);
      }
      this.cache.set(numRef, value);
      return value;
    } catch (err) {
      this.unreadable.set(numRef, (err as Error).message);
      return undefined;
    }
  }

  private fromObjectStream(stmNum: number, index: number, wantNum: number): PdfValue | undefined {
    let table = this.objStmCache.get(stmNum);
    if (!table) {
      table = new Map<number, PdfValue>();
      this.objStmCache.set(stmNum, table);

      const stm = this.getObject(stmNum);
      if (!isStream(stm)) throw new Error(`object stream ${stmNum} is missing or is not a stream`);
      const type = stm.dict.get('Type');
      if (!(type instanceof PdfName) || type.name !== 'ObjStm') {
        throw new Error(`object ${stmNum} is not a /Type /ObjStm`);
      }
      const n = this.resolve(stm.dict.get('N'));
      const first = this.resolve(stm.dict.get('First'));
      if (typeof n !== 'number' || typeof first !== 'number') {
        throw new Error(`object stream ${stmNum} has no usable /N and /First`);
      }
      const data = decodeStream(stm);

      // The header is N pairs of "object-number byte-offset", the offsets
      // being relative to /First.
      let pos = 0;
      const pairs: Array<[number, number]> = [];
      for (let k = 0; k < n; k += 1) {
        const a = readToken(data, pos);
        const b = readToken(data, a.end);
        if (!/^\d+$/.test(a.token) || !/^\d+$/.test(b.token)) {
          throw new Error(`object stream ${stmNum} has a malformed header at pair ${k}`);
        }
        pairs.push([Number.parseInt(a.token, 10), Number.parseInt(b.token, 10)]);
        pos = b.end;
      }
      for (const [objNum, rel] of pairs) {
        const at = first + rel;
        if (at < 0 || at >= data.length) continue;
        try {
          table.set(objNum, parseObject(data, at).value);
        } catch {
          /* one unreadable member must not lose the rest of the stream */
        }
      }
    }

    const direct = table.get(wantNum);
    if (direct !== undefined) return direct;
    // /Index in the cross-reference stream is authoritative for the object
    // number; the position is only a hint, so a mismatch is not fatal.
    const byIndex = [...table.values()][index];
    return byIndex;
  }

  /** Follows indirect references until a direct value is reached. */
  resolve(value: PdfValue | undefined, depth = 0): PdfValue | undefined {
    if (depth > MAX_DEPTH) return undefined;
    if (value instanceof PdfRef) return this.resolve(this.getObject(value.num), depth + 1);
    return value;
  }

  dict(value: PdfValue | undefined): PdfDict | null {
    const v = this.resolve(value);
    if (isDict(v)) return v;
    if (isStream(v)) return v.dict;
    return null;
  }

  get(dict: PdfDict | null, key: string): PdfValue | undefined {
    if (!dict) return undefined;
    return this.resolve(dict.get(key));
  }

  number(dict: PdfDict | null, key: string): number | null {
    const v = this.get(dict, key);
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  }

  name(dict: PdfDict | null, key: string): string | null {
    const v = this.get(dict, key);
    return v instanceof PdfName ? v.name : null;
  }

  string(dict: PdfDict | null, key: string): PdfString | null {
    const v = this.get(dict, key);
    return v instanceof PdfString ? v : null;
  }

  array(dict: PdfDict | null, key: string): PdfValue[] | null {
    const v = this.get(dict, key);
    return Array.isArray(v) ? v : null;
  }

  stream(value: PdfValue | undefined): PdfStream | null {
    const v = this.resolve(value);
    return isStream(v) ? v : null;
  }

  get catalog(): PdfDict | null {
    for (const section of this.sections) {
      const root = section.trailer.get('Root');
      const d = this.dict(root);
      if (d) return d;
    }
    return null;
  }

  get info(): PdfDict | null {
    for (const section of this.sections) {
      const infoRef = section.trailer.get('Info');
      if (infoRef === undefined) continue;
      const d = this.dict(infoRef);
      if (d) return d;
    }
    return null;
  }

  /**
   * Counts pages by walking the page tree, which is the only count that means
   * anything: /Count on the root node is routinely stale in a file that has
   * been incrementally updated, and it is also the number a phantom revision
   * inherits from the object it accidentally shares.
   */
  countPages(): number {
    const catalog = this.catalog;
    if (!catalog) return 0;
    const pagesDict = this.dict(catalog.get('Pages'));
    if (!pagesDict) return 0;

    let count = 0;
    const seen = new Set<number>();
    const walk = (node: PdfDict | null, depth: number) => {
      if (!node || depth > MAX_DEPTH || count > 100_000) return;
      const type = this.name(node, 'Type');
      if (type === 'Page') {
        count += 1;
        return;
      }
      const kids = this.array(node, 'Kids');
      if (!kids) {
        // A node with neither /Type /Page nor /Kids but with page furniture is
        // a page whose /Type the writer omitted, which is legal.
        if (node.has('Contents') || node.has('MediaBox')) count += 1;
        return;
      }
      for (const kid of kids) {
        if (kid instanceof PdfRef) {
          if (seen.has(kid.num)) continue;
          seen.add(kid.num);
        }
        walk(this.dict(kid), depth + 1);
      }
    };
    walk(pagesDict, 0);
    return count;
  }

  /** The XMP packet on the catalogue, still as bytes. */
  metadataBytes(): Uint8Array | null {
    const catalog = this.catalog;
    if (!catalog) return null;
    const stm = this.stream(catalog.get('Metadata'));
    if (!stm) return null;
    try {
      return decodeStream(stm);
    } catch {
      return null;
    }
  }

  /** /Root /Names /EmbeddedFiles — attachments carried inside this document. */
  embeddedFileNames(): string[] {
    const catalog = this.catalog;
    if (!catalog) return [];
    const names = this.dict(catalog.get('Names'));
    const tree = this.dict(this.get(names, 'EmbeddedFiles'));
    if (!tree) return [];

    const out: string[] = [];
    const walk = (node: PdfDict | null, depth: number) => {
      if (!node || depth > MAX_DEPTH || out.length > 500) return;
      const pairs = this.array(node, 'Names');
      if (pairs) {
        for (let i = 0; i + 1 < pairs.length; i += 2) {
          const key = this.resolve(pairs[i]);
          if (key instanceof PdfString) out.push(decodeTextString(key));
        }
      }
      const kids = this.array(node, 'Kids');
      if (kids) for (const kid of kids) walk(this.dict(kid), depth + 1);
    };
    walk(tree, 0);
    return out;
  }

  /** Every /FT /Sig field reachable from the AcroForm, in document order. */
  signatureFields(): Array<{ fieldName: string; sig: PdfDict }> {
    const catalog = this.catalog;
    if (!catalog) return [];
    const acro = this.dict(catalog.get('AcroForm'));
    const fields = this.array(acro, 'Fields');
    if (!fields) return [];

    const out: Array<{ fieldName: string; sig: PdfDict }> = [];
    const seen = new Set<number>();

    const walk = (value: PdfValue | undefined, inheritedName: string, depth: number) => {
      if (depth > MAX_DEPTH || out.length > 200) return;
      if (value instanceof PdfRef) {
        if (seen.has(value.num)) return;
        seen.add(value.num);
      }
      const field = this.dict(value);
      if (!field) return;

      const partial = this.string(field, 'T');
      const name = partial
        ? inheritedName
          ? `${inheritedName}.${decodeTextString(partial)}`
          : decodeTextString(partial)
        : inheritedName;

      const ft = this.name(field, 'FT');
      if (ft === 'Sig') {
        const sig = this.dict(field.get('V'));
        if (sig) out.push({ fieldName: name || '(unnamed)', sig });
      }

      const kids = this.array(field, 'Kids');
      if (kids) for (const kid of kids) walk(kid, name, depth + 1);
    };

    for (const field of fields) walk(field, '', 0);
    return out;
  }
}

/**
 * Decodes a PDF text string (§7.9.2.2): UTF-16BE when it opens with a byte
 * order mark, UTF-8 when it opens with the (PDF 2.0) UTF-8 marker, and
 * PDFDocEncoding otherwise.
 */
export function decodeTextString(s: PdfString): string {
  const b = s.bytes;
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < b.length; i += 2) out += String.fromCharCode((b[i] << 8) | b[i + 1]);
    return out;
  }
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(b.subarray(3));
  }
  // PDFDocEncoding agrees with Latin-1 everywhere that matters for the fields
  // this tool reads, apart from a handful of typographic characters in
  // 0x18–0x1F which are mapped below.
  const SPECIAL: Record<number, string> = {
    0x18: '˘', 0x19: 'ˇ', 0x1a: 'ˆ', 0x1b: '˙',
    0x1c: '˝', 0x1d: '˛', 0x1e: '˚', 0x1f: '˜',
  };
  let out = '';
  for (const byte of b) out += SPECIAL[byte] ?? String.fromCharCode(byte);
  return out;
}
