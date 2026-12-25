// Sending replies (SUP-5, option a [provisional]): support has its own port for it, because a reply is a
// person's message in a conversation and its text and recipient live here. The worker calls it.
//
// An adapter sends a message once per key, however often it is asked. Its answer is one of three:
//
//   accepted   the provider took it
//   refused    a definite no (the address does not exist): it is not tried again
//   unknown    no answer: it is asked again with the same key

export interface OutgoingMail {
  to: string;
  /** Where the customer's answer comes back to, or undefined when the merchant has no mailbox. */
  replyTo: string | undefined;
  subject: string;
  text: string;
  /** Without angle brackets. */
  messageID: string;
}

export type SendResult = { kind: "accepted"; id: string } | { kind: "refused"; code: string } | { kind: "unknown"; reason: string };

export interface MessageProvider {
  readonly name: string;
  /** Records messages without sending them: a delivery then ends as `simulated`, never as `sent`. */
  readonly simulated: boolean;
  send(mail: OutgoingMail, key: string): Promise<SendResult>;
}

/** Sends nothing. The delivery's row is the record; the text is not kept or logged a second time. */
export class SandboxProvider implements MessageProvider {
  readonly name = "sandbox";
  readonly simulated = true;

  send(_: OutgoingMail, key: string): Promise<SendResult> {
    return Promise.resolve({ kind: "accepted", id: `sandbox-${key}` });
  }
}
