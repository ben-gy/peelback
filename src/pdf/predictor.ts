// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Ben Richardson <hi@ben.gy>
// Additional terms apply under AGPL-3.0 section 7(b) — see ADDITIONAL-TERMS.md

/*
 * Predictor un-filtering for FlateDecode streams (ISO 32000-1 §7.4.4.4).
 *
 * Cross-reference streams — the PDF 1.5+ replacement for the plain `xref`
 * table, and what most files written this decade actually use — are almost
 * always written with /Predictor 12. Without this file, the entry table
 * decompresses to bytes that look like noise and every revision in a modern
 * PDF is invisible. It is the single least glamorous and most load-bearing
 * function in the tool.
 *
 * Two families:
 *   Predictor 2      TIFF horizontal differencing.
 *   Predictor >= 10  PNG filters, one filter-type byte per row (RFC 2083 §6).
 */

export interface PredictorParams {
  predictor: number;
  colors: number;
  bitsPerComponent: number;
  columns: number;
}

export const DEFAULT_PREDICTOR: PredictorParams = {
  predictor: 1,
  colors: 1,
  bitsPerComponent: 8,
  columns: 1,
};

/** RFC 2083 §6.6. Defined on bytes; a, b, c are left, above, upper-left. */
export function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function applyPredictor(data: Uint8Array, params: PredictorParams): Uint8Array {
  const { predictor, colors, bitsPerComponent, columns } = params;
  if (predictor <= 1) return data;

  if (predictor === 2) return tiffPredictor(data, colors, bitsPerComponent, columns);

  // PNG filters. bpp is the distance in BYTES to the sample on the left, and
  // is at least 1 — for sub-byte depths the "pixel" to the left is the byte to
  // the left, which is what the specification's ceil() amounts to.
  const bpp = Math.max(1, Math.ceil((colors * bitsPerComponent) / 8));
  const rowLength = Math.ceil((colors * bitsPerComponent * columns) / 8);
  const stride = rowLength + 1; // one filter-type byte per row

  const rows = Math.floor(data.length / stride);
  if (rows === 0) {
    throw new Error(
      `predictor: the stream is ${data.length} bytes, which is less than one ${stride}-byte row`,
    );
  }

  const out = new Uint8Array(rows * rowLength);
  let prev = new Uint8Array(rowLength); // an all-zero row above the first

  for (let r = 0; r < rows; r += 1) {
    const inOff = r * stride;
    const filter = data[inOff];
    const src = data.subarray(inOff + 1, inOff + 1 + rowLength);
    const cur = out.subarray(r * rowLength, (r + 1) * rowLength);
    cur.set(src);

    switch (filter) {
      case 0: // None
        break;
      case 1: // Sub
        for (let i = bpp; i < rowLength; i += 1) cur[i] = (cur[i] + cur[i - bpp]) & 0xff;
        break;
      case 2: // Up
        for (let i = 0; i < rowLength; i += 1) cur[i] = (cur[i] + prev[i]) & 0xff;
        break;
      case 3: // Average
        for (let i = 0; i < rowLength; i += 1) {
          const left = i >= bpp ? cur[i - bpp] : 0;
          cur[i] = (cur[i] + ((left + prev[i]) >> 1)) & 0xff;
        }
        break;
      case 4: // Paeth
        for (let i = 0; i < rowLength; i += 1) {
          const left = i >= bpp ? cur[i - bpp] : 0;
          const upLeft = i >= bpp ? prev[i - bpp] : 0;
          cur[i] = (cur[i] + paeth(left, prev[i], upLeft)) & 0xff;
        }
        break;
      default:
        throw new Error(`predictor: row ${r} declares filter type ${filter}, which is not 0–4`);
    }
    prev = cur;
  }

  return out;
}

function tiffPredictor(
  data: Uint8Array,
  colors: number,
  bitsPerComponent: number,
  columns: number,
): Uint8Array {
  if (bitsPerComponent !== 8) {
    throw new Error(
      `predictor: TIFF differencing at ${bitsPerComponent} bits per component is not supported`,
    );
  }
  const rowLength = colors * columns;
  const out = new Uint8Array(data);
  for (let r = 0; r + rowLength <= out.length; r += rowLength) {
    for (let i = colors; i < rowLength; i += 1) {
      out[r + i] = (out[r + i] + out[r + i - colors]) & 0xff;
    }
  }
  return out;
}
