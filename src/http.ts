/** Shared fetch helpers. */

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

/** Call the global fetch unbound: on Workers, `this.fetch(...)` throws "Illegal invocation". */
export const defaultFetcher: Fetcher = (input, init) => fetch(input, init);

/** Read a JSON body, refusing anything larger than `max` bytes. */
export async function limitedJson<T = any>(response: Response, max = 65_536): Promise<T> {
  if (!response.body) throw new Error('Empty response');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new Error('Response too large');
    }
    text += decoder.decode(value, { stream: true });
  }
  return JSON.parse(text + decoder.decode()) as T;
}
