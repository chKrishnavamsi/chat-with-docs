import nodemailer from 'nodemailer';
import type { Config } from '../config.js';

export type Mail = { to: string; subject: string; text: string };
export type Mailer = { send(mail: Mail): Promise<void> };
export type Smtp = NonNullable<Config['smtp']>;

/** Port 465 is TLS from the first byte; every other port must upgrade with STARTTLS or nothing is sent. */
export function smtpOptions({ host, port, user, pass }: Smtp) {
  const secure = port === 465;
  return {
    host,
    port,
    secure,
    requireTLS: !secure,
    auth: { user, pass },
    // A mail server that does not answer must not hold a sign-up open for minutes.
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  };
}

export function smtpMailer(smtp: Smtp): Mailer {
  const transport = nodemailer.createTransport(smtpOptions(smtp));
  return {
    async send({ to, subject, text }) {
      // An address object, so that the address is never read as a list.
      await transport.sendMail({ from: smtp.from, to: { name: '', address: to }, subject, text });
    },
  };
}
