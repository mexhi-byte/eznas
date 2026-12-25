import { describe, expect, it } from "vitest";
import { uploadForm } from "../server/upload.js";

const B = "----eznasBOUNDARY";

describe("uploadForm", () => {
  it("names the two fields TrueNAS expects", () => {
    const { prologue } = uploadForm(B, "/mnt/tank/a.txt", "a.txt", 5);
    const text = prologue.toString("utf8");
    expect(text).toContain('name="data"');
    expect(text).toContain('name="file"; filename="a.txt"');
    expect(text).toContain('"method":"filesystem.put"');
    expect(text).toContain("/mnt/tank/a.txt");
  });

  it("reports a content length that matches the bytes it will send", () => {
    const size = 5;
    const { prologue, epilogue, contentLength } = uploadForm(B, "/mnt/tank/a.txt", "a.txt", size);
    // The NAS rejects a request whose Content-Length disagrees with the body by
    // even one byte, and the failure looks like a network error rather than an
    // arithmetic one.
    expect(contentLength).toBe(prologue.length + size + epilogue.length);
  });

  it("closes the multipart body with the terminating boundary", () => {
    const { epilogue } = uploadForm(B, "/mnt/tank/a.txt", "a.txt", 5);
    expect(epilogue.toString("utf8")).toBe(`\r\n--${B}--\r\n`);
  });

  it("declares the boundary in the content type", () => {
    const { contentType } = uploadForm(B, "/mnt/tank/a.txt", "a.txt", 5);
    expect(contentType).toBe(`multipart/form-data; boundary=${B}`);
  });

  it("escapes a quote in a filename so it cannot end the header parameter", () => {
    // A quote is a legal name and people use it. Written as %22, the way a
    // browser writes it, it stays inside the filename parameter; the path in
    // the data part carries the real name.
    const form = uploadForm(B, '/mnt/tank/a".txt', 'a"; x="y.txt', 5);
    const head = form.prologue.toString("utf8");
    expect(head).toContain('filename="a%22; x=%22y.txt"');
    expect(head).toContain(JSON.stringify('/mnt/tank/a".txt'));
  });

  it("refuses a filename containing a newline", () => {
    expect(() => uploadForm(B, "/mnt/tank/a\nb.txt", "a\nb.txt", 5)).toThrow(/name/i);
  });

  it("refuses a filename containing a slash", () => {
    expect(() => uploadForm(B, "/mnt/tank/a/b.txt", "a/b.txt", 5)).toThrow(/name/i);
  });

  it("refuses . and .. as names", () => {
    expect(() => uploadForm(B, "/mnt/tank/.", ".", 5)).toThrow(/name/i);
    expect(() => uploadForm(B, "/mnt/tank/..", "..", 5)).toThrow(/name/i);
  });

  it("counts multibyte filenames in bytes, not characters", () => {
    // "café.txt" is 8 characters and 9 bytes. A length computed from
    // string.length would be one short and the upload would hang.
    const name = "café.txt";
    const { prologue, contentLength } = uploadForm(B, `/mnt/tank/${name}`, name, 0);
    expect(prologue.length).toBeGreaterThan(0);
    expect(contentLength).toBe(prologue.length + 0 + Buffer.byteLength(`\r\n--${B}--\r\n`));
  });
});
