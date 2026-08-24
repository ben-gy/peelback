// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Ben Richardson <hi@ben.gy>
// Additional terms apply under AGPL-3.0 section 7(b) — see ADDITIONAL-TERMS.md

/*
 * FlateDecode.
 *
 * The browser has DecompressionStream and it is the obvious choice, but it
 * cannot be used here, for a reason that is spec-mandated rather than a quirk:
 * **it throws on trailing bytes**. whatwg/compression issue #76 settled that
 * "the spec requires that trailing data after the end of a compressed stream is
 * an error for all three formats", and Chrome duly raises `Junk found after end
 * of compressed data`. A PDF stream's extent comes from /Length, which real
 * writers routinely make one or two bytes generous, and the end-of-line before
 * `endstream` is itself trailing data. This has already broken a production PDF
 * parser once — mozilla/pdf.js#18876 is exactly that error.
 *
 * fflate's `decompressSync` ignores trailing bytes and returns the correct
 * output, which is the property PDF parsing actually needs. It is also
 * synchronous, which matters because every call site here sits inside a tight
 * walk of a cross-reference chain that a promise would turn inside out.
 *
 * It auto-detects zlib (RFC 1950 — what ISO 32000-1 §7.4.4 specifies), raw
 * deflate (RFC 1951 — what some writers emit anyway) and gzip. Note that
 * fflate's `inflateSync` is RAW-ONLY and fails on ordinary zlib-wrapped PDF
 * streams, so reaching for it by name would break nearly every file.
 *
 * What fflate does NOT tolerate is truncation: a stream cut short throws
 * `unexpected EOF` and returns nothing. That is the right behaviour here.
 * Half a cross-reference table is not a cross-reference table, and a parser
 * that guessed at the rest would be inventing the evidence it exists to report.
 */

import { decompressSync } from 'fflate';

export function flateDecode(data: Uint8Array): Uint8Array {
  if (data.length === 0) return data;

  try {
    return decompressSync(data);
  } catch (err) {
    const first = (err as Error).message;

    // Some writers leave whitespace between the `stream` keyword's end-of-line
    // and the first real byte. A zlib header's low nibble is 8 (deflate), so a
    // leading byte that cannot begin one is worth skipping once before giving
    // up — but only that, and only up to four bytes. Searching further for
    // something that decodes would be guessing.
    let skip = 0;
    while (skip < data.length && skip < 4 && (data[skip] & 0x0f) !== 0x08) skip += 1;
    if (skip > 0 && skip < data.length) {
      try {
        return decompressSync(data.subarray(skip));
      } catch {
        /* fall through */
      }
    }

    throw new Error(`this stream is not readable Flate data (${first})`);
  }
}
