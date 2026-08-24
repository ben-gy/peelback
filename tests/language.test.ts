// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Ben Richardson <hi@ben.gy>
// Additional terms apply under AGPL-3.0 section 7(b) — see ADDITIONAL-TERMS.md

/*
 * The verdict-vocabulary ban, enforced.
 *
 * peelback is used by one person to look at a document another person gave
 * them, usually in a housing or employment decision. Every finding it can
 * produce has ordinary explanations, and the findings fire HARDEST on the
 * documents most likely to be real — the signed, official ones. So the tool
 * describes and never concludes.
 *
 * That rule is a sentence in a design note until something checks it. This is
 * the something. It reads the actual shipped strings — the interface copy, the
 * findings the engine generates from real files, and the exported report — and
 * fails the build if a word of judgement has crept in.
 *
 * Wording drifts. Somebody adds "suspicious" to a tooltip in six months
 * because it reads better, and the whole product quietly becomes the thing it
 * was built not to be. This test is what stops that.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { analyse } from '../src/analyse.ts';
import { buildApplicantHtml, buildCsv, buildReportHtml } from '../src/report.ts';
import * as copy from '../src/copy.ts';
import { GLOSSARY } from '../src/glossary.ts';
import { PRODUCERS } from '../src/pdf/producers.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SAMPLES = join(ROOT, 'public', 'samples');

/*
 * Words that assert a conclusion about the document or the person who sent it.
 *
 * Each is matched as a whole word, case-insensitively. A few need an exception
 * because the tool has to be able to SAY what it does not do — "this is not an
 * assessment of whether a document is genuine" contains "genuine" and is the
 * single most important sentence on the page. Those are handled by requiring
 * the banned word to appear WITHOUT a negation nearby.
 */
const BANNED = [
  'suspicious', 'tampered', 'tampering', 'forged', 'forgery', 'fraudulent',
  'doctored', 'falsified', 'counterfeit', 'illegitimate', 'trustworthy',
  'red flag', 'red flags', 'risk score', 'trust score', 'authenticity score',
];

/** Words that are fine in a negation and never on their own as a claim. */
const NEGATION_ONLY = ['genuine', 'authentic', 'verified', 'valid'];

const NEGATORS = /\b(not|never|cannot|can’t|can't|no|nothing|without|neither|nor|whether|refuses?|does not)\b/i;

function findBanned(text: string): string[] {
  const hits: string[] = [];
  const lower = text.toLowerCase();

  for (const word of BANNED) {
    const re = new RegExp(`\\b${word.replace(/ /g, '\\s+')}\\b`, 'i');
    if (re.test(lower)) hits.push(word);
  }

  for (const word of NEGATION_ONLY) {
    const re = new RegExp(`([^.!?]*\\b${word}\\b[^.!?]*)`, 'gi');
    for (const match of text.matchAll(re)) {
      // The word is permitted only inside a sentence that denies it.
      if (!NEGATORS.test(match[1])) hits.push(`${word} — in "${match[1].trim().slice(0, 90)}"`);
    }
  }

  return hits;
}

function load(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(SAMPLES, name)));
}

const ALL_SAMPLES = [
  'statement-edited.pdf',
  'signed-then-appended.pdf',
  'modern-payslip.pdf',
  'linearized-trap.pdf',
  'attachment-trap.pdf',
  'eof-in-stream.pdf',
];

