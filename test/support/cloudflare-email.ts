// The part of `cloudflare:email` the Worker uses: a message to hand to a send_email binding. Tests read
// what was sent from the fake binding (see usage.test.ts).

export class EmailMessage {
  readonly from: string;
  readonly to: string;
  readonly raw: string;
  constructor(from: string, to: string, raw: string) {
    this.from = from;
    this.to = to;
    this.raw = raw;
  }
}
