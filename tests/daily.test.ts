import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    lines.push(body);
    res.end();
  });
});
const lines: string[] = [];
const from = (ip: string) => new Request("http://sapor.test/api/plan", { headers: { "x-forwarded-for": ip } });

let copy = 0;
/** Loads the module fresh with these settings, like a new server instance. */
async function instance(env: Record<string, string>) {
  for (const k of ["LIMITS", "AI_OFF", "DATABASE_URL"]) delete process.env[k];
  Object.assign(process.env, env);
  copy += 1;
  return (await import(`../src/lib/daily.ts?copy=${copy}`)) as typeof import("../src/lib/daily.ts");
}

test.before(async () => {
  await new Promise<void>((r) => server.listen(0, r));
  process.env.ALERT_URL = `http://localhost:${(server.address() as { port: number }).port}/`;
});
test.after(() => server.close());

test("a share per person, a total for everyone, one alert", async () => {
  const s = await instance({ LIMITS: "plan=2/3" });
  assert.deepEqual([await s.usedUp(from("10.0.0.1"), "plan"), await s.usedUp(from("10.0.0.1"), "plan")], [null, null]);
  assert.match((await s.usedUp(from("10.0.0.1"), "plan")) ?? "", /after midnight/);
  assert.equal(await s.usedUp(from("10.0.0.2"), "plan"), null); // the refused try did not count for everyone
  for (const ip of ["10.0.0.3", "10.0.0.4"]) assert.ok(await s.usedUp(from(ip), "plan"));
  assert.equal(await s.usedUp(from("10.0.0.1"), "parse"), null); // other parts have their own count
  assert.deepEqual(lines, ["Sapor (local): today's total for plan is used up"]);
});

test("the switch pauses every lookup", async () => {
  const s = await instance({ AI_OFF: "1" });
  assert.match((await s.usedUp(from("10.0.0.1"), "resolve")) ?? "", /short break/);
});

test("one IPv6 home is one person", async () => {
  const s = await instance({});
  assert.equal(s.person(from("2001:db8:1:2::9")), s.person(from("2001:0db8:1:2:aaaa:bbbb:cccc:1")));
  assert.notEqual(s.person(from("2001:db8:1:2::9")), s.person(from("2001:db8:1:3::9")));
});

test("counts on its own while the database is away", async () => {
  const s = await instance({ LIMITS: "plan=1/9", DATABASE_URL: "postgresql://nobody@127.0.0.1:1/none" });
  assert.equal(await s.usedUp(from("10.0.0.5"), "plan"), null);
  assert.ok(await s.usedUp(from("10.0.0.5"), "plan"));
});

test("a crash line holds the type and the route, not the message", async () => {
  const { crash } = await import("../src/lib/alert.ts");
  lines.length = 0;
  for (let i = 0; i < 2; i++) await crash(new TypeError("Riya loves mango"), "/api/plan");
  assert.deepEqual(lines, ["Sapor (local): TypeError in /api/plan"]);
});

const db = process.env.TEST_DATABASE_URL;
test("all instances share one count in Postgres", { skip: !db && "TEST_DATABASE_URL is not set" }, async () => {
  const { default: postgres } = await import("postgres");
  const sql = postgres(db!, { onnotice: () => {} });
  await sql`drop table if exists usage_counts`;
  const env = { LIMITS: "plan=10/15", DATABASE_URL: `${db}?channel_binding=prefer` };
  const one = await instance(env);
  const two = await instance(env);
  assert.equal(await one.usedUp(from("203.0.113.77"), "plan"), null); // creates the table
  const go = async (n: number, ip: string) =>
    (await Promise.all(Array.from({ length: n }, (_, i) => (i % 2 ? one : two).usedUp(from(ip), "plan")))).filter((x) => x === null).length;
  assert.equal(await go(40, "203.0.113.77"), 9);
  assert.equal(await go(10, "203.0.113.78"), 5);
  const rows = await sql<{ name: string }[]>`select name from usage_counts`;
  assert.ok(!rows.some((r) => r.name.includes("203.0.113")));
  await sql.end();
});
