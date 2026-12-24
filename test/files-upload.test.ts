import { createServer, type Server } from "node:http";
import { PassThrough, Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uploadTo } from "../server/upload.js";
import type { Connection } from "../server/store.js";

/**
 * A file sent to a NAS that speaks plain HTTP — a server added as ws://.
 *
 * Uploads always opened a TLS connection, so on such a server every one of
 * them failed at the handshake. This is that server.
 */

let server: Server;
let conn: Connection;
const received: Array<{ auth: string; body: string }> = [];
const nas = { call: async () => "token-123" } as never;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString("latin1")));
    req.on("end", () => {
      received.push({ auth: String(req.headers.authorization), body });
      res.writeHead(200).end("ok");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  conn = { id: "c", url: `ws://127.0.0.1:${port}/api/current`, fingerprint: null } as Connection;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

describe("uploadTo", () => {
  it("delivers the file to a server without TLS, and asks for no file mode", async () => {
    await uploadTo(nas, conn, "/mnt/tank/a.txt", Readable.from([Buffer.from("hello")]), 5);
    const got = received.at(-1)!;
    expect(got.auth).toBe("Bearer token-123");
    expect(got.body).toContain('"params":["/mnt/tank/a.txt",{}]');
    expect(got.body).toContain("\r\n\r\nhello\r\n--");
  });

  it("gives up on an upload that has stopped arriving", async () => {
    const stuck = new PassThrough();
    stuck.write("he");
    await expect(uploadTo(nas, conn, "/mnt/tank/b.txt", stuck, 5, 150)).rejects.toThrow(/nothing arrived/);
    stuck.destroy();
  });

  it("names both numbers when fewer bytes arrive than were announced", async () => {
    await expect(uploadTo(nas, conn, "/mnt/tank/c.txt", Readable.from([Buffer.from("hi")]), 5)).rejects.toThrow(
      /arrived here as 2 bytes but was announced as 5/,
    );
  });
});
