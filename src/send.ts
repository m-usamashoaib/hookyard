// Sends a forwarded webhook to a destination URL without letting a user point Hookyard
// at its own network: private, loopback and cloud metadata addresses are refused, and the
// address that was checked is the one connected to, so DNS can't change in between.

import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";

const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const)
  blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["2001:db8::", 32], ["100::", 64], ["2001::", 23],
] as const)
  blocked.addSubnet(net, bits, "ipv6");

/** An IPv4 address hidden inside an IPv6 one: ::ffff:10.0.0.1, ::10.0.0.1 or 64:ff9b::a00:1. */
function embeddedV4(ip: string): string | null {
  const dotted = ip.match(/^(?:::ffff:|::|64:ff9b::)(\d{1,3}(?:\.\d{1,3}){3})$/i)?.[1];
  if (dotted) return dotted;
  const hex = ip.match(/^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (!hex) return null;
  const n = (parseInt(hex[1], 16) << 16) | parseInt(hex[2], 16);
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 0) return false;
  if (family === 4) return !blocked.check(ip, "ipv4");
  const v4 = embeddedV4(ip.toLowerCase());
  if (v4) return isPublicAddress(v4);
  return !blocked.check(ip, "ipv6");
}

export class UnsafeDestination extends Error {}

/** Checks a destination URL's shape. The address it resolves to is checked when sending. */
export function checkUrl(raw: string, { allowHttp = false } = {}): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeDestination("That isn't a valid URL.");
  }
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) throw new UnsafeDestination("Use an https:// URL.");
  if (url.username || url.password) throw new UnsafeDestination("Put credentials in a header, not the URL.");
  if (raw.length > 2000) throw new UnsafeDestination("That URL is too long.");
  return url;
}

/**
 * Checks a destination when it's saved, so an obviously private one gets a clear error at
 * once. Names are only checked again when sending, because DNS can change in between.
 */
export function checkDestination(raw: string, { allowPrivate = false } = {}): URL {
  const url = checkUrl(raw, { allowHttp: allowPrivate });
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const local = isIP(host) ? !isPublicAddress(host) : host === "localhost" || host.endsWith(".localhost");
  if (local && !allowPrivate) throw new UnsafeDestination("That address is on a private network. Hookyard only sends to public addresses.");
  return url;
}

export type SendResult = { status: number | null; durationMs: number; response: string; retryAfter?: string; error?: string };

type Options = {
  headers: Record<string, string>;
  body: Buffer;
  timeoutMs?: number;
  /** Only for local development and tests: lets destinations on this machine through. */
  allowPrivate?: boolean;
};

const SNIPPET = 2048;

export function send(rawUrl: string, o: Options): Promise<SendResult> {
  const started = performance.now();
  const done = (r: Omit<SendResult, "durationMs">): SendResult => ({ ...r, durationMs: Math.round(performance.now() - started) });
  let url: URL;
  try {
    url = checkUrl(rawUrl, { allowHttp: o.allowPrivate });
  } catch (err) {
    return Promise.resolve(done({ status: null, response: "", error: (err as Error).message }));
  }

  // Every address the name resolves to must be public, and only those are connected to.
  // Node may ask for one address or, to try IPv4 and IPv6 side by side, for all of them.
  const lookup = (host: string, opts: { all?: boolean }, cb: (err: Error | null, address: string | LookupAddress[], family?: number) => void) => {
    dnsLookup(host, { all: true }, (err, addresses: LookupAddress[]) => {
      if (err) return cb(err, "", 0);
      const unsafe = addresses.find((a) => !isPublicAddress(a.address));
      if (unsafe && !o.allowPrivate) return cb(new UnsafeDestination(`${host} points to a private address (${unsafe.address})`), "", 0);
      if (opts?.all) cb(null, addresses);
      else cb(null, addresses[0].address, addresses[0].family);
    });
  };
  // A URL written as an IP address doesn't go through the lookup, so check it here.
  const literal = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(literal) && !isPublicAddress(literal) && !o.allowPrivate)
    return Promise.resolve(done({ status: null, response: "", error: `${literal} is a private address` }));

  const client = url.protocol === "https:" ? https : http;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r: Omit<SendResult, "durationMs">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(done(r));
    };
    const req = client.request(
      url,
      {
        method: "POST",
        headers: { ...o.headers, "content-length": String(o.body.length), "user-agent": "Hookyard/1.0" },
        lookup: lookup as never,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          if (size < SNIPPET) chunks.push(c);
          size += c.length;
          // Nothing past the first 2 KB is kept, so there's no need to download it.
          if (size >= SNIPPET) res.destroy();
        });
        const end = () =>
          finish({
            status: res.statusCode ?? null,
            response: Buffer.concat(chunks).subarray(0, SNIPPET).toString("utf8"),
            retryAfter: typeof res.headers["retry-after"] === "string" ? res.headers["retry-after"] : undefined,
          });
        res.on("end", end);
        res.on("close", end);
        res.on("error", end);
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      finish({ status: null, response: "", error: `No answer within ${(o.timeoutMs ?? 10_000) / 1000} s` });
    }, o.timeoutMs ?? 10_000);
    req.on("error", (err) => finish({ status: null, response: "", error: err.message }));
    req.end(o.body);
  });
}
