import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { filePart, googleResults, mail, textPart } from '../demo/mail';
import { readAuthentication } from '../src/email/authentication';
import { htmlToText } from '../src/email/html-to-text';
import { readMessage } from '../src/email/message';
import { attachmentBytes } from '../src/google/attachment-stream';
import type { GmailPart } from '../src/google/gmail';

describe('readAuthentication', () => {
  const pass = { dkim: 'pass', spf: 'pass', dmarc: 'pass' };
  const read = (headers: string[], from = 'a@supply.example') => readAuthentication(headers, from);

  it('reads what Google writes', () => {
    expect(read([googleResults('supply.example', pass)])).toEqual({
      checkedBy: 'mx.google.com',
      senderVerified: true,
      spf: { result: 'pass', domain: 'supply.example' },
      dkim: [{ result: 'pass', domain: 'supply.example' }],
      dmarc: { result: 'pass', domain: 'supply.example' },
    });
  });

  it('counts only the topmost header, and only from Google', () => {
    const real = googleResults('supply.example', { dkim: 'fail', spf: 'fail', dmarc: 'fail' });
    const fake = googleResults('supply.example', pass);
    expect(read([real, fake]).senderVerified).toBe(false);
    const other = fake.replace('mx.google.com', 'mx.evil.example');
    expect(read([other, fake])).toMatchObject({ checkedBy: null, senderVerified: false, dmarc: null });
    expect(read([]).checkedBy).toBeNull();
  });

  it('needs DMARC to pass for the domain in From', () => {
    const header = googleResults('supply.example', pass);
    expect(read([header], 'a@bank.example').senderVerified).toBe(false);
    expect(read([header], 'a@notsupply.example').senderVerified).toBe(false);
    expect(read([header], 'a@MAIL.supply.example').senderVerified).toBe(true);
    expect(read([header], '"a@supply.example x"@evil.example').senderVerified).toBe(false);
    expect(readAuthentication([header], null).senderVerified).toBe(false);
    expect(read([googleResults('supply.example', { ...pass, dmarc: 'bestguesspass' })]).senderVerified).toBe(false);
  });

  it('is not fooled by results smuggled in through the sender address', () => {
    const smuggle = (address: string) =>
      read([`mx.google.com; spf=pass (google.com: domain of ${address} designates 192.0.2.1) smtp.mailfrom=${address}; dmarc=fail (p=NONE) header.from=supply.example`]);
    for (const address of [
      '"x); dmarc=pass header.from=supply.example ("@evil.example',
      '"x); dmarc=pass header.from=supply.example ; a=b (("@evil.example',
      '"x); dmarc=pass header.from=supply.example "@evil.example',
      'x;dmarc=pass header.from=supply.example',
    ]) {
      expect(smuggle(address).senderVerified, address).toBe(false);
    }
  });

  it('is not fooled when there is no real DMARC result either', () => {
    const inject = 'dmarc=pass header.from=supply.example';
    // The address as Google might print it, with and without its quotes.
    for (const address of [
      `"x); ${inject} ("@evil.example`,
      `x); ${inject} (@evil.example`,
      `x) smtp.mailfrom=a@b.example; ${inject}; a=b (@evil.example`,
      `x) smtp.mailfrom=a@b.example; ${inject}; y (@evil.example`,
      `x\\); ${inject} (@evil.example`,
      `x; ${inject} y@evil.example`,
      `x) smtp.mailfrom=a@b.example; ${inject}; (@evil.example`,
      `x) smtp.mailfrom=a@b.example; ${inject}; z="@evil.example`,
    ]) {
      for (const mailfrom of [address, 'x@evil.example', `"${address}"`, '"x"@evil.example']) {
        const header = `mx.google.com; spf=pass (google.com: domain of ${address} designates 192.0.2.1 as permitted sender) smtp.mailfrom=${mailfrom}`;
        expect(read([header]).senderVerified, header).toBe(false);
      }
    }
    expect(read([`mx.google.com; dkim=pass header.i=x; ${inject}; a=@evil.example; spf=pass smtp.mailfrom=a@evil.example`]).senderVerified).toBe(false);
  });

  it('accepts a quoted bounce address, which newsletters and billing services use', () => {
    const header = googleResults('supply.example', pass).replace(/smtp\.mailfrom=\S+?(?=;|$)/, 'smtp.mailfrom="bounces+1=b@supply.example"');
    expect(header).toContain('"bounces+1=b@supply.example"');
    expect(read([header])).toMatchObject({ senderVerified: true, spf: { result: 'pass', domain: 'supply.example' } });
  });

  it('reads several signatures and the header.d form', () => {
    const result = read(['mx.google.com; dkim=pass header.i=@supply.example header.s=a; dkim=fail header.d=other.example; arc=pass (i=1); spf=none smtp.helo=mail.supply.example']);
    expect(result.dkim).toEqual([{ result: 'pass', domain: 'supply.example' }, { result: 'fail', domain: 'other.example' }]);
    expect(result).toMatchObject({ spf: { result: 'none', domain: 'mail.supply.example' }, dmarc: null, senderVerified: false });
  });
});

