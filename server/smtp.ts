import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { hostname } from "node:os";
import { randomBytes } from "node:crypto";

/**
 * Sending mail without a NAS.
 *
 * Every mail this console sent went through a TrueNAS box's own mail
 * settings — which is fine until the news is "the NAS is not answering", and
 * the only NAS there is is the one that is not answering. With its own SMTP
 * settings the console can say so while it is still true.
 *
 * Written here rather than pulled in, for the same reason as TOTP: it is one
 * short conversation over a socket, and the thing that holds a mail password
 * is a poor place to inherit a supply chain. It does exactly what a
 * notification needs — one plain-text message, to a few people — and nothing
 * else: no attachments, no HTML, no pooling.
 */

export type SmtpSecurity = "tls" | "starttls" | "none";

export interface SmtpConfig {
  host: string;
  port: number;
  /** `tls`: encrypted from the first byte (465). `starttls`: upgraded after greeting (587). */
  security: SmtpSecurity;
  user?: string;
  password?: string;
  from: string;
}

export interface Mail {
  to: string[];
  subject: string;
  text: string;
}

const ADDRESS = /^[^\s<>@,;:"]+@[^\s<>@,;:"]+\.[^\s<>@,;:"]+$/;

/** A bare address — nothing that could end a header line or an SMTP command. */
export const validAddress = (value: string): boolean => value.length <= 254 && ADDRESS.test(value);

/** What is wrong with a configuration, in a sentence, or null. */
export function problemWith(cfg: Partial<SmtpConfig>): string | null {
  // eslint-disable-next-line no-control-regex
  if (!cfg.host?.trim() || /[\s\x00-\x1f]/.test(cfg.host))
    return "This needs the mail server's name, such as smtp.example.com.";
  if (!Number.isInteger(cfg.port) || cfg.port! < 1 || cfg.port! > 65535) return "The port is a number from 1 to 65535.";
  if (!["tls", "starttls", "none"].includes(String(cfg.security))) return "Choose TLS, STARTTLS or none.";
  if (!cfg.from || !validAddress(cfg.from)) return "The From address does not look like an e-mail address.";
  // eslint-disable-next-line no-control-regex
  if (cfg.user && /[\x00-\x1f]/.test(cfg.user)) return "The username has a character in it that cannot be sent.";
  if (cfg.security === "none" && cfg.user) {
    return "Signing in to a mail server without encryption would send the password in the clear. Use TLS or STARTTLS.";
  }
  return null;
}

/** Subjects are headers, and headers are ASCII: anything else goes as an encoded word. */
function encodeHeader(value: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = value.replace(/[\r\n\x00-\x1f]+/g, " ").trim();
  if (/^[\x20-\x7e]*$/.test(flat)) return flat.slice(0, 900);
  const out: string[] = [];
  const bytes = Buffer.from(flat, "utf8");
  // 45 bytes is 60 base64 characters: inside the 75 an encoded word may be.
  for (let i = 0; i < bytes.length;) {
    let end = Math.min(bytes.length, i + 45);
    // Not through the middle of a character.
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    out.push(`=?UTF-8?B?${bytes.subarray(i, end).toString("base64")}?=`);
    i = end;
  }
  return out.join("\r\n ");
}

/** The message as it goes down the wire, before dot-stuffing. */
export function compose(cfg: Pick<SmtpConfig, "from" | "host">, mail: Mail, now = new Date()): string {
  const body = Buffer.from(mail.text.replace(/\r?\n/g, "\r\n"), "utf8")
    .toString("base64")
    .replace(/.{1,76}/g, "$&\r\n");
  const domain = cfg.from.split("@")[1] ?? cfg.host;
  return [
    `From: EzNAS <${cfg.from}>`,
    `To: ${mail.to.join(", ")}`,
    `Subject: ${encodeHeader(mail.subject)}`,
    `Date: ${now.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${randomBytes(12).toString("hex")}@${domain}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "Auto-Submitted: auto-generated",
    "",
    body,
  ].join("\r\n");
}

/** One reply from the server: its code and everything it said. */
interface Reply {
  code: number;
  lines: string[];
}

class Conversation {
  private buffer = "";
  private waiting: { resolve: (r: Reply) => void; reject: (e: Error) => void } | null = null;
  private failure: Error | null = null;
  private lines: string[] = [];

  constructor(private socket: Socket | TLSSocket) {
    this.attach(socket);
  }

  private attach(socket: Socket | TLSSocket): void {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.feed(chunk));
    socket.on("error", (e) => this.fail(e));
    socket.on("close", () => this.fail(new Error("the mail server closed the connection")));
    socket.on("timeout", () => {
      this.fail(new Error("the mail server stopped answering"));
      socket.destroy();
    });
  }

  private fail(e: Error): void {
    this.failure ??= e;
    const w = this.waiting;
    this.waiting = null;
    w?.reject(this.failure);
  }

  private feed(chunk: string): void {
    this.buffer += chunk;
    // A server that never ends a line is not one to keep listening to.
    if (this.buffer.length > 64 * 1024) {
      this.fail(new Error("the mail server sent more than this can read"));
      this.socket.destroy();
      return;
    }
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, nl).replace(/\r$/, "");
      this.buffer = this.buffer.slice(nl + 1);
      this.lines.push(line);
      // "250-…" continues; "250 …" (or a bare code) is the last line.
      if (/^\d{3}(?: |$)/.test(line)) {
        const reply = { code: Number(line.slice(0, 3)), lines: this.lines };
        this.lines = [];
        const w = this.waiting;
        this.waiting = null;
        w?.resolve(reply);
      }
    }
  }

  read(): Promise<Reply> {
    return new Promise((resolve, reject) => {
      if (this.failure) return reject(this.failure);
      this.waiting = { resolve, reject };
    });
  }

  async send(line: string, expect: number[], what: string, hide = false): Promise<Reply> {
    this.socket.write(`${line}\r\n`);
    const reply = await this.read();
    if (!expect.includes(reply.code)) {
      const said = reply.lines.join(" ").slice(0, 200);
      throw new Error(`The mail server refused ${what}: ${hide ? String(reply.code) : said}`);
    }
    return reply;
  }

  /** Swap the socket for its encrypted self after STARTTLS. */
  upgrade(host: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const plain = this.socket;
      plain.removeAllListeners("data");
      plain.removeAllListeners("close");
      plain.removeAllListeners("error");
      plain.removeAllListeners("timeout");
      // Anything already read was sent before the handshake and cannot be
      // trusted to have come from the server.
      this.buffer = "";
      this.lines = [];
      const secure = tlsConnect({ socket: plain, servername: host }, () => {
        this.socket = secure;
        this.attach(secure);
        resolve();
      });
      secure.setTimeout(timeoutMs);
      secure.once("error", reject);
    });
  }

  end(): void {
    this.socket.destroy();
  }
}

function open(cfg: SmtpConfig, timeoutMs: number): Promise<Socket | TLSSocket> {
  return new Promise((resolve, reject) => {
    const onError = (e: Error) => reject(new Error(`Could not reach ${cfg.host}:${cfg.port}: ${e.message}`));
    const socket =
      cfg.security === "tls"
        ? tlsConnect({ host: cfg.host, port: cfg.port, servername: cfg.host }, () => resolve(socket))
        : netConnect({ host: cfg.host, port: cfg.port }, () => resolve(socket));
    socket.setTimeout(timeoutMs);
    socket.once("error", onError);
    socket.once("timeout", () => {
      socket.destroy();
      reject(new Error(`${cfg.host}:${cfg.port} did not answer.`));
    });
  });
}

/**
 * Send one message. Resolves when the server has taken it; throws with the
 * server's own words when it has not.
 */
export async function send(cfg: SmtpConfig, mail: Mail, timeoutMs = 20_000): Promise<void> {
  const problem = problemWith(cfg);
  if (problem) throw new Error(problem);
  const to = mail.to.map((a) => a.trim()).filter(Boolean);
  if (!to.length) throw new Error("There is nobody to send this to.");
  for (const a of to) if (!validAddress(a)) throw new Error(`"${a}" does not look like an e-mail address.`);

  const socket = await open(cfg, timeoutMs);
  const smtp = new Conversation(socket);
  const overall = setTimeout(() => smtp.end(), timeoutMs * 3);
  try {
    const greeting = await smtp.read();
    if (greeting.code !== 220)
      throw new Error(`The mail server is not accepting mail: ${greeting.lines.join(" ").slice(0, 200)}`);

    // A name the server can put in its Received header; it need not resolve.
    const me = hostname().replace(/[^A-Za-z0-9.-]/g, "") || "eznas";
    let hello = await smtp.send(`EHLO ${me}`, [250], "the greeting");

    if (cfg.security === "starttls") {
      if (!hello.lines.some((l) => /STARTTLS/i.test(l))) {
        // Carrying on in the clear is exactly what an attacker stripping the
        // offer wants. The operator asked for encryption; no encryption, no mail.
        throw new Error("The mail server does not offer STARTTLS on this port. Try TLS on 465, or check the port.");
      }
      await smtp.send("STARTTLS", [220], "STARTTLS");
      await smtp.upgrade(cfg.host, timeoutMs);
      hello = await smtp.send(`EHLO ${me}`, [250], "the greeting");
    }

    if (cfg.user) {
      const offered = hello.lines.find((l) => /^250[ -]AUTH\b/i.test(l)) ?? "";
      if (/\bPLAIN\b/i.test(offered) || !/\bLOGIN\b/i.test(offered)) {
        const token = Buffer.from(`\0${cfg.user}\0${cfg.password ?? ""}`, "utf8").toString("base64");
        await smtp.send(`AUTH PLAIN ${token}`, [235], "the username and password", true);
      } else {
        await smtp.send("AUTH LOGIN", [334], "the sign-in");
        await smtp.send(Buffer.from(cfg.user, "utf8").toString("base64"), [334], "the username", true);
        await smtp.send(
          Buffer.from(cfg.password ?? "", "utf8").toString("base64"),
          [235],
          "the username and password",
          true,
        );
      }
    }

    await smtp.send(`MAIL FROM:<${cfg.from}>`, [250], `the sender ${cfg.from}`);
    for (const rcpt of to) await smtp.send(`RCPT TO:<${rcpt}>`, [250, 251], `the recipient ${rcpt}`);
    await smtp.send("DATA", [354], "the message");
    // A line that is only a dot ends the message, so one in the text is doubled.
    const data = compose(cfg, { ...mail, to }).replace(/^\./gm, "..");
    await smtp.send(`${data}\r\n.`, [250], "the message");
    await smtp.send("QUIT", [221, 250], "the goodbye").catch(() => undefined);
  } finally {
    clearTimeout(overall);
    smtp.end();
  }
}
