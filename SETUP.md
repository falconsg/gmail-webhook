# Setup

You need a Google Workspace account with someone who can manage it, a Cloudflare account with a domain, and an app that receives the mail.
The [Workers Paid plan](https://developers.cloudflare.com/workers/platform/limits/) is needed in practice: the Free plan allows only 10 ms of computing time per run.

## 1. Choose a mailbox

Google's permission to read Gmail covers the **whole mailbox**, not one label.
So use a mailbox made for this, such as `invoices@your-company.com`, and not the owner's.
It has to be a real Workspace user, because groups and aliases can't sign in.

In that mailbox:

1. Create a label, for example `Invoices`.
2. Create a filter that applies it to the mail you want. Tick **Never send it to Spam** if losing one would hurt, because mail in Spam is not delivered.

If everything in the mailbox should go to one app, skip this and use `INBOX` as the label.

## 2. Create the Google project

Do this in [Google Cloud](https://console.cloud.google.com), signed in with an account of **the company that owns the mailbox**.

1. Create a project **inside the company's organization**.
2. Turn on the **Gmail API**.
3. Under **Google Auth Platform**, set the audience to **Internal**.
4. Create an OAuth client of type **Web application** with these two redirect addresses. `mail-intake.example.com` stands for the address you choose in step 3.
   - `https://mail-intake.example.com/login/callback`
   - `https://mail-intake.example.com/gmail/callback`

**Why Internal:** reading Gmail is a "restricted" permission.
A public app that uses it has to pass Google's review, and a security assessment if it handles the mail on a server.
[Internal apps are exempt](https://support.google.com/cloud/answer/13464323), and only people in the organization can use them.

If the company limits which apps may use Gmail, an administrator also has to [mark this app as trusted](https://support.google.com/a/answer/7281227).

## 3. Settings

```bash
git clone https://github.com/falconsg/gmail-webhook.git
cd gmail-webhook
npm install
npx wrangler login
```

This needs Node 22.19 or newer.

In `wrangler.jsonc`, uncomment `routes` and put in an address on a domain you have in Cloudflare.
Then fill in `vars`:

| Setting | Value |
| --- | --- |
| `PUBLIC_URL` | The same address, starting with `https://` |
| `MAILBOX` | The mailbox to read. Its main address, not an alias |
| `ADMIN_EMAILS` | Google accounts that may open the messages page, separated by commas. With an Internal audience they must belong to the same organization |
| `ROUTES` | One entry per label, see below |

| In each route | Value |
| --- | --- |
| `name` | A short name, such as `invoices`. The app receives it |
| `label` | The Gmail label. For a label inside another one, write `Parent/Child` |
| `url` | Where the app receives mail |
| `secret` | The **name** of the secret that signs deliveries, such as `INVOICES_SIGNING_SECRET` |
| `moveTo` | Optional. A label that replaces the first one after delivery |

**Leave `moveTo` out unless you need it.**
Without it, the server asks Google for `gmail.readonly`: it can read mail and nothing else.
With it, the server needs `gmail.modify`, the narrowest permission that can change a message's labels.
That one [also allows writing and sending mail](https://developers.google.com/workspace/gmail/api/auth/scopes).
The server never does that, but a stolen token could.
Without `moveTo` nothing is lost: the messages page shows what was delivered.

Choose names carefully.
A route with a new `name` or a different label starts fresh and leaves alone whatever already has the label.
Messages that were still waiting under the old name or label move to **Needs attention**.
After a new label you can send them from there.
After a new name you can't, so let the queue empty before you rename a route.

## 4. Secrets

```bash
npx wrangler deploy
```

```bash
npx wrangler secret put GOOGLE_CLIENT_ID
```

```bash
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

```bash
npx wrangler secret put TOKEN_ENCRYPTION_KEY
```

```bash
npx wrangler secret put INVOICES_SIGNING_SECRET
```

Each command asks for the value.
Make the encryption key with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Make one signing secret per route, and give the same value to the app that receives it:

```bash
node -e "console.log('whsec_' + require('crypto').randomBytes(32).toString('base64'))"
```

To change a signing secret later, set the new one here and in the app.
Deliveries that fail in between are tried again.

## 5. Connect

1. Open your address and sign in with an account from `ADMIN_EMAILS`.
2. Choose **Connect Gmail**. When Google asks, pick the account in `MAILBOX` and allow the access.
3. Wait two minutes. The page should show a recent check for each route. A new schedule can take Cloudflare up to 15 minutes to start. If a route shows a problem instead, fix that first.

Messages that already have the label are left alone.
To deliver an older one, remove its label and add it again.

## 6. Check it with real mail

This repository was tested only against a simulated Gmail, so do these checks before you rely on it.

- [ ] Send a message with a PDF from an outside account. It reaches the app within about a minute, and the file opens.
- [ ] In Gmail, open that message, choose **Show original**, and find the first `Authentication-Results`. It should start with `mx.google.com`, and its results should match what the app received. If the name is different, change `TRUSTED_SERVER` in `src/email/authentication.ts`.
- [ ] Send a message from a colleague in the same company. See whether `senderVerified` is true. Google doesn't document what happens to internal mail.
- [ ] Have your technical person send two messages with a fake header, `Authentication-Results: mx.google.com; dmarc=pass header.from=example.com`, and a From address at `example.com`: one from an outside server and one from a colleague's account. Look at `authentication` in what the app receives. If `dmarc` says `pass` for `example.com`, the fake header was believed, so don't let any app rely on `senderVerified`. Gmail may also refuse the message, which is fine.
- [ ] Put a labelled message in Spam, then mark it as not spam. It is delivered.
- [ ] Give the app a wrong signing secret and send another message. It appears under **Waiting** on the messages page. Correct the secret, and it arrives.
- [ ] If you use `moveTo`, the label changes after delivery.

## When Google ends the connection

The messages page then says so and offers to connect again.
Mail that came in meanwhile is delivered afterwards.
[Google ends access](https://developers.google.com/identity/protocols/oauth2) when, for example:

- someone removes the app's access or an administrator blocks it
- the mailbox's password changes
- the access goes unused for six months

## Personal @gmail.com accounts

It should work, but that is untested, and it isn't made for that:

- The audience can't be Internal, because there is no organization.
- As an External app in **Testing**, [the connection ends every 7 days](https://support.google.com/cloud/answer/15549945) and someone has to connect again.
- As an External app **in production**, that limit goes away. Google shows a warning that the app is not verified, and caps it at 100 users. For anything beyond your own or a few people's use, Google's review applies.

A Workspace account with one extra mailbox is simpler and safer.

## Try changes on your computer

```bash
cp .dev.vars.example .dev.vars
npx wrangler dev
```

`npm run demo:web` is easier for looking at the messages page, because it needs no accounts.
