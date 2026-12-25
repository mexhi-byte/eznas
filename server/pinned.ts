import { connect, type TLSSocket, type PeerCertificate } from "node:tls";
import { connect as connectPlain, isIP, type Socket } from "node:net";
import {
  Agent as HttpAgent,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions,
} from "node:http";
import type { WebSocket } from "ws";
import type { Connection } from "./store.js";

/**
 * A TLS connection to the NAS that is checked before anything is sent down it.
 *
 * The order matters more than it looks. TrueNAS uses a self-signed
 * certificate, so ordinary CA verification cannot pass and the console pins a
 * fingerprint per server instead. But a pin only protects what is sent *after*
 * it is checked, and the obvious place to check — the response callback of an
 * https.request — runs after the request headers and the entire body have
 * already gone out. A machine in the middle would collect the auth token and
 * the file, and only then be told its certificate was wrong.
 *
 * So the socket is opened on its own, verified while it is still idle, and
 * only handed to the HTTP layer once it is known to be the right peer.
 */

const norm = (s: string): string => s.replace(/:/g, "").toLowerCase();

/** Whether a certificate fingerprint is the pinned one. Colons and case vary. */
export function fingerprintMatches(seen: string | undefined, want: string): boolean {
  if (!seen || !want) return false;
  return norm(seen) === norm(want);
}

export function httpBase(conn: Connection): URL {
  return new URL(conn.url.replace(/^ws/, "http").replace(/\/api\/current$/, ""));
}

/**
 * An HTTP request written down a socket that `connectPinned` already opened
 * and checked.
 *
 * This used to be `https.request` with `createConnection` and `agent: false`.
 * Node only honours `createConnection` when no agent is in play, and
 * `agent: false` is an agent — a fresh default one — so the request quietly
 * opened its own TLS connection, with ordinary CA checking, and failed on
 * every self-signed NAS: no upload, preview or download worked against a real
 * TrueNAS. The verified socket is now the only one the request can get: an
 * agent whose single job is to hand it over. The socket already speaks TLS
 * (or does not, for ws://), so the plain HTTP client is the right one for both.
 */
export const requestFor =
  (_conn: Connection) =>
  (
    options: RequestOptions & { createConnection: () => TLSSocket | Socket },
    onResponse: (res: IncomingMessage) => void,
  ): ClientRequest => {
    const { createConnection, agent: _ignored, protocol: _protocol, ...rest } = options;
    class OneSocket extends HttpAgent {
      override createConnection(): Socket {
        return createConnection() as Socket;
      }
    }
    return httpRequest({ ...rest, protocol: "http:", agent: new OneSocket({ keepAlive: false }) }, onResponse);
  };

/**
 * The name to ask for in the TLS handshake, or none when the NAS was added by
 * address.
 *
 * A server name is a host name; an IP address is not one, and Node says so
 * with a deprecation warning (DEP0123) each time it is handed one — on every
 * start, for the many consoles whose NAS is `192.168.…`. The certificate is
 * checked by fingerprint either way, so nothing is lost by not asking.
 */
export function serverNameFor(hostname: string): string | undefined {
  // A URL writes an IPv6 address in brackets; the address is what is inside.
  return isIP(hostname.replace(/^\[|\]$/g, "")) ? undefined : hostname;
}

/**
 * Open a verified connection, or fail having sent nothing.
 *
 * A server with no pin saved connects unverified — that is the documented
 * state of an unpinned server, and refusing here would break every install
 * that has not set one. What must not happen is a pin that is checked too
 * late to mean anything.
 */
export function connectPinned(conn: Connection, timeoutMs = 30_000): Promise<TLSSocket | Socket> {
  const base = httpBase(conn);
  const port = Number(base.port || (base.protocol === "https:" ? 443 : 80));

  /*
   * A server added as ws:// has no TLS to speak. This used to open a TLS
   * connection to it regardless, so every upload, preview and download to
   * such a server failed on the handshake while the rest of the console
   * worked. There is no certificate and so no pin to check; that is what the
   * person chose when they typed ws://, and the JSON-RPC socket already
   * carries the API key the same way.
   */
  if (base.protocol !== "https:") {
    return new Promise<Socket>((resolve, reject) => {
      const socket = connectPlain({ host: base.hostname, port }, () => {
        clearTimeout(timer);
        resolve(socket);
      });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("the NAS took too long to answer"));
      }, timeoutMs);
      socket.on("error", (e) => {
        clearTimeout(timer);
        reject(new Error(`could not reach the NAS: ${e.message}`));
      });
    });
  }

  return new Promise<TLSSocket>((resolve, reject) => {
    const socket = connect(
      {
        host: base.hostname,
        port,
        servername: serverNameFor(base.hostname),
        // Verification is by fingerprint below, not by CA — see the comment at
        // the top of this file. The check is the next thing that happens.
        rejectUnauthorized: false,
      },
      () => {
        clearTimeout(timer);
        if (!conn.fingerprint) {
          resolve(socket);
          return;
        }
        const seen = socket.getPeerX509Certificate?.()?.fingerprint256 ?? socket.getPeerCertificate?.()?.fingerprint256;
        if (!seen) {
          socket.destroy();
          reject(new Error("could not read the NAS certificate to check it against the pin"));
          return;
        }
        if (!fingerprintMatches(seen, conn.fingerprint)) {
          socket.destroy();
          reject(new Error(`the NAS certificate does not match the pin (saw ${norm(seen).slice(0, 16)}…)`));
          return;
        }
        resolve(socket);
      },
    );

    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("the NAS took too long to answer"));
    }, timeoutMs);

    socket.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`could not reach the NAS: ${e.message}`));
    });
  });
}

/**
 * Verify the pin on a WebSocket before the client has a chance to send anything.
 *
 * The upgrade event fires after the TLS handshake and the HTTP upgrade response
 * but before the "open" event where ws clients typically send their first
 * frame. Terminating here is enough to keep an auth token off the wire when the
 * peer is not the one we pinned. With no fingerprint saved, this is a no-op —
 * matching the documented "unpinned server" behaviour of connectPinned above.
 */
export function verifyPinOnUpgrade(
  ws: WebSocket,
  fingerprint: string | null,
  onMismatch: (seen: string) => void,
): void {
  if (!fingerprint) return;
  ws.on("upgrade", (res) => {
    const socket = res.socket as unknown as {
      getPeerX509Certificate?: () => { fingerprint256?: string } | undefined;
      getPeerCertificate?: () => PeerCertificate;
    };
    const seen = socket.getPeerX509Certificate?.()?.fingerprint256 ?? socket.getPeerCertificate?.()?.fingerprint256;
    if (fingerprintMatches(seen, fingerprint)) return;
    onMismatch(seen ?? "(none)");
    ws.terminate();
  });
}