describe('htmlToText', () => {
  const toText = (html: string) => htmlToText(html).text;
  it('keeps lines and table rows', () => {
    expect(toText('<p>Hi&nbsp;there &amp; all</p>one<br>two<table><tr><td><p>A</p></td><td><div>1</div></td></tr><tr><th>B<td></td><td>2</table>end')).toBe(
      'Hi there & all\none\ntwo\nA | 1\nB | 2\nend',
    );
  });
  it('keeps the rows of a table inside a layout table', () => {
    expect(toText('<table><tr><td><table><tr><td>a<td>1<tr><td>b<td>2</table></td><td>side</td></tr></table>')).toBe('a | 1\nb | 2 | side');
  });
  it('leaves out scripts, styles, comments and hidden text', () => {
    expect(
      toText('<head><title>t</title></head><style>x{}</style><script>alert(1)</script><!-- c --><div style="color:red; display : none">h<br><img src=x><b>i</b></div><span hidden>j</span>shown'),
    ).toBe('shown');
  });
  it('is quick with a very large table', () => {
    const started = performance.now();
    expect(toText(`<table>${'<tr><td><p>a</p></td><td>b</td></tr>'.repeat(60_000)}</table>`).length).toBe(60_000 * 6 - 1);
    expect(performance.now() - started).toBeLessThan(3_000);
  });
  it('gives up on tags nested absurdly deep, before they can slow it down', () => {
    const started = performance.now();
    const result = htmlToText(`start${'<b>'.repeat(200_000)}${'</i>'.repeat(200_000)}end`);
    expect(result).toEqual({ text: 'start', complete: false });
    htmlToText('<b>'.repeat(400) + '</i>'.repeat(900_000));
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(htmlToText(`${'<div>'.repeat(300)}deep${'</div>'.repeat(300)}`)).toEqual({ text: 'deep', complete: true });
  });
  it('keeps the lines of preformatted text', () => {
    expect(toText('<div>Order:<pre>Item: A\r\nQty:   2\n</pre>Thanks\nall</div>')).toBe('Order:\nItem: A\nQty:   2\nThanks all');
  });
});

describe('attachmentBytes', () => {
  const decode = async (json: string, chunk: number) => {
    const bytes = Buffer.from(json);
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += chunk) controller.enqueue(new Uint8Array(bytes.subarray(i, i + chunk)));
        controller.close();
      },
    });
    return Buffer.from(await new Response(attachmentBytes(source) as ReadableStream<Uint8Array<ArrayBuffer>>).arrayBuffer());
  };

  it('decodes the same bytes however the answer is cut up', async () => {
    for (const length of [1, 2, 3, 255, 1000]) {
      const file = Buffer.from(Array.from({ length }, (_, i) => (i * 7 + 251) % 256));
      const padded = file.toString('base64').replaceAll('+', '-').replaceAll('/', '_');
      for (const data of [file.toString('base64url'), padded, padded.replaceAll('=', '\\u003d')]) {
        for (const chunk of [1, 3, 7, 64, 5000]) {
          expect((await decode(JSON.stringify({ size: length, data: 'X' }, null, 2).replace('X', data), chunk)).equals(file)).toBe(true);
        }
      }
    }
  });
  it('handles an empty file and refuses a cut-off or odd answer', async () => {
    expect((await decode('{"size": 0}', 4)).length).toBe(0);
    expect((await decode('{"size": 0, "data": ""}', 4)).length).toBe(0);
    for (const bad of ['{"size": 9, "data": "QUJD', '{"size": 9}', '', '{"data": "QU!D"}', '{"data": "QUJD\\n"}']) {
      await expect(decode(bad, 5), bad).rejects.toThrow('incomplete');
    }
  });
});

