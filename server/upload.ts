import type { TrueNas } from "./truenas.js";
import { HttpError } from "./http.js";
import type { Connection } from "./store.js";
import { connectPinned, httpBase, requestFor } from "./pinned.js";

/**
 * Putting a file onto the NAS.
 *
 * TrueNAS takes uploads at /_upload as a two-part multipart form: a `data`
 * field naming the job to run, and a `file` field carrying the bytes. Unlike
 * move, rename and delete, this is a real API method — filesystem.put — so
 * upload works on every configured server with no stored NAS password.
 *
 * The envelope is built by hand rather than with a form library because the
 * body has to stream. A library wants the whole file in memory to work out a
 * length, and a NAS upload is precisely the case where the file does not fit.
 */

/**
 * Refuse anything that would break out of the Content-Disposition header.
 *
 * A quote ends the filename parameter early and lets the remainder be read as
 * further header parameters, so it is escaped; a line break ends the header
 * itself and is refused. The slash is refused separately: the folder is decided by the
 * caller, and a name containing one would move the target.
 */
function safeName(name: string): string {
  if (!name || name === "." || name === "..") {
    throw new Error("That file name cannot be used.");
  }
  if (/[\r\n\0/]/.test(name)) {
    throw new Error("That file name cannot be used: it contains a slash or a line break.");
  }
  // A double quote is a legal file name character and people do use it. It is
  // written the way browsers write it in this header, %22, so it cannot end
  // the parameter; where the file lands is decided by the path in the data
  // part, which is JSON and carries the name exactly.
  return name.replace(/"/g, "%22");
}

export interface UploadEnvelope {
  prologue: Buffer;
  epilogue: Buffer;
  contentLength: number;
  contentType: string;
}

export function uploadForm(boundary: string, target: string, filename: string, size: number): UploadEnvelope {
  const name = safeName(filename);
  // No mode. Asking for 0644 made the NAS chmod the file after writing it,
  // and on a dataset with an ACL a chmod rewrites the mask: the people the
  // share was set up for could read what was uploaded and not change it. Left
  // alone, the file gets what the folder's defaults give it.
  const job = JSON.stringify({ method: "filesystem.put", params: [target, {}] });

  const prologue = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="data"\r\n\r\n` +
      `${job}\r\n` +
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${name}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`,
    "utf8",
  );
  const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");

  return {
    prologue,
    epilogue,
    // Buffer.length is bytes, which is the only unit the NAS agrees with. A
    // length taken from string.length would be short by one for every
    // non-ASCII character in the name, and the request would hang rather than
    // fail — the NAS waiting for bytes that were never coming.
    contentLength: prologue.length + size + epilogue.length,
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

/** A boundary that cannot occur in the body by accident. */
function newBoundary(): string {
  return `----eznas${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

/** How long an upload may go without a byte arriving before it is given up on. */
const STALL_MS = 90_000;
/** How long the NAS has to say it has the file, once it has all been sent. */
const SETTLE_MS = 10 * 60_000;

/**
 * Stream one file to the NAS.
 *
 * The connection is opened and its certificate checked *before* the request
 * exists, because a pin verified in the response callback is verified after
 * the auth token and the entire file have already been sent. See pinned.ts.
 */
export async function uploadTo(
  nas: TrueNas,
  conn: Connection,
  target: string,
  body: NodeJS.ReadableStream,
  size: number,
  stallMs = STALL_MS,
): Promise<void> {
  const boundary = newBoundary();
  const filename = target.split("/").pop() ?? "";
  // Built first: a name this console will not send is a failure that should
  // cost neither a token nor a connection.
  const { prologue, epilogue, contentLength, contentType } = uploadForm(boundary, target, filename, size);

  // The token and the connection are asked for together: neither needs the
  // other, and one after the other they were most of what a small file cost.
  const connecting = connectPinned(conn);
  const [token, socket] = await Promise.all([
    nas.call<string>("auth.generate_token", [300, {}, false]),
    connecting,
  ]).catch((e: unknown) => {
    // Whichever failed, a connection that did open is not left open for it.
    connecting.then(
      (s) => s.destroy(),
      () => undefined,
    );
    throw e;
  });
  const base = httpBase(conn);

  return await new Promise<void>((resolvePromise, rejectPromise) => {
    /*
     * A transfer that has stopped moving is over, whatever the sockets say.
     *
     * There was no clock on this at all: a NAS that stopped reading, or a
     * browser whose network went away without closing the connection, left
     * the request open for ever, holding a connection to the NAS and a
     * half-written file.
     */
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const settle = () => clearTimeout(watchdog);
    const resolve = () => {
      settle();
      resolvePromise();
    };
    const reject = (e: Error) => {
      settle();
      rejectPromise(e);
    };
    const expect = (ms: number, what: string) => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        req.destroy();
        reject(new HttpError(what, 400));
      }, ms);
    };

    const req = requestFor(conn)(
      {
        protocol: base.protocol,
        hostname: base.hostname,
        port: base.port || (base.protocol === "https:" ? 443 : 80),
        path: "/_upload",
        method: "POST",
        // Already connected and already verified. A fresh one per transfer:
        // on a reused keep-alive socket the peer certificate is no longer
        // retrievable, so it could not have been checked at all.
        createConnection: () => socket,
        agent: false,
        headers: {
          "content-type": contentType,
          "content-length": String(contentLength),
          // "Token", not "Bearer": to TrueNAS a Bearer credential is an API key, and
          // a one-time token sent as one is refused with "Invalid API key".
          authorization: `Token ${token}`,
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => {
          // Enough of the NAS's own message to be useful, and not so much that
          // a stack trace ends up in a toast.
          if (text.length < 2048) text += c;
        });
        res.on("end", () => {
          if ((res.statusCode ?? 500) >= 400) {
            // 400, not 502: the NAS answered, it just said no. Reporting that
            // as a gateway failure lets a proxy replace the body and destroy
            // the reason it gave.
            reject(new HttpError(`the NAS refused the upload (${res.statusCode}) ${text.slice(0, 200)}`.trim(), 400));
          } else {
            resolve();
          }
        });
      },
    );

    /*
     * A dropped connection to the NAS, reported as what it is.
     *
     * This used to reject with the raw socket error, whose message is
     * "socket hang up" — which the top-level handler read as "the console
     * cannot reach the NAS" and sent as a 502. Behind a proxy that becomes an
     * HTML error page, the browser cannot parse it, and the upload fails with
     * a number and no reason. The connection to the NAS was fine a moment
     * earlier; something about this transfer ended it.
     */
    req.on("error", (e: Error) =>
      reject(new HttpError(`the NAS closed the connection while receiving the file (${e.message})`, 400)),
    );
    // A browser that hangs up mid-upload must tear down the NAS side too,
    // rather than leave it waiting for a body that will never finish.
    body.on("error", (e: Error) => req.destroy(e));
    let ended = false;
    body.on("end", () => {
      ended = true;
    });
    body.on("close", () => {
      if (!ended) req.destroy(new Error("the upload was cancelled"));
    });

    req.write(prologue);
    const STALLED = `nothing arrived for ${Math.round(stallMs / 1000)} seconds, so the upload was stopped`;
    expect(stallMs, STALLED);

    /*
     * Count what actually arrives, because content-length is a promise.
     *
     * The length comes from the browser, and the request may have crossed a
     * proxy on the way here. If fewer bytes turn up than were promised, the
     * NAS is left waiting for a body that has already ended and the transfer
     * dies as a bare "socket hang up" — true, useless, and indistinguishable
     * from the NAS being down. Counting turns that into a sentence naming both
     * numbers.
     */
    let seen = 0;
    body.on("data", (chunk: Buffer | string) => {
      seen += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
      expect(stallMs, STALLED);
    });
    body.pipe(req, { end: false });
    body.on("end", () => {
      if (seen !== size) {
        req.destroy();
        reject(
          new HttpError(
            `the file arrived here as ${seen} bytes but was announced as ${size}. ` +
              "Something between the browser and this console changed the request.",
            400,
          ),
        );
        return;
      }
      req.end(epilogue);
      expect(SETTLE_MS, "the NAS took the file and then never said it had it");
    });
  });
}
