/**
 * One line to ALERT_URL (an ntfy topic, or anything that takes a plain text
 * POST) when something breaks or a daily total is used up.
 *
 * A crash line holds the error type and the route, never the message, because
 * messages can quote what a person typed. The same line goes out at most once
 * an hour per server.
 */
const QUIET = 60 * 60 * 1000;
const sent = new Map<string, number>();

export async function notice(text: string) {
  const line = `Sapor (${process.env.VERCEL_ENV ?? "local"}): ${text}`;
  console.error(JSON.stringify({ evt: "alert", line }));
  const url = process.env.ALERT_URL;
  if (!url || Date.now() - (sent.get(line) ?? 0) < QUIET) return;
  sent.set(line, Date.now());
  try {
    await fetch(url, { method: "POST", body: line, signal: AbortSignal.timeout(2500), cache: "no-store" });
  } catch {
    console.error(JSON.stringify({ evt: "alert_not_sent" }));
  }
}

export const crash = (err: unknown, route: string) => notice(`${err instanceof Error ? err.name : "Error"} in ${route}`);
