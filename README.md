# peelback

**See every version a PDF still contains.**

Live: https://peelback.benrichardson.dev

---

## what it is

Saving a PDF again does not rewrite it. ISO 32000-1 §7.5.6 says the changes are appended to the end of
the file "leaving its original contents intact" — so the document as it stood at every previous save is
still physically present in the bytes you were sent. peelback follows the cross-reference chain back
through them, hands each earlier version to you as a complete PDF you can open, and reads the labels
each save left behind.

It exists because the advice people find when they search for this is wrong. Every article on spotting
an edited PDF tells you to open the file in a text editor and count `%%EOF` markers. Six PDFs published
by the IRS, HUD and the US Government Publishing Office were measured while this was designed: **five of
the six carry more than one marker, and in every one of those five at least one marker is not an earlier
version of the document.** Web optimisation puts a marker near the start of every file a bank or payroll
portal serves. An attached PDF brings its own markers, its own cross-reference tables and its own
signature along with it. And a page that prints the characters adds another. Where one of those files did
hold a real earlier version, it was a digital signature that had put it there — not an edit.

The audience is a landlord screening a tenant, someone in accounts payable, an HR co-ordinator
verifying an offer letter — people below the line where Inscribe, Ocrolus and Resistant AI sell. Which
is exactly why the tool describes and never concludes: everything it can find has ordinary
explanations, and the findings fire hardest on the documents most likely to be real. Signing a document
is a save. Filling in a form field is a save. A reader adding validation data to a signature, by itself,
when the file is opened, is a save. There is a unit test over the shipped strings that fails the build
if a word of judgement gets into the interface or the exported report.

## how it works

```
                    ┌─ never scans for %%EOF ─┐
  file bytes ──► last startxref ──► xref section ──► /Prev ──► … ──► original save
                        │                │
                        │                ├─ classic `xref` table (§7.5.4)
                        │                └─ /Type /XRef stream (§7.5.8)
                        │                     └─ Flate + PNG predictor un-filtering (§7.4.4.4)
                        │                          └─ /ObjStm reader (§7.5.7)
                        │
                        └─ a section whose /Prev points FORWARD is a linearised
                           file's first-page table (Annex F) — one save, not two

  each boundary ──► bytes [0, %%EOF] ──► GATE 1: reachable on the chain
                                    ──► GATE 2: re-parses from scratch, strict,
                                                with a catalogue and ≥1 page
                                    ──► GATE 3: pdf.js opens it
                                    ──► a downloadable PDF + a rendered page
```

**Why the parser is written from scratch.** pdf.js is excellent and is used here — but it cannot be the
thing that decides whether a revision is real, because its entire design goal is to make a damaged file
open anyway. When a cross-reference table does not parse it silently re-indexes every object and carries
on. There is no option to turn that off: `stopAtErrors` sounds like one and is not — it is placed only
inside the content-stream evaluator's options, and an A/B test on a deliberately broken prefix returns
byte-identical results either way. `XRef.readXRef()` also swallows per-section failures and only throws
if it got no trailer at all.

Nor is "it renders" evidence. Sweeping 79 truncation points of a two-revision file through pdf.js, four
structurally invalid prefixes — cut in the *middle* of a cross-reference table — loaded cleanly and
returned plausible text. Apple's CoreGraphics produced a thumbnail for the same bytes. A second renderer
cannot rescue the gate; only a strict parse can. So pdf.js is asked a different question, and it can add
a caveat to a revision but never promote one.

**Why side-by-side reading is the product.** A metadata finding is an inference the reader has to trust.
Two renderings of page two with a different number on each is something they can see. Everything else
here is supporting evidence for that one moment.

## browser APIs used

- **Web Workers (module)** — the whole cross-reference walk, so a 200 MB file with a hundred saves never
  freezes the tab. The file's bytes are *transferred* rather than copied, and transferred back with the
  result, so a large PDF exists once in the tab and never twice.
- **Transferable ArrayBuffer** — the above. Note `getDocument({data})` transfers `data.buffer` to pdf.js's
  own worker, so every slice handed to it is a `.slice()` copy; a view would detach the original and
  silently zero every other revision.
- **Canvas 2D + `toDataURL`** — the page images. Data URLs rather than object URLs, because an object URL
  that is never revoked leaks the contents of somebody's bank statement for as long as the tab is open.
- **`File.arrayBuffer()`, drag-and-drop, clipboard paste** — three ways in.
- **Blob + `<a download>`** — every artefact.
- **Service Worker (vite-plugin-pwa / workbox)** — installable, and fully offline after the first visit,
  samples included.

## the reader, module by module