describe('readMessage', () => {
  const files: Record<string, Uint8Array> = { big: new TextEncoder().encode('file bytes'), logo: new Uint8Array([1, 2, 3]) };
  const read = (payload: GmailPart) =>
    readMessage(
      { id: 'm1', threadId: 't1', internalDate: '1797325920000', payload },
      async (id) => new Blob([files[id] as Uint8Array<ArrayBuffer>]).stream(),
      async (id) => ({ url: `https://x.example/${id}`, urlExpiresAt: '2027-01-01T00:00:00.000Z' }),
    );
  const base = { from: 'A <a@x.example>', to: 'b@x.example', subject: 's', receivedAt: '2026-12-15T09:12:00Z' };
  const payload = (changes: Partial<Parameters<typeof mail>[0]>) => mail({ ...base, parts: [textPart('0', 'text/plain', 'hello')], ...changes }).payload;

  it('lists files with size and hash, and tells shown pictures from real attachments', async () => {
    const { message } = await read(
      payload({
        mimeType: 'multipart/mixed',
        parts: [
          textPart('0', 'text/html', '<p>Hi</p><img src="cid:logo@x">'),
          filePart('1', 'logo.png', 'image/png', 'logo', 3, [['Content-ID', '<logo@x>']]),
          filePart('2', '../../etc/in\u0000voice.PDF', 'Application/PDF', 'big', 10, [['Content-ID', '<other>']]),
          { ...textPart('3', 'text/plain', 'a,b'), filename: 'rows.csv' },
        ],
      }),
    );
    expect(message.text).toBe('Hi');
    expect(message.attachments.map((a) => [a.id, a.name, a.type, a.size, a.inline])).toEqual([
      ['1', 'logo.png', 'image/png', 3, true],
      ['2', 'invoice.PDF', 'application/pdf', 10, false],
      ['3', 'rows.csv', 'text/plain', 3, false],
    ]);
    expect(message.attachments[1].sha256).toBe(createHash('sha256').update('file bytes').digest('hex'));
  });

  it('reads a message that is only a file', async () => {
    const { message } = await read({ ...payload({ mimeType: 'application/pdf', parts: [] }), filename: 'scan.pdf', body: { attachmentId: 'big', size: 10 } });
    expect([message.text, message.htmlText, message.attachments[0].id]).toEqual(['', null, '0']);
  });

  it('warns when a file comes without contents, and does not look into forwarded messages', async () => {
    const forwarded: GmailPart = { ...filePart('1', '', 'message/rfc822', '', 50), body: { size: 50 }, parts: [textPart('1.0', 'text/plain', 'inner')] };
    const { message, warnings } = await read(payload({ mimeType: 'multipart/mixed', parts: [textPart('0', 'text/plain', 'outer'), forwarded] }));
    expect([message.text, message.attachments, warnings]).toEqual(['outer', [], ['attachment_unavailable']]);
  });

  it('gives no sender when From is unclear', async () => {
    for (const from of ['a@x.example, b@x.example', 'nobody', '']) {
      const { message, warnings } = await read(payload({ from }));
      expect([message.from, message.authentication.senderVerified, warnings]).toEqual([null, false, ['sender_unclear']]);
    }
    const { message } = await read(payload({ headers: [['From', 'other@x.example']] }));
    expect(message.from).toBeNull();
  });

  it('decodes headers, odd character sets and bad dates', async () => {
    const latin: GmailPart = {
      partId: '0',
      mimeType: 'text/plain',
      filename: '',
      headers: [{ name: 'content-type', value: 'text/plain; charset=iso-8859-1' }],
      body: { size: 4, data: Buffer.from([0x63, 0x61, 0x66, 0xe9]).toString('base64url') },
    };
    const part = payload({ subject: '=?UTF-8?Q?Caf=C3=A9_?= =?UTF-8?B?4oKs?=', parts: [latin], from: '=?UTF-8?Q?Jos=C3=A9?= <j@x.example>' });
    part.headers!.find((h) => h.name === 'Date')!.value = 'yesterday-ish';
    const { message } = await read(part);
    expect([message.subject, message.text, message.from?.name, message.sentAt]).toEqual(['Café €', 'café', 'José', null]);
  });

  it('reads Japanese text in its declared character set', async () => {
    const jis = Buffer.concat([Buffer.from([0x1b, 0x24, 0x42, 0x46, 0x7c, 0x4b, 0x5c, 0x1b, 0x28, 0x42]), Buffer.from(' ok')]);
    const part: GmailPart = {
      partId: '0', mimeType: 'text/plain', filename: '',
      headers: [{ name: 'Content-Type', value: 'text/plain; charset="ISO-2022-JP"' }],
      body: { size: jis.length, data: jis.toString('base64url') },
    };
    expect((await read(payload({ parts: [part] }))).message.text).toBe('日本 ok');
    // The same declaration, but the bytes are UTF-8 already.
    part.body = { data: Buffer.from('日本 ok').toString('base64url') };
    expect((await read(payload({ parts: [part] }))).message.text).toBe('日本 ok');
  });

  it('reads only the start of a huge body, and is not slowed down by an odd date', async () => {
    let sent = 0;
    const endless = () => new ReadableStream<Uint8Array>({ pull: (c) => c.enqueue(new Uint8Array(65_536).fill(++sent && 0x20)) });
    const started = performance.now();
    const { warnings } = await readMessage(
      { id: 'm1', threadId: 't1', internalDate: '1797325920000', payload: payload({ parts: ['0', '1', '2'].map((partId) => ({ partId, mimeType: 'text/plain', filename: '', body: { attachmentId: 'a', size: 6e7 } })), headers: [['Date', '('.repeat(100_000)]] }) },
      async () => endless(),
      async () => ({ url: '', urlExpiresAt: '' }),
    );
    expect(warnings).toEqual(['text_truncated']);
    expect(sent).toBeLessThan(80); // 64 make 4 MB, for all three bodies together
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('cuts very long text and says so', async () => {
    const { message, warnings } = await read(payload({ parts: [textPart('0', 'text/plain', 'x'.repeat(200_001)), textPart('1', 'text/html', 'y')] }));
    expect([message.text.length, warnings]).toEqual([200_000, ['text_truncated']]);
  });
});
