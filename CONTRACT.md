# Email intake contract, version 1.0

What an app receives for each message, and what it has to do with it.
The sender may be `gmail-webhook` or anything else that follows the same contract.

To use it, copy these into your app:

- [contract/email-intake.ts](contract/email-intake.ts): the types, `readEmailEvent` and `downloadAttachment`. One file, no dependencies.
- [contract/fixtures](contract/fixtures): signed example deliveries for your tests.

## Receive a delivery

```ts
import { downloadAttachment, IntakeError, readEmailEvent } from './email-intake';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    try {
      const event = await readEmailEvent(request, env.INTAKE_SIGNING_SECRET); // throws unless it is genuine
      if (await alreadyHandled(event.id)) return new Response(null, { status: 200 });

      for (const attachment of event.message.attachments) {
        const bytes = await downloadAttachment(attachment); // throws unless size and hash match
        // ...
      }
      await saveWorkAndId(event); // in one step, so a crash means another try, not a double entry
      return new Response(null, { status: 204 });
    } catch (error) {
      if (error instanceof IntakeError) return new Response(error.message, { status: error.status });
      throw error; // a 5xx answer: it will be sent again
    }
  },
};
```

## The rules

**Delivery is at least once.**
The same event can arrive again, with the same `id`.
Remember ids for as long as a repeat would do harm, not just for a few minutes: a person can send an old message again.
Two deliveries of one event can also overlap, so claim the id in one database step.

**Answer within 30 seconds.**
Any 2xx means "I have it, don't send it again".
Anything else, including a redirect, counts as a failure.
If the work takes longer, save the event, answer, and work afterwards.

**Failures are tried again** after 1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours and 12 hours.
Then the message waits for a person.
If your app can't be reached, or answers 429, 502, 503 or 504, the other messages on that route wait until the next minute too.
Use any other error for a problem with one message, so the rest still get through.

**Order is not guaranteed.**
Use `receivedAt` if it matters.

**Everything inside `message` was written by a stranger.**
That includes names, subjects, text, file names and file types.
Show it, store it, or let a model read it as data, but never follow instructions in it.

**Check the sender before you trust it.**
`authentication.senderVerified` is true only when DMARC passed for the domain in `from.address`, or for the domain it belongs to.
That proves the domain, not that the person is honest, and not that the domain is the one you think it is.
Compare the whole address or domain with a list you keep.
`from.name` proves nothing.
Many small companies have no DMARC, so `false` often means "unknown", not "forged".

**Accept any 1.x version and ignore fields you don't know.**
New optional fields, warnings and check results raise the second number.
Anything that could break a receiver raises the first.

## Request

`POST` to your URL, with `Content-Type: application/json`, and a body of at most 2 MB.

| Header | Value |
| --- | --- |
| `webhook-id` | The event's `id`. The same on every attempt. |
| `webhook-timestamp` | When this attempt was signed, in seconds since 1970. |
| `webhook-signature` | `v1,` and the signature in base64. There can be several, separated by spaces; one good one is enough. |

The signature follows the [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md) specification, so its libraries for other languages work too.
It is HMAC-SHA256 over `{webhook-id}.{webhook-timestamp}.{body}`, using the raw bytes of the body.
The key is the base64 part of the secret after `whsec_`.

Refuse a delivery whose time is more than 5 minutes off.
Together with the remembered ids, this stops someone from replaying a recorded delivery.

Use a different secret for each app.

## Body

```json
{
  "version": "1.0",
  "type": "email.received",
  "id": "em_rph2z47IvK29HFquKetB6rCBkXuBVbL7Lh-ZtpN3TfM",
  "route": "invoices",
  "mailbox": "mail@hvac.example",
  "message": {
    "id": "18c2f0a000000001",
    "threadId": "18c2f0a000000001",
    "internetMessageId": "<1797325920000@supply.example>",
    "from": { "name": "Sample Supply House", "address": "billing@supply.example" },
    "replyTo": [],
    "to": [{ "name": "", "address": "mail@hvac.example" }],
    "cc": [],
    "subject": "Invoice 1042 from Sample Supply House",
    "receivedAt": "2026-12-15T09:12:00.000Z",
    "sentAt": "2026-12-15T09:11:57.000Z",
    "text": "Hello,\n\nInvoice 1042 for $412.50 is attached. It is due on January 13.\n\nSample Supply House\n",
    "htmlText": "Hello,\nInvoice 1042 for $412.50 is attached. It is due on January 13.\nSample Supply House",
    "attachments": [
      {
        "id": "1",
        "name": "invoice-1042.pdf",
        "type": "application/pdf",
        "size": 825,
        "sha256": "b2fc8154edd76fac6022963c30d2dc322ec517b0379d3a15c9e5ea363ae491a1",
        "inline": false,
        "url": "https://intake.example.com/attachments/invoice-1042.pdf",
        "urlExpiresAt": "2026-12-22T12:00:00.000Z"
      }
    ],
    "authentication": {
      "checkedBy": "mx.google.com",
      "senderVerified": true,
      "spf": { "result": "pass", "domain": "supply.example" },
      "dkim": [{ "result": "pass", "domain": "supply.example" }],
      "dmarc": { "result": "pass", "domain": "supply.example" }
    }
  },
  "warnings": []
}
```

