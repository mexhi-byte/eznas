import { isIP } from "node:net";
import * as store from "../store.js";
import { bodyOf, json } from "../http.js";
import type { NasRouteContext } from "./context.js";

/**
 * Network configuration, with the rollback countdown. Changing an address over
 * the network being changed is exactly how a box becomes unreachable, so a
 * commit carries a check-in timeout and the NAS reverts on its own if nobody
 * confirms.
 */

/**
 * When each server's confirmation window closes, as the console last knew it.
 *
 * The NAS is the authority (`interface.checkin_waiting`), but the moment this
 * matters most is the moment the NAS cannot be asked: the address just moved.
 * Remembering the deadline here means the countdown survives a reload, another
 * tab, and a NAS that has stopped answering.
 */
const deadlines = new Map<string, number>();

interface Alias {
  address: string;
  netmask: number;
  type: string;
}

const aliasesOf = (raw: unknown): Alias[] =>
  (Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : []).map((a) => ({
    address: String(a.address),
    netmask: Number(a.netmask),
    type: String(a.type ?? "INET"),
  }));

function checkAlias(a: Alias): Alias {
  const family = isIP(a.address);
  if (!family) throw new Error(`"${a.address}" is not an IP address.`);
  const max = family === 4 ? 32 : 128;
  if (!Number.isInteger(a.netmask) || a.netmask < 1 || a.netmask > max) {
    throw new Error(`The prefix for ${a.address} must be between 1 and ${max}.`);
  }
  return { address: a.address, netmask: a.netmask, type: family === 4 ? "INET" : "INET6" };
}

/**
 * The aliases to save, given what the interface has and what the form sent.
 *
 * The form edits one IPv4 address. The NAS replaces the whole list. Sending
 * only what the form knows deleted every other address on the interface — a
 * second IPv4, every IPv6 — when somebody changed the MTU.
 */
export function mergeAliases(
  current: Alias[],
  body: { dhcp?: boolean; primary?: { address: string; netmask: number } | null; aliases?: Alias[] },
  dhcpNow: boolean,
): Alias[] | undefined {
  // An explicit full list is taken as one, each entry checked.
  if (body.aliases) return body.aliases.map(checkAlias);
  const dhcp = body.dhcp ?? dhcpNow;
  let next = current.map((a) => ({ ...a }));
  let changed = false;
  if (dhcp && !dhcpNow) {
    // DHCP supplies the IPv4 address; static IPv4 beside it is refused by the
    // NAS. IPv6 is nothing to do with it and stays.
    const kept = next.filter((a) => a.type !== "INET");
    changed = kept.length !== next.length;
    next = kept;
  }
  if (!dhcp && body.primary) {
    const wanted = checkAlias({ ...body.primary, type: "INET" });
    if (wanted.type !== "INET")
      throw new Error("The address here is the IPv4 one. IPv6 addresses are left as they are.");
    const at = next.findIndex((a) => a.type === "INET");
    const same = at !== -1 && next[at].address === wanted.address && next[at].netmask === wanted.netmask;
    if (at === -1) next.unshift(wanted);
    else next[at] = wanted;
    // Re-sending the address it already has would stage a change that is not one.
    if (!same) changed = true;
  }
  return changed ? next : undefined;
}

async function checkinState(
  ctx: NasRouteContext,
): Promise<{ waiting: boolean; secondsLeft: number; reachable: boolean }> {
  const id = store.get(ctx.url.searchParams.get("c"))?.id ?? "";
  const remembered = deadlines.get(id);
  try {
    const left = await ctx.nas.call<number | null>("interface.checkin_waiting", [], 5_000);
    if (left === null || left === undefined) {
      deadlines.delete(id);
      return { waiting: false, secondsLeft: 0, reachable: true };
    }
    const secondsLeft = Math.max(0, Math.round(Number(left)));
    deadlines.set(id, Date.now() + secondsLeft * 1000);
    return { waiting: true, secondsLeft, reachable: true };
  } catch {
    // Not answering. If a window was open, it is still closing on the NAS.
    if (remembered && remembered > Date.now()) {
      return { waiting: true, secondsLeft: Math.round((remembered - Date.now()) / 1000), reachable: false };
    }
    if (remembered) deadlines.delete(id);
    return { waiting: false, secondsLeft: 0, reachable: false };
  }
}

