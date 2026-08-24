// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Ben Richardson <hi@ben.gy>
// Additional terms apply under AGPL-3.0 section 7(b) — see ADDITIONAL-TERMS.md

/*
 * The parsing worker.
 *
 * Reading a cross-reference chain is not a long job, but it is an
 * unpredictable one: a 200 MB file with a hundred saves and a large object
 * stream can take seconds, and doing that on the main thread means the tab
 * freezes on exactly the files people most want to look at.
 *
 * The file's bytes are TRANSFERRED here rather than copied, and transferred
 * back with the result. A large PDF therefore exists once in this tab and
 * never twice, and — since the buffer comes back — the page can slice earlier
 * revisions out of it without the worker having to send each one separately.
 */

import { analyse, isPdf } from './analyse.ts';
import type { WorkerRequest, WorkerResponse } from './types.ts';

function post(message: WorkerResponse, transfer: Transferable[] = []) {
  (self as unknown as Worker).postMessage(message, transfer);
}

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;
  if (request.kind !== 'analyse') return;

  const { fileName, buffer } = request;
  try {
    const bytes = new Uint8Array(buffer);

    if (bytes.length === 0) {
      post({ kind: 'failed', message: 'That file is empty — there are no bytes to read.' });
      return;
    }
    if (!isPdf(bytes)) {
      post({
        kind: 'failed',
        message:
          'That does not look like a PDF. The file does not begin with %PDF-, which every PDF must. ' +
          'If it came out of an email or a download, it may have been renamed rather than converted.',
      });
      return;
    }

    post({ kind: 'progress', phase: 'Following the cross-reference chain', done: 1, total: 3 });
    const analysis = analyse(fileName, bytes);

    post({ kind: 'progress', phase: 'Reading each saved version', done: 2, total: 3 });
    post({ kind: 'analysed', analysis, buffer }, [buffer]);
  } catch (err) {
    const message = (err as Error).message ?? String(err);
    post({
      kind: 'failed',
      message:
        `This file could not be read: ${message}. ` +
        'A PDF can be damaged in transit, or written by software that departs from the specification far enough that a strict reader gives up. ' +
        'peelback refuses to guess at a repair, because a guess here would invent a version of the document that never existed.',
    });
  }
};
