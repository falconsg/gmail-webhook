/** Made-up mail, in the shape Gmail returns it. No real people or companies. */
import { Buffer } from 'node:buffer';
import type { GmailPart } from '../src/google/gmail';
import type { Mail } from './fake-google';

const header = (name: string, value: string) => ({ name, value });

export function textPart(partId: string, mimeType: string, text: string): GmailPart {
  const bytes = Buffer.from(text);
  return {
    partId,
    mimeType,
    filename: '',
    headers: [header('Content-Type', `${mimeType}; charset="UTF-8"`)],
    body: { size: bytes.length, data: bytes.toString('base64url') },
  };
}

export function filePart(partId: string, filename: string, mimeType: string, attachmentId: string, size: number, more: [string, string][] = []): GmailPart {
  return {
    partId,
    mimeType,
    filename,
    headers: [header('Content-Type', `${mimeType}; name="${filename}"`), header('Content-Disposition', `attachment; filename="${filename}"`)].concat(
      more.map(([name, value]) => header(name, value)),
    ),
    body: { attachmentId, size },
  };
}

/** What Google's server writes on top of a message it receives. */
export function googleResults(domain: string, results: { dkim: string; spf: string; dmarc: string }): string {
  return `mx.google.com;\r\n       dkim=${results.dkim} header.i=@${domain} header.s=mail header.b=Ab3dEf9h;
       spf=${results.spf} (google.com: domain of billing@${domain} designates 192.0.2.10 as permitted sender) smtp.mailfrom=billing@${domain};
       dmarc=${results.dmarc} (p=REJECT sp=REJECT dis=NONE) header.from=${domain}`;
}

const PASS = { dkim: 'pass', spf: 'pass', dmarc: 'pass' };

interface Draft {
  from: string;
  to: string;
  subject: string;
  receivedAt: string;
  results?: string;
  headers?: [string, string][];
  mimeType?: string;
  parts: GmailPart[];
  files?: Record<string, Uint8Array>;
}

export function mail(draft: Draft): Mail {
  const domain = /@([^>\s]+)/.exec(draft.from)?.[1] ?? 'example.com';
  const sentAt = new Date(Date.parse(draft.receivedAt) - 3000).toUTCString().replace('GMT', '+0000');
  return {
    receivedAt: draft.receivedAt,
    files: draft.files,
    payload: {
      partId: '',
      mimeType: draft.mimeType ?? 'multipart/alternative',
      filename: '',
      headers: [
        header('Delivered-To', draft.to),
        header('Authentication-Results', draft.results ?? googleResults(domain, PASS)),
        ...(draft.headers ?? []).map(([name, value]) => header(name, value)),
        header('From', draft.from),
        header('To', draft.to),
        header('Subject', draft.subject),
        header('Date', sentAt),
        header('Message-ID', `<${Date.parse(draft.receivedAt)}@${domain}>`),
      ],
      body: { size: 0 },
      parts: draft.parts,
    },
  };
}

/** A one-page PDF with a few lines of text. */
export function pdf(lines: string[]): Uint8Array {
  const content = `BT /F1 14 Tf 60 760 Td 22 TL ${lines.map((line) => `(${line.replace(/[\\()]/g, '\\$&')}) Tj T*`).join(' ')} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let file = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const at = file.length;
    file += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const start = file.length;
  file += `xref\n0 6\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}`;
  file += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(file, 'latin1'));
}

export const INVOICE_PDF = pdf([
  'Sample Supply House', 'Invoice 1042', 'Date: 2026-12-14', 'Due: 2027-01-13', ' ',
  'Compressor parts      2 x 160.00      320.00', 'Copper pipe, 10 m     1 x  92.50       92.50', ' ', 'Total USD 412.50',
]);

export const MAIL = {
  invoice: mail({
    from: '"Sample Supply House" <billing@supply.example>',
    to: 'mail@hvac.example',
    subject: 'Invoice 1042 from Sample Supply House',
    receivedAt: '2026-12-15T09:12:00Z',
    mimeType: 'multipart/mixed',
    parts: [
      {
        partId: '0',
        mimeType: 'multipart/alternative',
        filename: '',
        headers: [],
        body: { size: 0 },
        parts: [
          textPart('0.0', 'text/plain', 'Hello,\r\n\r\nInvoice 1042 for $412.50 is attached. It is due on January 13.\r\n\r\nSample Supply House\r\n'),
          textPart('0.1', 'text/html', '<p>Hello,</p><p>Invoice 1042 for <b>$412.50</b> is attached. It is due on January 13.</p><p>Sample Supply House</p>'),
        ],
      },
      filePart('1', 'invoice-1042.pdf', 'application/pdf', 'ANGjdJ-invoice-1042', INVOICE_PDF.length),
    ],
    files: { 'ANGjdJ-invoice-1042': INVOICE_PDF },
  }),

  /** Claims to be the same supplier, but the checks say otherwise. The sender also added a fake "all passed" header. */
  forged: mail({
    from: '"Sample Supply House" <billing@supply.example>',
    to: 'mail@hvac.example',
    subject: 'Our bank details have changed',
    receivedAt: '2026-12-15T09:40:00Z',
    results: googleResults('supply.example', { dkim: 'fail', spf: 'softfail', dmarc: 'fail' }),
    headers: [['Authentication-Results', googleResults('supply.example', PASS)]],
    parts: [textPart('0', 'text/plain', 'Please pay invoice 1042 to our new account 000-000-000 today.\r\n')],
  }),

  order: mail({
    from: 'Dana Example <dana@cafe.example>',
    to: 'mail@hvac.example',
    subject: 'Order for next week',
    receivedAt: '2026-12-15T10:05:00Z',
    parts: [
      textPart(
        '0',
        'text/html',
        `<html><head><style>td{padding:4px}</style></head><body><p>Hi, please send us:</p>
<table><tr><th>Item</th><th>SKU</th><th>Quantity</th></tr>
<tr><td><p>Air filter 16x25</p></td><td>FLT-1625</td><td>12</td></tr>
<tr><td><p>Thermostat</p></td><td>THM-200</td><td>1</td></tr></table>
<p>Ship to: 12 Sample Street, Springfield</p><p>Thanks,<br>Dana</p></body></html>`,
      ),
    ],
  }),

  lead: mail({
    from: 'Website form <forms@website.example>',
    to: 'mail@hvac.example',
    subject: 'New request from your website',
    receivedAt: '2026-12-15T10:30:00Z',
    headers: [['Reply-To', 'Sam Sample <sam@home.example>']],
    parts: [
      textPart('0', 'text/plain', 'Name: Sam Sample\r\nPhone: 555-0142\r\nMessage: Our heating stopped last night. Can someone come today?\r\n'),
    ],
  }),
};

export const note = (subject: string, receivedAt = '2026-12-15T11:00:00Z') =>
  mail({
    from: 'Dana Example <dana@cafe.example>',
    to: 'mail@hvac.example',
    subject,
    receivedAt,
    parts: [textPart('0', 'text/plain', `${subject}.\r\n`)],
  });
