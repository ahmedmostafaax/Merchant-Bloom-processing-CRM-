import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';

/**
 * Email interface.
 *
 *   send({ to, subject, text }) -> { sent: boolean, reason?: string, message_id?: string }
 *
 * send() never throws: a notification that cannot go out must not fail the request that triggered it.
 *
 * Selecting one: EMAIL_DRIVER=noop (default) or smtp. The smtp driver is inert without SMTP_HOST and
 * SMTP_FROM: configured() is false and send() reports "not configured" without opening a socket.
 *
 * Environment for smtp: SMTP_HOST, SMTP_PORT (default 587), SMTP_SECURE ('true' for implicit TLS on
 * 465), SMTP_USER, SMTP_PASSWORD, SMTP_FROM.
 */
export function getMailer(env = process.env) {
  const driver = String(env.EMAIL_DRIVER || 'noop').trim().toLowerCase();
  if (driver === 'noop') return noopMailer();
  if (driver === 'smtp') return smtpMailer(env);
  throw new Error(`EMAIL_DRIVER "${driver}" is not implemented. Supported: noop, smtp.`);
}

export function noopMailer() {
  return {
    name: 'noop',
    configured: () => false,
    async send() {
      return { sent: false, reason: 'no email transport configured' };
    },
  };
}

/**
 * A small SMTP client: greeting, EHLO, AUTH PLAIN when a user is set, one message, QUIT.
 *
 * Two modes, both explicit: implicit TLS (SMTP_SECURE=true, port 465) or a plain connection (587/25)
 * for a relay reached over a trusted network. The STARTTLS upgrade is deliberately not implemented -
 * half an upgrade path is worse than none - so a server that only offers 587+STARTTLS needs the
 * implicit-TLS port or a relay that terminates TLS itself. A real provider is a better answer than a
 * hand-written client; this is the documented fallback, not the default.
 */
export function smtpMailer(env = process.env, deps = {}) {
  const host = String(env.SMTP_HOST || '').trim();
  const secure = env.SMTP_SECURE === 'true';
  const port = Number(env.SMTP_PORT || (secure ? 465 : 587));
  const user = String(env.SMTP_USER || '').trim();
  const password = String(env.SMTP_PASSWORD || '');
  const from = String(env.SMTP_FROM || '').trim() || user;
  const connect = deps.connect || ((opts) => (opts.secure ? tls.connect(opts) : net.connect(opts)));
  const timeoutMs = Number(env.SMTP_TIMEOUT_MS || 15000);
  const configured = Boolean(host && from);

  function session() {
    const socket = connect({ host, port, secure, servername: host });
    let buffer = '';
    const waiters = [];
    let failure = null;

    const settle = () => {
      while (waiters.length) {
        const match = buffer.match(/^(?:\d{3}[ -][^\n]*\n)+/);
        if (!match) return;
        const text = match[0];
        buffer = buffer.slice(text.length);
        waiters.shift().resolve({ code: Number(text.slice(0, 3)), text });
      }
    };

    socket.setEncoding('utf8');
    socket.setTimeout(timeoutMs, () => { failure = new Error('SMTP timeout'); socket.destroy(); });
    socket.on('data', (chunk) => { buffer += chunk; settle(); });
    socket.on('error', (err) => {
      failure = err;
      while (waiters.length) waiters.shift().reject(err);
    });
    socket.on('close', () => {
      failure = failure || new Error('SMTP connection closed');
      while (waiters.length) waiters.shift().reject(failure);
    });

    return {
      socket,
      read() {
        if (failure) return Promise.reject(failure);
        return new Promise((resolve, reject) => { waiters.push({ resolve, reject }); settle(); });
      },
      write(line) { socket.write(`${line}\r\n`); },
    };
  }

  return {
    name: 'smtp',
    configured: () => configured,
    async send({ to, subject, text }) {
      if (!configured) return { sent: false, reason: 'no email transport configured' };
      if (!to) return { sent: false, reason: 'no recipient' };
      let s = null;
      try {
        s = session();
        const greeting = await s.read();
        if (greeting.code !== 220) throw new Error(`SMTP greeting ${greeting.code}`);

        s.write('EHLO merchant-bloom');
        const ehlo = await s.read();
        if (ehlo.code !== 250) throw new Error(`SMTP EHLO ${ehlo.code}`);

        if (user) {
          const token = Buffer.from(`\u0000${user}\u0000${password}`, 'utf8').toString('base64');
          s.write(`AUTH PLAIN ${token}`);
          const auth = await s.read();
          if (auth.code !== 235) throw new Error(`SMTP AUTH ${auth.code}`);
        }

        s.write(`MAIL FROM:<${from}>`);
        const mail = await s.read();
        if (mail.code !== 250) throw new Error(`SMTP MAIL FROM ${mail.code}`);

        s.write(`RCPT TO:<${to}>`);
        const rcpt = await s.read();
        if (rcpt.code !== 250 && rcpt.code !== 251) throw new Error(`SMTP RCPT TO ${rcpt.code}`);

        s.write('DATA');
        const data = await s.read();
        if (data.code !== 354) throw new Error(`SMTP DATA ${data.code}`);

        const messageId = `<${crypto.randomUUID()}@merchant-bloom>`;
        const body = [
          `From: ${from}`,
          `To: ${to}`,
          `Subject: ${subject || '(no subject)'}`,
          `Date: ${new Date().toUTCString()}`,
          `Message-ID: ${messageId}`,
          'MIME-Version: 1.0',
          'Content-Type: text/plain; charset=utf-8',
          '',
          // Dot-stuffing: a line that is a single dot would end the DATA block early.
          String(text || '').split('\n').map((l) => (l.startsWith('.') ? `.${l}` : l)).join('\r\n'),
          '',
          '.',
        ].join('\r\n');
        // The terminating dot is a line of its own, so the block has to end with CRLF.
        s.socket.write(`${body}\r\n`);
        const accepted = await s.read();
        if (accepted.code !== 250) throw new Error(`SMTP message rejected ${accepted.code}`);
        s.write('QUIT');
        await s.read().catch(() => {});
        s.socket.end();
        return { sent: true, message_id: messageId };
      } catch (err) {
        try { s?.socket?.destroy(); } catch { /* already gone */ }
        return { sent: false, reason: err.message };
      }
    },
  };
}

export const mailer = getMailer();