| Module | What it does |
|---|---|
| `src/pdf/lexer.ts` | Strict PDF object reader over bytes — dictionaries, arrays, names, numbers, literal and hex strings, references, streams. Throws rather than guessing. Handles the escaped and balanced parentheses that truncate a naive regex (ReportLab really writes `\(open source\)`). |
| `src/pdf/xref.ts` | The chain. Classic `xref` tables, `/Type /XRef` streams, `/XRefStm` hybrids, `/Prev` walking with a visited-set, and the forward-`/Prev` test that identifies a linearised file's first-page table. |
| `src/pdf/predictor.ts` | PNG predictor un-filtering. Without it, every modern file's cross-reference stream decompresses to noise and every revision is invisible. |
| `src/pdf/doc.ts` | The object graph, reachable *only* through the chain — which is what makes an attachment's internals unreadable as this document's. Object streams, page-tree walking, text-string decoding. |
| `src/pdf/revisions.ts` | Boundaries, the three gates, and what each save changed. |
| `src/pdf/signatures.ts` | `/ByteRange` arithmetic, with pdf.js's own five-condition sanity gate, DocMDP levels, and wording that never calls the signature value a gap. |
| `src/pdf/xmp.ts` | A hand-rolled XMP scanner. `DOMParser` is `[Exposed=Window]` and does not exist in a worker; XMP also gives every property two legal spellings, as an attribute and as an element, and readers that handle one silently return nothing on half the files in the world. |
| `src/pdf/producers.ts` | What wrote the file, and — the half that is usually missing — where that string ordinarily comes from. |
| `src/pdf/dates.ts` | Two date formats: the PDF `D:` string and ISO 8601 for XMP. Tolerant of the spec-illegal `Z00'00'` that macOS and Ghostscript emit, and of Distiller 3.0's 15-digit corruption. |

## the traps, which ship as samples

Three of the six samples are deliberately armed. Each contains extra `%%EOF` markers and was saved
exactly once; peelback reports one save for all three.

| Sample | Saves | What it is |
|---|---|---|
| `statement-edited.pdf` | 3 | A payslip saved three times, net pay different in each. |
| `signed-then-appended.pdf` | 2 | Signed, then a comment added — the ordinary case the tool describes without judging. |
| `modern-payslip.pdf` | 2 | Cross-reference streams and object streams. Contains no `xref` or `trailer` keyword anywhere. |
| `linearized-trap.pdf` | **1** | Web-optimised: a second table near byte 0 whose `/Prev` points forward. |
| `attachment-trap.pdf` | **1** | Carries the three-save payslip as an attachment, bringing four extra markers. |
| `eof-in-stream.pdf` | **1** | Prints `%%EOF` and `startxref` in its page text. |

## security / privacy model

**Protected**

- The PDF is read in the browser tab. It is never uploaded, and there is no server to upload it to.
- Recovered versions are built in memory and are gone when the tab closes.
- Nothing is written to disk — no IndexedDB, no localStorage, no OPFS. The build gate greps `dist/**`
  and fails if any of them appears in first-party code.
- No `console.*` survives the build: `esbuild.drop` removes them and the gate asserts it.
- Works fully offline after the first visit.

**Not protected**

- **Recovering an earlier version can undo a redaction.** The commonest way people remove something
  before sharing a file is a black rectangle drawn over it and saved — which is a save. On a bank
  statement that can be an account number, or the name of a therapist, a solicitor or a union. Those
  people did not agree to any of it. A one-time interstitial says so before the first recovery.
- Anything downloaded is an ordinary file on the machine.
- peelback cannot tell whether a document is genuine, and no reading of a file's bytes can.

**Trust model**

- The static bundle, served by GitHub Pages over TLS.
- A Cloudflare Web Analytics beacon — anonymous page views, no cookies, no fingerprinting.
- feedback.benrichardson.dev, only if you open the feedback form and press Send.
- That is the whole list, and the build fails if the content-security policy grants a fourth origin.

The zero-backend rule is also a legal boundary here rather than a preference. A version that uploaded
the file would mean somebody holding a copy of a named person's un-redacted bank statement plus a record
that a check was run on them — and in the United States, furnishing that to third parties starts to
engage the consumer-reporting definition at 15 U.S.C. §1681a(f). A page that parses bytes in the tab and
transmits nothing furnishes nothing.

## stack

- Vite 6 + vanilla TypeScript, no framework
- `fflate` for FlateDecode — chosen because `DecompressionStream` **throws on trailing bytes** by
  specification (whatwg/compression#76), and a PDF stream's `/Length` is routinely generous. That has
  already broken a production PDF parser once: mozilla/pdf.js#18876.
- `pdfjs-dist` 6.2 as the second opinion and the renderer
- Vitest — 76 tests, including a language test that fails the build on verdict vocabulary
- GitHub Pages via GitHub Actions

No cookies, no fingerprinting, no third-party fonts. Anonymous, cookie-less page-view counts via
Cloudflare Web Analytics — no personal data, no cross-site tracking.

## local development

```bash
npm install
npm run samples   # rebuild the six fixture PDFs byte-by-byte
npm run dev       # vite dev server on :5173
npm test          # 76 vitest cases
npm run build     # tsc, vite build, then scripts/gate.mjs
npm run preview   # serve dist/ on :5199
```

`scripts/samples.mjs` is the only place that knows the ground truth for each fixture — the tests assert
against the numbers written there, not against whatever the parser happens to produce.

## deploying

A push to `main` triggers `.github/workflows/deploy.yml`, which runs the tests, builds, runs the gate,
and deploys `dist/` to GitHub Pages. The custom domain is set via `public/CNAME` — point a `CNAME` DNS
record for `peelback.benrichardson.dev` at `ben-gy.github.io`.

## license

[GNU Affero General Public License v3.0 or later](./LICENSE), with an attribution
requirement added under section 7(b) — see [ADDITIONAL-TERMS.md](./ADDITIONAL-TERMS.md).

In short: you may run, modify, redistribute and even sell this, but if you distribute it — or run a
modified version where other people can reach it — you have to publish your source under the same
licence and keep the attribution. A separate commercial licence without those obligations is available
on request: <hi@ben.gy>.

Third-party components keep their own licences — see [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md).
