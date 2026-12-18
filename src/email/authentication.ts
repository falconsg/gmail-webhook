/**
 * Read SPF, DKIM and DMARC results from the Authentication-Results header (RFC 8601).
 *
 * Anyone can write such a header into the mail they send. Each server that handles
 * a message adds its own headers on top, so only the topmost one counts, and only
 * when it names Google's server. Anything unclear is treated as "no result".
 */
import type { EmailAuthentication, EmailCheck } from '../../contract/email-intake';

/** The name Google's mail servers put in this header. Google does not document it; SETUP.md shows how to check. */
const TRUSTED_SERVER = 'mx.google.com';

const NONE: EmailAuthentication = { checkedBy: null, senderVerified: false, spf: null, dkim: [], dmarc: null };

interface Result {
  method: string;
  result: string;
  properties: Map<string, string>;
}

/** `headers` are all Authentication-Results values in the order they appear, top first. */
export function readAuthentication(headers: string[], fromAddress: string | null): EmailAuthentication {
  const parsed = headers.length ? parse(headers[0]) : null;
  if (!parsed || parsed.server !== TRUSTED_SERVER) return NONE;

  const spf = parsed.results.filter((r) => r.method === 'spf');
  const dmarc = parsed.results.filter((r) => r.method === 'dmarc');
  if (looksTampered(parsed.results)) return NONE;

  const authentication: EmailAuthentication = {
    checkedBy: TRUSTED_SERVER,
    senderVerified: false,
    spf: spf[0] ? check(spf[0], ['smtp.mailfrom', 'smtp.helo']) : null,
    dkim: parsed.results.filter((r) => r.method === 'dkim').map((r) => check(r, ['header.d', 'header.i'])),
    dmarc: dmarc[0] ? check(dmarc[0], ['header.from']) : null,
  };
  // DMARC is about the domain in From. A server may name the parent domain whose policy it used.
  const sender = fromAddress ? domainOf(fromAddress) : '';
  const { result, domain } = authentication.dmarc ?? {};
  authentication.senderVerified = result === 'pass' && Boolean(sender) && Boolean(domain) && (sender === domain || sender.endsWith(`.${domain}`));
  return authentication;
}

/**
 * The comment after the SPF result repeats the sender's address, so a sender can try to
 * end that comment early and write a DMARC result of their own. Google gives one SPF and
 * one DMARC result, in that order, and puts smtp.mailfrom right after the SPF comment. A
 * smuggled result always breaks that: it comes between the SPF result and smtp.mailfrom.
 */
function looksTampered(results: Result[]): boolean {
  const spf = results.findIndex((r) => r.method === 'spf');
  const dmarc = results.findIndex((r) => r.method === 'dmarc');
  const hasSmtp = (r: Result) => [...r.properties.keys()].some((name) => name.startsWith('smtp.'));
  return (
    results.filter((r) => r.method === 'spf').length > 1 ||
    results.filter((r) => r.method === 'dmarc').length > 1 ||
    (dmarc >= 0 && dmarc < spf) ||
    results.some((r, i) => hasSmtp(r) !== (i === spf))
  );
}

function check(result: Result, properties: string[]): EmailCheck {
  const value = properties.map((name) => result.properties.get(name)).find(Boolean);
  return { result: result.result, domain: value ? domainOf(value) : null };
}

const domainOf = (value: string): string => value.slice(value.lastIndexOf('@') + 1).toLowerCase();

function parse(header: string): { server: string; results: Result[] } | null {
  const segments = split(header);
  if (!segments) return null;
  // The first segment is the server name, perhaps followed by a version number.
  const server = (segments[0][0] ?? '').toLowerCase();
  const results: Result[] = [];
  for (const words of segments.slice(1)) {
    const head = words[0];
    // "none", or something we don't know, gets an empty method and is otherwise ignored.
    const found = /^([a-z0-9-]+)(?:\/\d+)?=([a-z]+)$/i.exec(head ?? '') ?? ['', '', ''];
    const properties = new Map<string, string>();
    for (const word of words) {
      const at = word.indexOf('=');
      if (at > 0) properties.set(word.slice(0, at).toLowerCase(), word.slice(at + 1));
    }
    results.push({ method: found[1].toLowerCase(), result: found[2].toLowerCase(), properties });
  }
  return { server, results };
}

/**
 * Split on ";" and spaces, leaving out (comments) and respecting "quoted text". Null when
 * either is left open, or holds characters that separate results: then it repeats a sender's
 * address that was written to confuse programs like this one.
 */
function split(header: string): string[][] | null {
  const segments: string[][] = [[]];
  let word = '';
  let depth = 0;
  let quoted = false;
  const endWord = () => {
    if (word) segments.at(-1)!.push(word);
    word = '';
  };
  for (let i = 0; i < header.length; i++) {
    const char = header[i];
    if (depth && '";\\'.includes(char)) return null;
    if (char === '\\' && quoted) {
      word += header[++i] ?? '';
    } else if (quoted) {
      if (/[\s;()]/.test(char)) return null;
      if (char === '"') quoted = false;
      else word += char;
    } else if (char === '(') {
      depth++;
    } else if (depth) {
      if (char === ')') depth--;
    } else if (char === ')') {
      return null;
    } else if (char === '"') {
      quoted = true;
    } else if (char === ';') {
      endWord();
      segments.push([]);
    } else if (/\s/.test(char)) {
      endWord();
    } else {
      word += char;
    }
  }
  if (quoted || depth) return null;
  endWord();
  return segments;
}