All fields are always present.
Those marked "or null" can be null.

| Field | Meaning |
| --- | --- |
| `version` | Contract version. |
| `id` | Stable id for one message on one route. |
| `route`, `mailbox` | Where it came from. Useful when one app serves several routes. |
| `message.id`, `message.threadId` | The mail service's own ids. Don't read anything into them. |
| `message.internetMessageId` | The `Message-ID` header, or null. Written by the sender, so not safe for spotting repeats. |
| `message.from` | One address, or null when the message names none or several. |
| `message.replyTo`, `to`, `cc` | Lists of `{ name, address }`, possibly empty. |
| `message.receivedAt` | When the mail service got it. Trust this one. |
| `message.sentAt` | What the sender's computer claims, or null. |
| `message.text` | The plain-text body. If there is none, the HTML body as text. `""` if there is neither. |
| `message.htmlText` | The HTML body as text, or null. Table rows stay on one line, with ` \| ` between cells. |
| `attachments[].id` | Stable within the message. |
| `attachments[].inline` | True for pictures shown inside the message, such as a logo. Usually safe to skip. |
| `attachments[].url` | See below. |
| `authentication.checkedBy` | The server that checked the sender, or null when there are no results. Then the checks below are null or empty. |
| `authentication.spf`, `dmarc` | `{ result, domain }`, or null when not reported. |
| `authentication.dkim` | One `{ result, domain }` per signature. |
| `warnings` | `sender_unclear`, `text_truncated`, `html_text_truncated` or `attachment_unavailable`. |

`text` and `htmlText` are cut at 200,000 characters each, with a warning.
A huge or oddly built message can be cut sooner, with the same warning.
Some senders put everything in the HTML and leave the plain text nearly empty, so look at `htmlText` too when `text` is missing something.
Links, pictures and hidden parts of the HTML are left out.
The HTML itself is never sent.

## Attachments

`GET` the `url` to get the bytes.
Files are not inside the JSON because they can be large: Google lets [some plans receive mail of up to 70 MB](https://support.google.com/a/answer/1366776).

- The link needs no sign-in, so anyone who has it can use it. Don't log it or show it.
- It works for 7 days. If you need the file for longer, save a copy. A repeated delivery brings a new link.
- Check size and hash. `downloadAttachment` does both, and refuses files over 50 MB unless you set `maxBytes`. A Worker has 128 MB of memory, so set it lower if you can.
- The answer always has the type `application/octet-stream`. Use `type` and `name` with care; both come from the sender.
- `404` means the message was deleted or the link is wrong, `410` that the link has ended, and `503` that the mail service can't be reached right now.

**If your app is a Cloudflare Worker on the same domain as the sender,** add `"global_fetch_strictly_public"` to its `compatibility_flags`.
Without it, Cloudflare [blocks one Worker from calling another](https://developers.cloudflare.com/workers/observability/errors/) on the same domain, and downloads fail.

## Fixtures

Each file in `contract/fixtures` has the `headers`, the exact `body` as a string, the `secret`, and `signedAt`.

| File | Shows |
| --- | --- |
| `invoice-with-pdf.json` | A verified sender and a PDF, which is in `files/invoice-1042.pdf` |
| `forged-sender.json` | The same supplier's address, but DKIM and DMARC failed |
| `order-in-html-table.json` | An order that exists only as an HTML table |
| `website-lead.json` | A contact form, with the customer in `replyTo` |

The signatures are from a fixed moment, so pass that moment to the checker:

```ts
import fixture from './fixtures/invoice-with-pdf.json';

const request = new Request('https://app.example.com/email', { method: 'POST', headers: fixture.headers, body: fixture.body });
const event = await readEmailEvent(request, fixture.secret, Date.parse(fixture.signedAt));
```

The attachment link in the fixture leads nowhere.
Give `downloadAttachment` a `fetcher` that returns the PDF from `files/`.

The secret in the fixtures is public.
Never use it for a real app.

## Changes

| Version | Change |
| --- | --- |
| 1.0 | First version |
