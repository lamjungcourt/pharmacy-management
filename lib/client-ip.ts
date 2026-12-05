// The client address as reported by TRUSTED proxies only.
//
// X-Forwarded-For can be written by anyone who sends a request. It is trustworthy only
// for the entries appended by our own proxies. `next start` itself only fills the header
// when it is missing, so without a proxy every value may be forged by the client.
//
//   LOGIN_TRUSTED_PROXY_HOPS = number of proxies in front of the app that APPEND the
//   client address to X-Forwarded-For.
//     0 (default) : no trusted proxy -> no IP is trusted (per-IP limits are off)
//     1           : one proxy, e.g. the AWS Application Load Balancer (default
//                   "append" mode): the LAST entry is the real client address
//     n           : the n-th entry from the right
const MAX_HOPS = 5;

export function trustedProxyHops(): number {
  const raw = process.env.LOGIN_TRUSTED_PROXY_HOPS;
  if (raw === undefined || raw.trim() === "") return 0;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= MAX_HOPS ? n : 0;
}

/** Client IP from trusted proxy entries, or null when none can be trusted. */
export function trustedClientIp(req: Request): string | null {
  const hops = trustedProxyHops();
  if (hops === 0) return null;
  const parts = (req.headers.get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length < hops) return null;
  const ip = parts[parts.length - hops];
  // An address is at most 45 characters (IPv6); anything longer or odd is not trusted.
  return /^[0-9A-Fa-f:.]{2,45}$/.test(ip) ? ip : null;
}
