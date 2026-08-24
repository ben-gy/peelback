// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Ben Richardson <hi@ben.gy>
// Additional terms apply under AGPL-3.0 section 7(b) — see ADDITIONAL-TERMS.md

/*
 * The XMP packet — and specifically xmpMM:History, the list some applications
 * keep of every time the file was saved and what saved it.
 *
 * This is hand-rolled rather than done with DOMParser for two reasons. The
 * first is mechanical: `DOMParser` is [Exposed=Window] and simply does not
 * exist in a Web Worker, which is where this runs. The second is that XMP
 * gives every property two equally legal spellings — as an XML attribute and
 * as a child element — and readers that handle only one silently return
 * nothing on half the files in the world. Both are handled below.
 *
 * Namespace prefixes are matched on the local name only. A file is free to
 * bind the xmpMM namespace to any prefix it likes, and some do.
 *
 * Adobe XMP Specification Part 1 (data model) and Part 2 (xmpMM).
 */

export interface XmpEvent {
  action: string | null;
  softwareAgent: string | null;
  when: string | null;
  instanceId: string | null;
  changed: string | null;
  parameters: string | null;
}

export interface XmpSummary {
  present: boolean;
  creatorTool: string | null;
  producer: string | null;
  createDate: string | null;
  modifyDate: string | null;
  metadataDate: string | null;
  documentId: string | null;
  instanceId: string | null;
  originalDocumentId: string | null;
  history: XmpEvent[];
  /** Every distinct piece of software named anywhere in the packet. */
  softwareNamed: string[];
}

export const EMPTY_XMP: XmpSummary = {
  present: false,
  creatorTool: null,
  producer: null,
  createDate: null,
  modifyDate: null,
  metadataDate: null,
  documentId: null,
  instanceId: null,
  originalDocumentId: null,
  history: [],
  softwareNamed: [],
};

type Token =
  | { kind: 'open'; name: string; attrs: Map<string, string>; selfClosing: boolean }
  | { kind: 'close'; name: string }
  | { kind: 'text'; text: string };

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
};

function unescapeXml(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body] ?? whole;
  });
}

/** The part of `prefix:local` after the colon. */
function localName(name: string): string {
  const at = name.indexOf(':');
  return at === -1 ? name : name.slice(at + 1);
}

/**
 * A deliberately small, deliberately tolerant XML scanner. It does not
 * validate, it does not resolve namespaces and it does not build a tree — it
 * yields tags in document order, which is all the walker below needs.
 */
function* tokenize(xml: string): Generator<Token> {
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) {
      const tail = xml.slice(i).trim();
      if (tail) yield { kind: 'text', text: unescapeXml(tail) };
      return;
    }
    if (lt > i) {
      const text = xml.slice(i, lt);
      if (text.trim()) yield { kind: 'text', text: unescapeXml(text) };
    }

    // Comments, CDATA, processing instructions and doctypes are skipped whole.
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      i = end === -1 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      const body = xml.slice(lt + 9, end === -1 ? xml.length : end);
      if (body.trim()) yield { kind: 'text', text: body };
      i = end === -1 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt) || xml.startsWith('<!', lt)) {
      const end = xml.indexOf('>', lt);
      i = end === -1 ? xml.length : end + 1;
      continue;
    }

    const gt = findTagEnd(xml, lt);
    if (gt === -1) return;
    const inner = xml.slice(lt + 1, gt);
    i = gt + 1;

    if (inner.startsWith('/')) {
      yield { kind: 'close', name: inner.slice(1).trim() };
      continue;
    }

    const selfClosing = inner.endsWith('/');
    const body = selfClosing ? inner.slice(0, -1) : inner;
    const nameMatch = body.match(/^\s*([^\s/>]+)/);
    if (!nameMatch) continue;
    const name = nameMatch[1];

    const attrs = new Map<string, string>();
    const attrRe = /([^\s=/]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
    let m: RegExpExecArray | null;
    while ((m = attrRe.exec(body.slice(nameMatch[0].length))) !== null) {
      attrs.set(m[1], unescapeXml(m[3] ?? m[4] ?? ''));
    }
    yield { kind: 'open', name, attrs, selfClosing };
  }
}

/** `>` that closes a tag, skipping any inside a quoted attribute value. */
function findTagEnd(xml: string, from: number): number {
  let quote: string | null = null;
  for (let i = from + 1; i < xml.length; i += 1) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '>') return i;
  }
  return -1;
}

const SIMPLE_KEYS: Record<string, keyof XmpSummary> = {
  CreatorTool: 'creatorTool',
  Producer: 'producer',
  CreateDate: 'createDate',
  ModifyDate: 'modifyDate',
  MetadataDate: 'metadataDate',
  DocumentID: 'documentId',
  InstanceID: 'instanceId',
  OriginalDocumentID: 'originalDocumentId',
  DerivedFrom: 'originalDocumentId',
};

