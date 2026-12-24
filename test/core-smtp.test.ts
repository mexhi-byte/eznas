import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { compose, problemWith, send, validAddress } from "../server/smtp.js";

/**
 * The console's own mail client, against a mail server that does what the
 * test says and writes down what it was told.
 */

interface Fake {
  server: Server;
  port: number;
  lines: string[];
  message: string;
}

function fakeSmtp(opts: { ehlo?: string[]; refuse?: RegExp } = {}): Promise<Fake> {
  const fake: Fake = { server: createServer(), port: 0, lines: [], message: "" };
  fake.server.on("connection", (socket: Socket) => {
    socket.setEncoding("utf8");
    socket.write("220 fake ESMTP\r\n");
    let buffer = "";
    let inData = false;
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf("\r\n")) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            socket.write("250 queued\r\n");
          } else fake.message += `${line}\n`;
          continue;
        }
        fake.lines.push(line);
        if (opts.refuse?.test(line)) socket.write("550 no thank you\r\n");
        else if (/^EHLO/.test(line)) {
          const ext = opts.ehlo ?? ["AUTH PLAIN LOGIN"];
          socket.write(
            ["250-fake", ...ext.map((e, i) => `250${i === ext.length - 1 ? " " : "-"}${e}`)].join("\r\n") + "\r\n",
          );
        } else if (/^DATA/.test(line)) {
          inData = true;
          socket.write("354 go on\r\n");
        } else if (/^QUIT/.test(line)) socket.end("221 bye\r\n");
        else if (/^AUTH/.test(line)) socket.write("235 welcome\r\n");
        else socket.write("250 ok\r\n");
      }
    });
    socket.on("error", () => undefined);
  });
  return new Promise((resolve) =>
    fake.server.listen(0, "127.0.0.1", () => {
      fake.port = (fake.server.address() as { port: number }).port;
      resolve(fake);
    }),
  );
}

let fake: Fake | null = null;
afterEach(() => fake?.server.close());

const cfg = (port: number) => ({ host: "127.0.0.1", port, security: "none" as const, from: "nas@example.com" });

describe("sending a mail", () => {
  it("hands the server the envelope and the message", async () => {
    fake = await fakeSmtp();
    await send(cfg(fake.port), {
      to: ["me@example.com", "you@example.com"],
      subject: "Attic is not answering",
      text: "Line one\n.\n..two dots\nLast line",
    });
    expect(fake.lines).toContain("MAIL FROM:<nas@example.com>");
    expect(fake.lines).toContain("RCPT TO:<me@example.com>");
    expect(fake.lines).toContain("RCPT TO:<you@example.com>");
    expect(fake.message).toMatch(/^Subject: Attic is not answering$/m);
    // The body travels as base64, so a line that is only a dot cannot end it.
    const body = fake.message.split("\n\n")[1].replace(/\n/g, "");
    expect(Buffer.from(body, "base64").toString()).toBe("Line one\r\n.\r\n..two dots\r\nLast line");
  });

  it("encodes a subject that is not ASCII instead of sending it raw", () => {
    const text = compose(
      { from: "nas@example.com", host: "x" },
      { to: ["a@b.co"], subject: "Disku është plot ✓", text: "x" },
    );
    const subject = /^Subject: (.*)$/m.exec(text)![1];
    expect(subject).toMatch(/^=\?UTF-8\?B\?/);
    // eslint-disable-next-line no-control-regex
    expect(text.split("\r\n\r\n")[0]).toMatch(/^[\x00-\x7f]*$/);
  });

  it("cannot be made to add a header through the subject", () => {
    const text = compose(
      { from: "nas@example.com", host: "x" },
      { to: ["a@b.co"], subject: "Hi\r\nBcc: evil@example.com", text: "x" },
    );
    expect(text).not.toMatch(/^Bcc:/m);
  });

  it("says what the server said when a recipient is refused", async () => {
    fake = await fakeSmtp({ refuse: /^RCPT/ });
    await expect(send(cfg(fake.port), { to: ["me@example.com"], subject: "s", text: "t" })).rejects.toThrow(
      /refused the recipient me@example.com.*no thank you/,
    );
  });

  it("will not carry on in the clear when STARTTLS was asked for and is not offered", async () => {
    fake = await fakeSmtp({ ehlo: ["SIZE 1000"] });
    await expect(
      send({ ...cfg(fake.port), security: "starttls" }, { to: ["me@example.com"], subject: "s", text: "t" }),
    ).rejects.toThrow(/does not offer STARTTLS/);
    expect(fake.lines.some((l) => /^MAIL/.test(l))).toBe(false);
  });

  it("refuses an address that could end the command it is put in", async () => {
    expect(validAddress("me@example.com")).toBe(true);
    expect(validAddress("me@example.com>\r\nRCPT TO:<x@y.z")).toBe(false);
    expect(validAddress("me@example")).toBe(false);
    await expect(send(cfg(1), { to: ["a b@example.com"], subject: "s", text: "t" })).rejects.toThrow(
      /does not look like/,
    );
  });

  it("names what is wrong with a configuration", () => {
    expect(problemWith({ host: "", port: 25, security: "none", from: "a@b.co" })).toMatch(/mail server's name/);
    expect(problemWith({ host: "h", port: 0, security: "none", from: "a@b.co" })).toMatch(/port/);
    expect(problemWith({ host: "h", port: 25, security: "none", from: "nope" })).toMatch(/From address/);
    expect(problemWith({ host: "h", port: 25, security: "none", from: "a@b.co", user: "u" })).toMatch(/in the clear/);
    expect(problemWith({ host: "h", port: 587, security: "starttls", from: "a@b.co", user: "u" })).toBeNull();
  });

  it("says so when nothing is listening", async () => {
    await expect(send(cfg(1), { to: ["me@example.com"], subject: "s", text: "t" })).rejects.toThrow(/Could not reach/);
  });
});
