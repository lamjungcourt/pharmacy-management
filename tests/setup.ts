// Per-test-file setup: route handlers import `db` from "@/lib/prisma" and read the
// session cookie through next/headers — point both at the test environment.
import { beforeEach, vi } from "vitest";
import { resetDatabase } from "./db";
import { sessionCookie } from "./session";

vi.mock("@/lib/prisma", async () => {
  const { testDb } = await import("./db");
  return { db: testDb };
});

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (sessionCookie.token && name === "pms_session" ? { name, value: sessionCookie.token } : undefined),
  }),
  headers: async () => new Headers(sessionCookie.path ? { "x-pathname": sessionCookie.path } : {}),
}));

beforeEach(async () => {
  sessionCookie.token = null;
  sessionCookie.path = null;
  await resetDatabase();
});
