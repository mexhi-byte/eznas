import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Server } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPinned, httpBase, requestFor, serverNameFor } from "../server/pinned.js";
import type { Connection } from "../server/store.js";

/**
 * An HTTP request to a NAS with a self-signed certificate — which is every
 * TrueNAS as it ships.
 *
 * The request used to open a connection of its own behind the one that had
 * been checked against the pin, and that second connection asked a
 * certificate authority about a certificate no authority has heard of. Every
 * upload, preview and download failed on a real NAS while passing against a
 * stand-in that speaks no TLS. So this is a real TLS server with a real
 * self-signed certificate, and it counts the connections it is offered.
 */

let dir = "";
let server: Server;
let port = 0;
let fingerprint = "";
let available = true;
let handshakes = 0;
const seen: Array<{ method: string; url: string; auth: string; body: string }> = [];

// DEP0123, "Setting the TLS ServerName to an IP address". Node says it once
// per process — for the console, once per start, in the log of every install
// that names its NAS 192.168.something — so this listens from before the
// first connection any test here makes.
const warnings: string[] = [];
const note = (w: Error & { code?: string }) => warnings.push(w.code ?? w.message);
process.on("warning", note);

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "eznas-request-"));
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        join(dir, "key.pem"),
        "-out",
        join(dir, "cert.pem"),
        "-days",
        "2",
        "-subj",
        "/CN=truenas.local",
      ],
      { stdio: "ignore" },
    );
  } catch {
    available = false;
    return;
  }
  const cert = readFileSync(join(dir, "cert.pem"));
  const der = Buffer.from(cert.toString().replace(/-----(BEGIN|END) CERTIFICATE-----|\s/g, ""), "base64");
  fingerprint = createHash("sha256").update(der).digest("hex");

  server = createServer({ key: readFileSync(join(dir, "key.pem")), cert }, (req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", auth: String(req.headers.authorization), body });
      res.writeHead(200, { "content-type": "text/plain" }).end("taken");
    });
  });
  server.on("secureConnection", () => handshakes++);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
});

afterAll(async () => {
  process.off("warning", note);
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** One request the way upload.ts and files.ts make it: connect, check, then ask. */
async function ask(conn: Connection, body: string): Promise<{ status: number; text: string }> {
  const socket = await connectPinned(conn, 5000);
  const base = httpBase(conn);
  return await new Promise((resolve, reject) => {
    const req = requestFor(conn)(
      {
        protocol: base.protocol,
        hostname: base.hostname,
        port: base.port,
        path: "/_upload",
        method: "POST",
        createConnection: () => socket,
        agent: false,
        headers: { "content-length": String(Buffer.byteLength(body)), authorization: "Token t" },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

describe("requestFor", () => {
  it("reaches a NAS whose certificate only the pin vouches for", async () => {
    if (!available) return;
    seen.length = 0;
    const conn = { url: `wss://127.0.0.1:${port}/api/current`, fingerprint } as Connection;
    // With a connection of its own this failed: "self-signed certificate".
    expect(await ask(conn, "the file")).toEqual({ status: 200, text: "taken" });
    expect(seen).toEqual([{ method: "POST", url: "/_upload", auth: "Token t", body: "the file" }]);
  });

  it("sends the request down the connection that was checked, and opens no other", async () => {
    if (!available) return;
    handshakes = 0;
    const conn = { url: `wss://127.0.0.1:${port}/api/current`, fingerprint } as Connection;
    await ask(conn, "x");
    // A second handshake is a second connection: one nobody compared with the pin.
    expect(handshakes).toBe(1);
  });

  it("asks nothing of a NAS whose certificate is not the pinned one", async () => {
    if (!available) return;
    seen.length = 0;
    const conn = { url: `wss://127.0.0.1:${port}/api/current`, fingerprint: "00".repeat(32) } as Connection;
    await expect(ask(conn, "the file")).rejects.toThrow(/does not match the pin/);
    expect(seen).toEqual([]);
  });

  it("speaks plain HTTP down a plain connection, for a server added as ws://", async () => {
    const got: string[] = [];
    const plain = createHttpServer((req, res) => {
      got.push(`${req.method} ${req.url}`);
      res.end("taken");
    });
    await new Promise<void>((r) => plain.listen(0, "127.0.0.1", r));
    try {
      const conn = {
        url: `ws://127.0.0.1:${(plain.address() as { port: number }).port}/api/current`,
        fingerprint: null,
      } as Connection;
      expect(await ask(conn, "x")).toEqual({ status: 200, text: "taken" });
      expect(got).toEqual(["POST /_upload"]);
    } finally {
      plain.closeAllConnections();
      await new Promise<void>((r) => plain.close(() => r()));
    }
  });
});

describe("the name asked for in the handshake", () => {
  it("is the host's name, and nothing at all for an address", () => {
    expect(serverNameFor("truenas.local")).toBe("truenas.local");
    expect(serverNameFor("nas")).toBe("nas");
    expect(serverNameFor("192.168.1.10")).toBeUndefined();
    expect(serverNameFor("fd00::10")).toBeUndefined();
    // As `new URL("https://[fd00::10]/").hostname` writes it.
    expect(serverNameFor("[fd00::10]")).toBeUndefined();
  });

  it("does not have Node warn about a NAS added by its address", async () => {
    if (!available) return;
    const socket = await connectPinned({ url: `wss://127.0.0.1:${port}/api/current`, fingerprint } as Connection, 5000);
    socket.destroy();
    // Warnings are delivered on a later tick.
    await new Promise((r) => setTimeout(r, 50));
    expect(warnings).not.toContain("DEP0123");
  });
});
