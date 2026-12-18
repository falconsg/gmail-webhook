/**
 * A tiny receiving app. It shows everything an app has to do with a delivery:
 * check the signature, ignore repeats, look at who sent it, fetch the files.
 */
import { downloadAttachment, type EmailEvent, IntakeError, readEmailEvent } from '../contract/email-intake';

export class Receiver {
  readonly seen = new Set<string>();
  /** Per route: answer the next deliveries with this status, first one first. */
  readonly failures: Record<string, number[]> = {};

  constructor(
    private readonly secrets: Record<string, string>,
    private readonly say: (line: string) => void,
  ) {}

  /** Each route posts to its own path, e.g. /invoices, with its own secret. */
  readonly handle = async (request: Request): Promise<Response> => {
    const route = new URL(request.url).pathname.slice(1);
    let event: EmailEvent;
    try {
      event = await readEmailEvent(request, this.secrets[route]);
    } catch (error) {
      if (!(error instanceof IntakeError)) throw error;
      this.say(`Refused: ${error.message}`);
      return new Response(error.message, { status: error.status });
    }
    const failure = this.failures[route]?.shift();
    if (failure) {
      this.say(`${route}: answered ${failure} to "${event.message.subject}"`);
      return new Response(null, { status: failure });
    }
    if (this.seen.has(event.id)) {
      this.say(`${route}: already have "${event.message.subject}", nothing to do`);
      return new Response(null, { status: 200 });
    }
    await this.show(event);
    this.seen.add(event.id); // only after the work is done, so a crash means another try
    return new Response(null, { status: 204 });
  };

  private async show({ route, message }: EmailEvent): Promise<void> {
    const { spf, dkim, dmarc, senderVerified } = message.authentication;
    this.say(`${route}: "${message.subject}" from ${message.from?.address ?? 'an unclear sender'}`);
    this.say(`  SPF ${spf?.result}, DKIM ${dkim.map((d) => d.result).join(' and ')}, DMARC ${dmarc?.result}: ${senderVerified ? 'sender verified' : 'SENDER NOT VERIFIED'}`);
    for (const line of message.text.split('\n').filter(Boolean).slice(0, 5)) this.say(`  > ${line}`);
    for (const attachment of message.attachments) {
      const bytes = await downloadAttachment(attachment);
      this.say(`  ${attachment.name}: ${bytes.length} bytes, SHA-256 ${attachment.sha256.slice(0, 12)}... matches`);
    }
  }
}
