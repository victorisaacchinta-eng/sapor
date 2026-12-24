import { createHmac } from "node:crypto";
import postgres from "postgres";
import { notice } from "./alert.ts";

/**
 * Daily limits beside the per-minute ones in guard.ts: a share per person and
 * a total for everyone, so the free quotas behind Sapor last the whole day.
 *
 * The counts live in Postgres (DATABASE_URL), shared by all server instances.
 * Without a database, or while it can't be reached, each instance counts for
 * itself. A person is a keyed hash of the network address, never the address,
 * and rows older than a week are deleted.
 *
 *   LIMITS   override, "name=per person/everyone", e.g. LIMITS=plan=40/200,parse=60/300
 *   AI_OFF   1 pauses all lookups (redeploy to apply)
 */
export type Daily = "plan" | "parse" | "resolve" | "photo";
// One plan is up to three model calls and one parse is one, inside Groq's 1,000 a day.
const DAILY: Record<Daily, [person: number, everyone: number]> = {
  plan: [40, 200],
  parse: [60, 300],
  resolve: [100, 500],
  photo: [300, 1000],
};
for (const [, name, person, everyone] of (process.env.LIMITS ?? "").matchAll(/(plan|parse|resolve|photo)=(\d+)\/(\d+)/g)) {
  DAILY[name as Daily] = [Number(person), Number(everyone)];
}
const OFF = /^(1|on|true|yes)$/i.test(process.env.AI_OFF ?? "");

const BACK = "It starts again after midnight (IST).";
const USED: Record<Daily, string> = {
  plan: `Sapor has planned all the tables it can for today. ${BACK}`,
  parse: `Reading messages is used up for today. You can still add people and what they love by hand. ${BACK}`,
  resolve: `Sapor has looked up all the names it can for today. ${BACK}`,
  photo: "No photos right now.",
};

const today = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);

/** Vercel sets x-forwarded-for itself, so a caller can't choose it. An IPv6 home (a /64) is one person. */
export function person(req: Request) {
  let ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  if (ip.includes(":") && !ip.includes(".")) {
    const [head, tail] = ip.split("::");
    const a = head.split(":").filter(Boolean);
    const b = (tail ?? "").split(":").filter(Boolean);
    const zeros = tail === undefined ? 0 : Math.max(0, 8 - a.length - b.length);
    ip = [...a, ...Array<string>(zeros).fill("0"), ...b].slice(0, 4).map((x) => parseInt(x, 16).toString(16)).join(":");
  }
  return createHmac("sha256", process.env.DATABASE_URL || "local").update(ip).digest("hex").slice(0, 20);
}

let sql: ReturnType<typeof postgres> | undefined;
let ready: Promise<unknown> | undefined;
let retryAt = 0;

function connect() {
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.delete("channel_binding"); // a libpq setting; this client would send it on as a server setting
  sql = postgres(url.href, { max: 2, prepare: false, connect_timeout: 4, idle_timeout: 20, onnotice: () => {} });
  ready = sql`create table if not exists usage_counts (day date not null, name text not null, n integer not null, primary key (day, name))`;
}

type Count = { mine: number; all: number | null };

/** Adds one to the person, and to the total only while the person is inside their share. */
async function countInDatabase(day: string, name: string, who: string, share: number): Promise<Count> {
  if (!sql) connect();
  await ready;
  const [r] = await sql!<Count[]>`
    with p as (
      insert into usage_counts values (${day}, ${`${name}:${who}`}, 1)
      on conflict (day, name) do update set n = usage_counts.n + 1 returning n
    ), t as (
      insert into usage_counts select ${day}::date, ${name}, 1 from p where p.n <= ${share}
      on conflict (day, name) do update set n = usage_counts.n + 1 returning n
    )
    select p.n as mine, (select n from t) as all from p`;
  if (r.all === 1) await sql!`delete from usage_counts where day < ${day}::date - 7`;
  return r;
}

const memory = new Map<string, number>();
function countHere(day: string, name: string, who: string, share: number): Count {
  for (const k of memory.keys()) if (!k.startsWith(day)) memory.delete(k);
  const add = (k: string) => {
    const n = (memory.get(k) ?? 0) + 1;
    memory.set(k, n);
    return n;
  };
  const mine = add(`${day}:${name}:${who}`);
  return { mine, all: mine <= share ? add(`${day}:${name}`) : null };
}

/** Counts one use. Returns the text to show when today's share or total is used up, or null to go ahead. */
export async function usedUp(req: Request, name: Daily): Promise<string | null> {
  if (OFF) return "Sapor is taking a short break. Try again later.";
  const [share, everyone] = DAILY[name];
  // Previews count apart from the live site.
  const key = `sapor-${process.env.VERCEL_ENV ?? "local"}:${name}`;
  const who = person(req);
  let r: Count | undefined;
  if (process.env.DATABASE_URL && Date.now() >= retryAt) {
    try {
      r = await countInDatabase(today(), key, who, share);
    } catch (err) {
      console.error(JSON.stringify({ evt: "limits_database", error: (err as Error)?.name, code: (err as { code?: string })?.code }));
      retryAt = Date.now() + 60_000;
      void sql?.end({ timeout: 0 }).catch(() => {});
      sql = undefined;
    }
  }
  r ??= countHere(today(), key, who, share);
  if (r.all === everyone + 1) await notice(`today's total for ${name} is used up`);
  return r.all === null || r.all > everyone ? USED[name] : null;
}
