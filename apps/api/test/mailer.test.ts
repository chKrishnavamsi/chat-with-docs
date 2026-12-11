// Settings for email verification, and the promise that SMTP credentials never travel unencrypted.
import { once } from 'node:events';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { describe, expect, test } from 'vitest';
import { smtpMailer, smtpOptions } from '../src/auth/mailer.js';
import { loadConfig, withoutSmtp } from '../src/config.js';

const FULL = { SMTP_HOST: 'smtp.example.test', SMTP_USER: 'app@example.test', SMTP_PASS: 'not-a-real-pass' };

describe('SMTP settings', () => {
  test('verification is off by default, and empty values count as unset', () => {
    expect(loadConfig({}).smtp).toBeNull();
    expect(loadConfig({ SMTP_HOST: '', SMTP_PORT: '', SMTP_USER: '', SMTP_PASS: '', SMTP_FROM: '' }).smtp).toBeNull();
  });

  test('the port defaults to 587 and the sender to the user', () => {
    expect(loadConfig(FULL).smtp).toEqual({
      host: 'smtp.example.test',
      port: 587,
      user: 'app@example.test',
      pass: 'not-a-real-pass',
      from: 'app@example.test',
    });
    expect(loadConfig({ ...FULL, SMTP_PORT: '465', SMTP_FROM: 'no-reply@example.test' }).smtp).toMatchObject({
      port: 465,
      from: 'no-reply@example.test',
    });
  });

  test.each([
    [{ SMTP_HOST: 'smtp.example.test' }, /SMTP_USER.*SMTP_PASS/],
    [{ ...FULL, SMTP_PASS: '' }, /SMTP_PASS/],
    [{ ...FULL, SMTP_HOST: '' }, /SMTP_HOST/],
    [{ SMTP_PASS: 'not-a-real-pass' }, /SMTP_HOST.*SMTP_USER/],
    [{ SMTP_PORT: '465' }, /SMTP_HOST/],
    [{ SMTP_FROM: 'a@example.test' }, /SMTP_HOST/],
    [{ ...FULL, SMTP_USER: 'apikey' }, /SMTP_FROM/],
    [{ ...FULL, SMTP_PORT: 'abc' }, /SMTP_PORT/],
  ])('a partly filled setup %j stops the start', (env, message) => {
    expect(() => loadConfig(env)).toThrow(message);
  });

  test('the error never repeats a value', () => {
    expect(() => loadConfig({ SMTP_PASS: 'not-a-real-pass', SMTP_USER: 'app@example.test' })).toThrow(
      expect.objectContaining({ message: expect.not.stringMatching(/not-a-real-pass|app@example/) }),
    );
  });

  test('the daily mail cap has a default and can be changed', () => {
    expect(loadConfig({}).maxMailsPerDay).toBe(200);
    expect(loadConfig({ MAX_MAILS_PER_DAY: '5' }).maxMailsPerDay).toBe(5);
  });

  test('withoutSmtp drops every SMTP setting, for scripts that sign up on their own', () => {
    const env = withoutSmtp({ ...FULL, SMTP_PORT: '465', SMTP_FROM: 'a@example.test', PORT: '1' });
    expect(env).toEqual({ PORT: '1' });
  });
});

describe('the SMTP connection', () => {
  const smtp = loadConfig(FULL).smtp!;

  test('port 587 must upgrade with STARTTLS and 465 is TLS from the start', () => {
    expect(smtpOptions(smtp)).toMatchObject({ port: 587, secure: false, requireTLS: true });
    expect(smtpOptions({ ...smtp, port: 465 })).toMatchObject({ port: 465, secure: true });
  });

  test('a server without STARTTLS is never given the credentials or the mail', async () => {
    const heard: string[] = [];
    const sockets: Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
      socket.write('220 test\r\n');
      socket.on('data', (data) => {
        const line = data.toString();
        heard.push(line);
        if (/^EHLO/i.test(line)) socket.write('250-test\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (/^STARTTLS/i.test(line)) socket.write('502 not supported\r\n');
        else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      });
      socket.on('error', () => {});
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    const mailer = smtpMailer({ ...smtp, host: '127.0.0.1', port });
    await expect(mailer.send({ to: 'b@example.test', subject: 's', text: 't' })).rejects.toThrow();
    for (const socket of sockets) socket.destroy();
    server.close();
    expect(heard.join('')).toMatch(/EHLO/);
    expect(heard.join('')).not.toMatch(/AUTH|MAIL FROM|not-a-real-pass/);
  });
});