const EVENT_KEYS: Record<string, keyof XmpEvent> = {
  action: 'action',
  softwareAgent: 'softwareAgent',
  when: 'when',
  instanceID: 'instanceId',
  changed: 'changed',
  parameters: 'parameters',
};

export function parseXmp(bytes: Uint8Array | null): XmpSummary {
  if (!bytes || bytes.length === 0) return EMPTY_XMP;

  let xml: string;
  try {
    // XMP is required to be UTF-8 when embedded in a PDF, and `fatal` is off
    // so a stray byte cannot lose the whole packet.
    xml = new TextDecoder('utf-8').decode(bytes);
  } catch {
    return EMPTY_XMP;
  }
  if (!xml.includes('<')) return EMPTY_XMP;

  const out: XmpSummary = { ...EMPTY_XMP, present: true, history: [], softwareNamed: [] };
  const software = new Set<string>();

  let inHistory = 0;
  let currentEvent: XmpEvent | null = null;
  /** Local name of the element whose text we are collecting, if any. */
  let pendingSimple: string | null = null;
  let pendingEventKey: keyof XmpEvent | null = null;
  let buffer = '';

  const setSimple = (local: string, value: string) => {
    const key = SIMPLE_KEYS[local];
    const text = value.trim();
    if (!key || !text) return;
    // First writer wins: the outermost rdf:Description is the document's own.
    if (out[key] === null) (out as unknown as Record<string, unknown>)[key] = text;
  };

  const flushEvent = () => {
    if (!currentEvent) return;
    const e = currentEvent;
    currentEvent = null;
    if (e.action || e.softwareAgent || e.when) {
      if (e.softwareAgent) software.add(e.softwareAgent);
      if (out.history.length < 500) out.history.push(e);
    }
  };

  for (const token of tokenize(xml)) {
    if (token.kind === 'text') {
      if (pendingSimple || pendingEventKey) buffer += token.text;
      continue;
    }

    if (token.kind === 'open') {
      const local = localName(token.name);

      // Attribute form: every XMP property may be written as an attribute on
      // an rdf:Description or an rdf:li.
      for (const [rawKey, value] of token.attrs) {
        const attrLocal = localName(rawKey);
        if (rawKey === attrLocal) continue; // unprefixed: rdf:about, xmlns, etc.
        if (inHistory > 0 && currentEvent && EVENT_KEYS[attrLocal]) {
          if (currentEvent[EVENT_KEYS[attrLocal]] === null) {
            currentEvent[EVENT_KEYS[attrLocal]] = value;
          }
          continue;
        }
        if (inHistory === 0) setSimple(attrLocal, value);
      }

      if (local === 'History') {
        inHistory += 1;
        if (token.selfClosing) inHistory -= 1;
        continue;
      }

      if (inHistory > 0 && local === 'li') {
        flushEvent();
        currentEvent = {
          action: null, softwareAgent: null, when: null,
          instanceId: null, changed: null, parameters: null,
        };
        // Re-read this element's own attributes now that the event exists.
        for (const [rawKey, value] of token.attrs) {
          const attrLocal = localName(rawKey);
          if (rawKey === attrLocal) continue;
          const key = EVENT_KEYS[attrLocal];
          if (key && currentEvent[key] === null) currentEvent[key] = value;
        }
        if (token.selfClosing) flushEvent();
        continue;
      }

      if (token.selfClosing) continue;

      if (inHistory > 0 && currentEvent && EVENT_KEYS[local]) {
        pendingEventKey = EVENT_KEYS[local];
        buffer = '';
      } else if (inHistory === 0 && SIMPLE_KEYS[local]) {
        pendingSimple = local;
        buffer = '';
      }
      continue;
    }

    // close
    const local = localName(token.name);
    if (pendingEventKey && EVENT_KEYS[local] === pendingEventKey) {
      if (currentEvent && currentEvent[pendingEventKey] === null) {
        const text = buffer.trim();
        if (text) currentEvent[pendingEventKey] = text;
      }
      pendingEventKey = null;
      buffer = '';
      continue;
    }
    if (pendingSimple && local === pendingSimple) {
      setSimple(pendingSimple, buffer);
      pendingSimple = null;
      buffer = '';
      continue;
    }
    if (inHistory > 0 && local === 'li') {
      flushEvent();
      continue;
    }
    if (local === 'History') {
      flushEvent();
      inHistory = Math.max(0, inHistory - 1);
    }
  }
  flushEvent();

  if (out.creatorTool) software.add(out.creatorTool);
  if (out.producer) software.add(out.producer);
  out.softwareNamed = [...software];
  return out;
}