describe('the tool describes and never concludes', () => {
  it('the interface copy carries no verdict vocabulary', () => {
    for (const [name, text] of Object.entries(copy)) {
      if (typeof text !== 'string') continue;
      expect(findBanned(text), `${name} in src/copy.ts`).toEqual([]);
    }
  });

  it('the glossary carries no verdict vocabulary', () => {
    for (const [key, [title, body]] of Object.entries(GLOSSARY)) {
      expect(findBanned(`${title} ${body}`), `glossary entry "${key}"`).toEqual([]);
    }
  });

  it('the producer table carries no verdict vocabulary', () => {
    for (const fact of PRODUCERS) {
      expect(findBanned(`${fact.label} ${fact.what} ${fact.benign}`), `producer "${fact.match}"`).toEqual([]);
    }
  });

  it('every finding generated from every sample carries no verdict vocabulary', () => {
    for (const name of ALL_SAMPLES) {
      const analysis = analyse(name, load(name));
      for (const finding of analysis.findings) {
        expect(findBanned(`${finding.title}. ${finding.detail}`), `${name}: "${finding.title}"`).toEqual([]);
      }
      for (const warning of analysis.warnings) {
        expect(findBanned(warning), `${name} warning`).toEqual([]);
      }
      for (const sig of analysis.signatures) {
        expect(findBanned(sig.afterDescription), `${name} signature description`).toEqual([]);
      }
    }
  });

  it('the exported report carries no verdict vocabulary', () => {
    for (const name of ALL_SAMPLES) {
      const analysis = analyse(name, load(name));
      const html = buildReportHtml(analysis, '1 January 2026, 00:00');
      expect(findBanned(stripTags(html)), `${name} report.html`).toEqual([]);
      const applicant = buildApplicantHtml(analysis, '1 January 2026, 00:00');
      expect(findBanned(stripTags(applicant)), `${name} applicant copy`).toEqual([]);
      expect(findBanned(buildCsv(analysis)), `${name} changes.csv`).toEqual([]);
    }
  });

  it('never describes the space inside a ByteRange as a gap or a hidden region', () => {
    // It is the signature's own value — a signature cannot cover itself. To a
    // lay reader "a gap in the signed range" means "something is hidden in
    // there", and that reading is always false.
    //
    // Checked per sentence, not per document, because the tool must be able to
    // SAY that the framing is wrong: "anything describing it as a gap is
    // misreading it" is correct copy and contains the word.
    const analysis = analyse('signed-then-appended.pdf', load('signed-then-appended.pdf'));
    const surfaces = [
      ...analysis.signatures.map((s) => s.afterDescription),
      ...analysis.findings.map((f) => `${f.title} ${f.detail}`),
      stripTags(buildReportHtml(analysis, 'x')),
      copy.PRIVACY,
      copy.HOW_IT_WORKS,
      GLOSSARY.bytrange.join(' '),
    ].join('\n');

    const offenders: string[] = [];
    for (const sentence of surfaces.split(/(?<=[.!?])\s+/)) {
      const asserts = /\bgap\b|unsigned region|hidden (content|data|region)/i.test(sentence);
      if (asserts && !NEGATORS.test(sentence)) offenders.push(sentence.trim().slice(0, 120));
    }
    expect(offenders).toEqual([]);
  });
});

describe('the report carries its own caveats, rather than inheriting them', () => {
  const analysis = analyse('statement-edited.pdf', load('statement-edited.pdf'));
  const html = buildReportHtml(analysis, '1 January 2026, 00:00');
  const text = stripTags(html);

  it('says plainly that it is not an assessment of whether a document is real', () => {
    expect(text).toMatch(/not.{0,40}assessment of whether a document is genuine/i);
    expect(text).toMatch(/not.{0,40}evidence that anybody did anything wrong/i);
  });

  it('states the base rate, with its source, above the findings', () => {
    const caveatEnd = text.indexOf('This file was saved');
    const caveat = text.slice(0, caveatEnd);
    expect(caveat).toMatch(/IRS/);
    // Stated as what was actually measured — the MARKER count — rather than as
    // a save count. Most of those extra markers are web optimisation, which is
    // not a save, and claiming otherwise would be the same overcount the tool
    // exists to correct.
    expect(caveat).toMatch(/five carry more than one end-of-file marker/i);
    expect(caveat).toMatch(/at least one marker is not an earlier version at all/i);
  });

  it('states the negative symmetrically — one save proves nothing either', () => {
    expect(text).toMatch(/One saved version proves nothing/i);
    expect(text).toMatch(/Save As/i);
  });

  it('routes the reader to the issuer rather than to a confrontation', () => {
    expect(text).toMatch(/ask the organisation that issued the document/i);
    expect(text).toMatch(/open banking/i);
  });

  it('the applicant copy is written to the person, not about them', () => {
    const applicant = stripTags(buildApplicantHtml(analysis, 'x'));
    expect(applicant).toMatch(/Why you have been given this/i);
    expect(applicant).toMatch(/None of this says you did anything wrong/i);
    expect(applicant).toMatch(/your file was not uploaded anywhere/i);
  });
});

function stripTags(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/\s+/g, ' ');
}
