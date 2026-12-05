// Runs once before the test suite:
//   1. generates a test-only Prisma client (Rust-free "client" engine + pg driver
//      adapter) from prisma/schema.prisma into node_modules/.cache/pms-test/client;
//   2. wipes the TEST database and applies every migration in prisma/migrations, so
//      the tests run against exactly the schema the migrations produce.
import { execSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";

const root = join(__dirname, "..");

function sameDb(a: string, b: string) {
  try {
    const x = new URL(a), y = new URL(b);
    return x.hostname === y.hostname && (x.port || "5432") === (y.port || "5432") && x.pathname === y.pathname;
  } catch {
    return false;
  }
}

export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("Set TEST_DATABASE_URL to a disposable PostgreSQL database (its name must contain 'test').");
  const u = new URL(url);
  const dbName = u.pathname.replace(/^\//, "");
  // The suite DROPS and recreates the schema: only ever a clearly named, local, throw-away
  // database. "test" must be its own word (pharmacy_test, test-db) — "pharmacy_latest" is refused.
  if (!/(^|[_-])test([_-]|$)/i.test(dbName)) throw new Error(`Refusing to run tests against "${dbName}": the database name must contain the word "test" (e.g. pharmacy_test).`);
  if (process.env.DATABASE_URL && sameDb(process.env.DATABASE_URL, url)) throw new Error("Refusing to run tests: TEST_DATABASE_URL points at the application's DATABASE_URL.");
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(u.hostname) && process.env.TEST_ALLOW_REMOTE_DB !== "1") {
    throw new Error(`Refusing to run tests against a database on "${u.hostname}": use a local throw-away database (or set TEST_ALLOW_REMOTE_DB=1 deliberately).`);
  }
  return url;
}

export default async function setup() {
  const url = testDatabaseUrl();

  const outDir = join(root, "node_modules", ".cache", "pms-test");
  mkdirSync(outDir, { recursive: true });
  const schema = readFileSync(join(root, "prisma", "schema.prisma"), "utf8");
  const generator = /generator client \{[^}]*\}/;
  if (!generator.test(schema)) throw new Error("Could not find the generator block in prisma/schema.prisma");
  const testSchema = schema.replace(
    generator,
    'generator client {\n  provider   = "prisma-client-js"\n  engineType = "client"\n  output     = "./client"\n}'
  );
  writeFileSync(join(outDir, "schema.prisma"), testSchema);
  execSync(`npx prisma generate --schema "${join(outDir, "schema.prisma")}"`, {
    cwd: root,
    stdio: "pipe",
    env: { ...process.env, DATABASE_URL: url, PRISMA_HIDE_UPDATE_MESSAGE: "1" },
  });

  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
    const migrationsDir = join(root, "prisma", "migrations");
    const dirs = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    for (const d of dirs) {
      await client.query(readFileSync(join(migrationsDir, d, "migration.sql"), "utf8"));
    }
  } finally {
    await client.end();
  }
}
