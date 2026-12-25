import { Readable } from "node:stream";

/**
 * A NAS that answers from a table and records what it was asked.
 *
 * The routes under test are mostly about ordering and refusal — what reaches
 * the NAS, and what never does — so the record of calls is the assertion.
 */
export type Answer = unknown | ((params: unknown[]) => unknown);

export function fakeNas(answers: Record<string, Answer> = {}) {
  const calls: Array<{ method: string; params: unknown[] }> = [];
  const answer = (method: string, params: unknown[]) => {
    calls.push({ method, params });
    const a = answers[method];
    return typeof a === "function" ? (a as (p: unknown[]) => unknown)(params) : a;
  };
  return {
    calls,
    connected: true,
    lastError: null,
    methods: () => calls.map((c) => c.method),
    call: async (method: string, params: unknown[] = []) => answer(method, params),
    startJob: async (method: string, params: unknown[] = []) => {
      const id = answer(method, params);
      return typeof id === "number" ? id : 42;
    },
    runJob: async (method: string, params: unknown[] = []) => ({
      state: "SUCCESS",
      result: answer(method, params),
      error: null,
    }),
    jobStatus: async () => ({ state: "SUCCESS", result: null, error: null }),
  };
}

export function fakeRes() {
  const out: { status?: number; body?: Record<string, unknown> } = {};
  return {
    out,
    writeHead(status: number) {
      out.status = status;
      return this;
    },
    end(s: string) {
      out.body = JSON.parse(s) as Record<string, unknown>;
    },
  };
}

export function ctxFor(
  nas: ReturnType<typeof fakeNas>,
  method: string,
  path: string,
  body?: unknown,
  role: "admin" | "viewer" = "admin",
) {
  const res = fakeRes();
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  const url = new URL(`http://console.local${path}`);
  return {
    res,
    ctx: {
      path: url.pathname,
      method,
      url,
      req: req as never,
      res: res as never,
      nas: nas as never,
      me: { id: "a", username: "admin", role } as never,
    },
  };
}
