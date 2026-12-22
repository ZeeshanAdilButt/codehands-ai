export interface MailMessage {
  to: string
  subject: string
  text: string
}

/** Outgoing mail. `configured` is false when no SMTP connection exists; the account service then holds the message for the owner. */
export interface Mailer {
  readonly configured: boolean
  send(m: MailMessage): Promise<void>
}
