# Tool Plan: peelback

## Overview
- **Name:** peelback
- **Repo name:** peelback
- **Tagline:** See every version a PDF still contains.

## Problem It Solves

Someone hands you a payslip, a bank statement or an offer letter as a PDF and something about it does
not sit right. You search for how to check, and every article tells you the same thing: open it in a
text editor and count `%%EOF` markers, because each one is a saved version.

That advice is wrong on most real documents. Six PDFs published by the IRS, HUD and the US Government
Publishing Office were measured while this was designed: five carry more than one marker, and in each of
those five at least one marker is not an earlier version at all. Web optimisation puts one near the start
of every file a bank or payroll portal serves. An attached PDF brings its own along. A page that prints
the characters adds another.

But the underlying fact is real, and nothing in a browser exposes it: ISO 32000-1 §7.5.6 says an
incremental update appends the changes and leaves the original contents intact, so the document as it
stood at every previous save is still *physically inside* the file in your inbox. peelback follows the
cross-reference chain back through them and hands each one to you as a PDF you can open.

## Why This Must Be Client-Side

- **Sensitive-data handling.** These files are payslips, bank statements and tenancy applications. They
  carry salaries, addresses, account numbers and other people's names.
- **No-account friction.** The paid comparables are contact-sales enterprise platforms or $15–79/mo
  subscriptions aimed at lenders, not at a landlord with one applicant.
- **A legal boundary, not a preference.** An upload would mean a company holding a named person's
  un-redacted bank statement *plus* a record that a check was run on them — and furnishing that to third
  parties starts to engage the consumer-reporting definition at 15 U.S.C. §1681a(f), with its accuracy
  and disclosure duties. A page that parses bytes in the tab and transmits nothing furnishes nothing.

## Browser APIs / Libraries Used

| API / Library | What it does for us | Fallback if unsupported |
|---|---|---|
| Web Workers (module) | The whole cross-reference walk, off the main thread | None needed — hard requirement for large files |
| Transferable ArrayBuffer | The file exists once in the tab, not twice | Structured clone (a copy) |
| `fflate` `decompressSync` | FlateDecode for cross-reference and object streams | N/A — `DecompressionStream` **throws on trailing bytes** by spec, which PDF produces constantly |
| `pdfjs-dist` 6.2 | A second opinion, and the page images | Bounded at 15 s; a timeout is "not checked", never "rejected" |
| Canvas 2D + `toDataURL` | Side-by-side page renderings | The metadata reading is unaffected |
| Blob + `<a download>` | Recovered PDFs, CSV, report, applicant copy | N/A — hard requirement |
| Service Worker (workbox) | Installable, fully offline including samples | Degrades to online-only |

## Workflow (input → process → output)

1. Drop a PDF, tap to choose one, paste one, or click a sample.
2. A worker walks the chain from the last `startxref` back through `/Prev`, gating each boundary; the
   main thread then asks pdf.js for a second opinion and draws the pages.
3. You get: each earlier version as a downloadable PDF, two of them side by side with a text diff, the
   production chain for each save, any signature's covered range, `changes.csv`, a self-contained
   `report.html`, and an applicant-facing copy.

## Non-Goals

- No verdict, no score, no "authenticity" figure — ever. The tool describes and never concludes.
- No certificate validation. peelback reads the ranges a signature declares; it does not check trust.
- No embedded-image EXIF in v1 (9.4% of PDFs have any, and the maintained library is 130 KB).
- No pixel-level page diff in v1 — a side-by-side reader with a text diff instead.
- No upload, no hosted report links, no telemetry carrying document metadata. Ever.

## Target Audience

An individual landlord at a kitchen table at 10pm with a tenant's payslip open, worried about being
taken in and equally worried about being unfair — plus small-business accounts-payable staff, HR
verifying an offer letter, and anyone who accidentally flattened a document and wants the earlier draft
back. Not a security researcher.

## Style Direction

**Tone:** calm, plain, non-alarming. **Palette:** warm paper whites (`#faf9f7`) with a single deep ink
indigo accent (`#2d4f9e`); nothing red unless something genuinely failed. **Density:** spacious.
**Theme:** light — a dark terminal palette would make an ordinary reading of an ordinary payslip feel
like a forensic investigation, which is exactly the framing this tool spends its interface avoiding.
**Reference feel:** a well-set printed report rather than a scanner UI.

## Technical Architecture

- **Stack:** Vanilla TypeScript + Vite 6. No framework.
- **Key libraries:** `fflate`, `pdfjs-dist`.
- **Worker strategy:** one dedicated module worker for parsing; pdf.js on the main thread with its own
  worker, every call bounded at 15 s.
- **Storage:** none. Not even localStorage — the build gate fails if any appears.

**Why the PDF reader is first-party.** pdf.js silently re-indexes every object when a cross-reference
table does not parse, and there is no option to stop it — `stopAtErrors` is an evaluator flag, proven
inert on the xref path. Nor is rendering evidence: four structurally invalid prefixes loaded cleanly and
returned plausible text in testing, and Apple CoreGraphics thumbnailed the same bytes. A reader that
repairs the thing it is meant to be testing cannot test it.

## Privacy & Trust Model

**Protected**
- The PDF is read in the tab; never uploaded, and there is no server to upload it to.
- Recovered versions live in memory only and die with the tab.
- Nothing written to disk. No cookies, no storage of any kind.
- Fully offline after the first visit.

**Not protected**
- **Recovering an earlier version can undo a redaction** — a black rectangle drawn and saved *is* an
  incremental update, so the account number and third-party payees underneath come back with it. Gated
  by a one-time interstitial.
- Downloads are ordinary files with ordinary exposure.
- peelback cannot tell whether a document is genuine, and no reading of bytes can.

**Trust surface**
- The static bundle on GitHub Pages over TLS.
- The Cloudflare Web Analytics beacon — anonymous page views, no cookies, no fingerprinting; files never
  reach it.
- feedback.benrichardson.dev, only if you open the form and press Send.
- The build gate fails if the CSP grants a fourth origin.

## UX Required Surfaces

- Drop zone (drag, tap, paste) with six one-click samples, three of them labelled **Trap**
- Determinate progress, per phase
- Event log drawer with `×`, backdrop and Escape
- How it works / What it can't tell you / **Privacy** / About modals
- A permanent, non-dismissable base-rate panel above the findings
- A one-time interstitial before the first recovery
- Side-by-side page reader with a line-level text diff
- Exports: each revision, `changes.csv`, `report.html` (caveats inlined), an applicant-facing copy
- "Forget this file" — clears memory explicitly
- "Before you act on any of this" as the last thing on the page
- Keyboard: Escape closes overlays, Cmd/Ctrl+V pastes
- Sticky footer with benrichardson.dev + lab.benrichardson.dev