/** One interface, as the page shows it; saving one answers with the same row. */
function interfaceRow(i: Record<string, unknown>) {
  const state = (i.state ?? {}) as Record<string, unknown>;
  return {
    id: i.id,
    name: i.name,
    type: i.type,
    description: i.description,
    dhcp: i.ipv4_dhcp,
    autoconf: i.ipv6_auto,
    mtu: i.mtu,
    aliases: ((i.aliases ?? []) as Array<Record<string, unknown>>).map((a) => ({
      address: a.address,
      netmask: a.netmask,
      type: a.type,
    })),
    linkState: state.link_state,
    activeMediaSubtype: state.active_media_subtype,
    mac: state.link_address,
  };
}

/** The settings that belong to the NAS and not to one interface. */
const globalRow = (global: Record<string, unknown>) => ({
  hostname: global.hostname,
  domain: global.domain,
  ipv4gateway: global.ipv4gateway,
  ipv6gateway: global.ipv6gateway,
  nameserver1: global.nameserver1,
  nameserver2: global.nameserver2,
  nameserver3: global.nameserver3,
});

export async function handleNetworkRoutes(ctx: NasRouteContext): Promise<boolean> {
  const { path, method, req, res, nas } = ctx;
  const connection = store.get(ctx.url.searchParams.get("c"));

  // Never throws: this is asked exactly when the NAS may be unreachable.
  if (path === "/api/network/checkin" && method === "GET") {
    json(res, 200, await checkinState(ctx));
    return true;
  }

  /* --- network --- */

  // GET and nothing else. Without the method this answered a PUT with the
  // current settings, and a write sent to the wrong address looked saved.
  if (path === "/api/network" && method === "GET") {
    const [ifaces, global, pending] = await Promise.all([
      nas.call<Array<Record<string, unknown>>>("interface.query"),
      nas.call<Record<string, unknown>>("network.configuration.config"),
      nas.call<boolean>("interface.has_pending_changes"),
    ]);
    // Which interface the console itself reaches the NAS through, when that
    // can be told: it is the one address that must not be changed from here.
    let nasHost = "";
    try {
      nasHost = new URL(connection?.url ?? "").hostname.replace(/^\[|\]$/g, "");
    } catch {
      /* no address to compare */
    }
    const via = ifaces.find((i) => aliasesOf(i.aliases).some((a) => a.address === nasHost));
    json(res, 200, {
      pendingChanges: pending,
      checkin: await checkinState(ctx),
      nasHost,
      reachedVia: via ? String(via.id) : null,
      global: globalRow(global),
      interfaces: ifaces.map(interfaceRow),
    });
    return true;
  }

  const ifaceMatch = /^\/api\/network\/interfaces\/([^/]+)$/.exec(path);
  if (ifaceMatch && method === "PUT") {
    const b = await bodyOf(req);
    const id = decodeURIComponent(ifaceMatch[1]);
    // Read, change, write: the NAS replaces what it is sent, so what the form
    // does not carry has to come from the interface as it is now.
    const rows = await nas.call<Array<Record<string, unknown>>>("interface.query", [[["id", "=", id]]]);
    const row = rows.find((i) => i.id === id);
    if (!row) throw new Error(`There is no interface called ${id}.`);
    const patch: Record<string, unknown> = {};
    if (typeof b.dhcp === "boolean" && b.dhcp !== (row.ipv4_dhcp === true)) patch.ipv4_dhcp = b.dhcp;
    if (b.mtu !== undefined) {
      const mtu = b.mtu === null || b.mtu === "" ? null : Number(b.mtu);
      if (mtu !== null && (!Number.isInteger(mtu) || mtu < 68 || mtu > 9216)) {
        throw new Error("The MTU must be a whole number between 68 and 9216, or blank for the default.");
      }
      if (mtu !== (row.mtu ?? null)) patch.mtu = mtu;
    }
    // A string, even an empty one, is an answer: clearing a description used
    // to be dropped as "nothing sent".
    if (typeof b.description === "string" && b.description.trim() !== String(row.description ?? "")) {
      patch.description = b.description.trim();
    }
    const primary =
      b.primary && typeof b.primary === "object"
        ? {
            address: String((b.primary as Record<string, unknown>).address ?? "").trim(),
            netmask: Number((b.primary as Record<string, unknown>).netmask),
          }
        : null;
    const aliases = mergeAliases(
      aliasesOf(row.aliases),
      {
        dhcp: typeof b.dhcp === "boolean" ? b.dhcp : undefined,
        primary,
        aliases: Array.isArray(b.aliases) ? aliasesOf(b.aliases) : undefined,
      },
      row.ipv4_dhcp === true,
    );
    if (aliases) patch.aliases = aliases;
    if (!Object.keys(patch).length) {
      json(res, 200, { ok: true, unchanged: true });
      return true;
    }
    json(
      res,
      200,
      interfaceRow((await nas.call<Record<string, unknown> | null>("interface.update", [id, patch])) ?? {}),
    );
    return true;
  }

  if (path === "/api/network/global" && method === "PUT") {
    const b = await bodyOf(req);
    const patch: Record<string, unknown> = {};
    for (const k of ["hostname", "domain", "ipv4gateway", "ipv6gateway", "nameserver1", "nameserver2", "nameserver3"]) {
      if (b[k] !== undefined) patch[k] = String(b[k] ?? "");
    }
    json(
      res,
      200,
      globalRow((await nas.call<Record<string, unknown> | null>("network.configuration.update", [patch])) ?? {}),
    );
    return true;
  }

  if (path === "/api/network/commit" && method === "POST") {
    const b = await bodyOf(req);
    const timeout = Math.min(600, Math.max(30, Number(b.timeout ?? 60) || 60));
    const key = connection?.id ?? "";
    // Applying nothing still opened the window: sixty seconds of countdown
    // and a "keep these settings?" about settings nobody had changed. Only a
    // plain "no" from the NAS refuses; an answer that cannot be had does not.
    const pending = await nas.call<boolean>("interface.has_pending_changes").catch(() => null);
    if (pending === false) {
      throw new Error("There is nothing to apply: no network change is waiting. Change an interface first.");
    }
    // checkin_timeout is the safety net: if nobody confirms within it, the NAS
    // rolls the change back on its own. The deadline is noted before the call,
    // because if the address the console uses is among the changes, the call
    // never answers — and that is when the countdown is needed most.
    deadlines.set(key, Date.now() + timeout * 1000);
    try {
      await nas.call("interface.commit", [{ rollback: true, checkin_timeout: timeout }], 20_000);
    } catch (e) {
      if (nas.connected) {
        // Still talking to it, so this is a refusal, not a lost link.
        deadlines.delete(key);
        throw e;
      }
      json(res, 200, { ok: true, checkinTimeout: timeout, lostContact: true });
      return true;
    }
    json(res, 200, { ok: true, checkinTimeout: timeout, lostContact: false });
    return true;
  }

  if (path === "/api/network/checkin" && method === "POST") {
    await nas.call("interface.checkin");
    deadlines.delete(connection?.id ?? "");
    json(res, 200, { ok: true });
    return true;
  }

  if (path === "/api/network/rollback" && method === "POST") {
    await nas.call("interface.rollback");
    deadlines.delete(connection?.id ?? "");
    json(res, 200, { ok: true });
    return true;
  }

  return false;
}
