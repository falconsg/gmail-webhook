# Gmail webhook

A Gmail webhook for businesses on Google Workspace.
It watches a label in a mailbox and hands each new message to the app that should deal with it: an invoice to the bookkeeping app, an order to the shop, a request to the sales app.

Each message arrives as clean data: who sent it, the text, the files, and whether the sender is who they claim to be.
It does not interpret mail and does not use AI.

Made by Falcon Software Group ([falconsg.com](https://falconsg.com)).
Not affiliated with Google.
All names and messages in this repository are made up.

## When this makes sense

Google has its own tool for this, [Workspace Studio](https://support.google.com/workspace-studio/answer/16521900).
It can start when mail gets a label and [send a web request](https://workspaceupdates.googleblog.com/2026/12/more-control-over-workspace-studio-flows-with-per-step-approvals-custom-Gmail-label-triggers-and-webhook-headers.html), with nothing to host.
**If you need a simple notification and can live with a missed one, start there.**

This project is for mail that must not get lost or be faked, such as invoices and orders:

- A failed delivery is tried again for most of a day, then shown to a person. Google's pages don't say what happens to a failed web request.
- The receiving app can prove that a delivery is real, and gets the results of Google's sender checks.
- Files come with their size and a fingerprint, so the app knows it has the right bytes.

If the mail can go to a new address instead of an existing mailbox, [Cloudflare Email Workers](https://developers.cloudflare.com/email-routing/email-workers/) can receive it directly, with no access to Gmail at all.

## Try it in one minute

No Google account, keys or cloud account needed.
It runs the real server code against a simulated Gmail on your computer.
Needs Node 22.19 or newer.

```bash
git clone https://github.com/falconsg/gmail-webhook.git
cd gmail-webhook
npm install
npm run demo        # a walkthrough in the terminal
npm run demo:web    # the messages page, at http://localhost:8788/messages
```

![The messages page, with one message that could not be delivered](docs/messages.png)

## What it can and can't do

| It can | It can't |
| --- | --- |
| Read mail in one mailbox | Send, answer or delete mail |
| Deliver each label to its own app | Decide what a message means |
| Swap the label after delivery, if you allow it | Watch a whole company's mailboxes |
| Pass on files up to Gmail's own size limit | Keep a copy of your mail |

## What happens to a message

```mermaid
flowchart LR
  A[Message gets the label] --> B[Found within a minute]
  B --> C[Read, checked, signed]
  C --> D[Sent to the app]
  D -->|accepted| E[Done, label swapped if allowed]
  D -->|failed| F[Tried again up to 6 times]
  F -->|accepted| E
  F -->|still failing| G[Waits for a person]
  G -->|Send again| C
```

1. A Gmail filter puts a label on the message, or a person does.
2. Every minute the server asks Gmail what is new with that label.
3. It reads the message, turns it into [the agreed format](CONTRACT.md), and sends it to the app.
4. If the app doesn't accept it, the server tries again after 1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours and 12 hours.
5. After that the message is parked on the messages page, where a person can send it again or drop it.

**Nothing is lost quietly.**
Each label has a bookmark in Gmail's change history, and the bookmark only moves once new messages are safely in the queue.
Gmail keeps that history for about a week, sometimes less.
If the bookmark is too old, the server lists the label from scratch and picks up everything it has not seen before.
Mail in Spam or Trash is not delivered, and the page says so. If someone takes it out again, it is.

**Repeats are possible, and recognizable.**
If an app accepts a message but its answer gets lost, the message is sent again with the same id.
The app ignores an id it already has.

## Why it checks every minute

Gmail can also push a notice when mail arrives, through a separate Google service called Pub/Sub.
That saves up to a minute.
But it needs more setup, has to be renewed at least every 7 days, and [Google says notices can be late or dropped](https://developers.google.com/workspace/gmail/api/guides/push), so a regular check is needed anyway.
Checking every minute is one moving part instead of three, and uses a tiny share of Gmail's limits.

## For apps that receive mail

[CONTRACT.md](CONTRACT.md) describes what is sent, currently version **1.0**.
Copy [contract/email-intake.ts](contract/email-intake.ts) into your app to check deliveries, and [contract/fixtures](contract/fixtures) into your tests.
The format has nothing Gmail-specific in it, so another mail service could send the same thing.

## Security

- **Gmail access is read-only by default.** Swapping labels needs a wider permission, which also allows sending mail. Google has nothing in between, so the server asks for it only if you set `moveTo`.
- **Google's permission covers the whole mailbox**, not one label. Use a mailbox made for this, such as `invoices@`.
- Google tokens are encrypted (AES-256-GCM) before they are stored.
- **No message text or file is stored.** Mail is read from Gmail for each attempt. The sender and subject are kept for the messages page and removed 30 days after delivery.
- Every delivery is signed, with a separate secret for each app, and carries a time so an old one can't be replayed.
- Sender checks (SPF, DKIM, DMARC) are read only from the topmost results header, and only if it names Google's server. A sender can add a fake one, but Google's is added above it. Anything odd in it counts as not verified.
- HTML is never passed on, only its text.
- File links work without signing in, like a shared link. They can't be guessed, name one file, and end after 7 days.
- People sign in to the messages page with Google, and only those on your list get in. The page runs no scripts.

**One thing to know:** a verified sender is still someone who can write anything.
Receiving apps must treat the text and files as information, never as instructions.

## Limits

- **Tested only against a simulated Gmail, not yet with a real mailbox.** The simulation follows Google's published reference. The built server also ran in Cloudflare's own runtime on a computer, with a 30 MB file, but has not been deployed. That local runtime does not enforce Cloudflare's limits on memory and computing time.
- Not confirmed in Google's documentation: the name `mx.google.com` in the results header, that Gmail returns headers in their original order, and whether mail sent inside your own organization carries results at all. **If Google adds no results to a message, a fake header written by its sender would be believed.** [SETUP.md](SETUP.md) has checks for this. Do them before an app relies on the sender being verified.
- Made for Google Workspace. Personal @gmail.com accounts should work too, with drawbacks explained in [SETUP.md](SETUP.md), but this is untested.
- One mailbox per installation, and one app per label.
- It sends no alerts. Someone has to look at the messages page now and then.
- Labels added to a whole conversation in Gmail don't carry over to later replies. A filter does that.
- A message forwarded as an attachment counts as one file. Gmail may list it without its contents; then the app gets a warning instead.
- Very long text is cut, and the app gets a warning. If Gmail sends more than about 7 MB of text in one answer, the message can't be read, and it is parked after the last attempt. Files don't count.

## How it's built

TypeScript on Cloudflare Workers.
A Durable Object with SQLite holds the encrypted tokens and the queue.
Two small libraries do the parsing: `postal-mime` for addresses, `htmlparser2` for HTML.

| Path | Purpose |
| --- | --- |
| `contract/` | What receiving apps copy: the checker, the types and the fixtures |
| `src/intake/` | Find new messages, deliver, retry, file links |
| `src/email/` | Turn a Gmail message into the agreed format |
| `src/google/` | Sign-in, tokens and the Gmail calls |
| `src/store/` | The queue, with the steps that must happen at once |
| `src/web/` | Sign-in and the messages page |
| `demo/` | The simulated Gmail, the walkthrough and a tiny receiving app |

```bash
npm run check      # types, unit tests, and one full run in Cloudflare's runtime
npm run fixtures   # rebuild contract/fixtures after a change to the format
```

## Use it with a real mailbox

[SETUP.md](SETUP.md) has the steps.

## License

[Apache 2.0](LICENSE)
