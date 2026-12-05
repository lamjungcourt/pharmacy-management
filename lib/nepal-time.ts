// Deterministic Nepal-time formatting (UTC+05:45, no daylight saving), identical on the
// server and in the browser, so pages never mismatch while hydrating.
const OFFSET_MS = (5 * 60 + 45) * 60_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function nepalDateTime(iso: string | Date | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(new Date(iso).getTime() + OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} (Nepal time)`;
}
