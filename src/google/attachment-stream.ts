/**
 * Gmail sends an attachment as JSON: {"size": 123, "data": "<base64url>"}. With
 * mail of up to 70 MB, reading that whole answer could use up a Worker's memory,
 * so this pulls the bytes out of the JSON while it streams by.
 */
import { Buffer } from 'node:buffer';
import { GmailError } from './errors';

const MAX_PREFIX = 64 * 1024;
const broken = () => new GmailError('busy', 'Gmail sent an incomplete attachment');

export function attachmentBytes(json: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  let state: 'before' | 'data' | 'padding' | 'after' = 'before';
  let held = ''; // text not handled yet: the start of the JSON, up to 3 base64 characters, or the padding

  return json.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (state === 'after') return;
        held += Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('latin1');
        if (state === 'before') {
          const start = /"data"\s*:\s*"/.exec(held);
          if (!start) {
            if (held.length > MAX_PREFIX) throw broken();
            return;
          }
          held = held.slice(start.index + start[0].length);
          state = 'data';
        }
        if (state === 'data') {
          const end = held.search(/[^A-Za-z0-9_+/-]/);
          const ready = end === -1 ? held.length - (held.length % 4) : end;
          if (ready) controller.enqueue(new Uint8Array(Buffer.from(held.slice(0, ready), 'base64')));
          held = held.slice(ready);
          if (end === -1) return;
          state = 'padding';
        }
        // After the base64 only padding may follow, perhaps written as \u003d, and then the closing quote.
        const quote = held.indexOf('"');
        if (quote === -1 ? held.length > 12 : !/^(=|\\u003[dD]){0,2}$/.test(held.slice(0, quote))) throw broken();
        if (quote !== -1) state = 'after';
      },
      flush() {
        if (state === 'after') return;
        // An empty file has no "data" at all.
        try {
          if (state === 'before' && JSON.parse(held).size === 0) return;
        } catch {
          // Cut off before the data began.
        }
        throw broken();
      },
    }),
  );
}
