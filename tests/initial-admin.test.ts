// Production security: the first Pharmacy Admin is never created with a publicly known
// default password in production (lib/initial-admin.ts, used by `npm run db:seed`).
import { describe, expect, it } from "vitest";
import { DEV_ADMIN_PASSWORD, initialAdminPassword } from "@/lib/initial-admin";

describe("first Pharmacy Admin password", () => {
  it("development and tests keep the documented default", () => {
    expect(initialAdminPassword({ NODE_ENV: "development" })).toEqual({ password: DEV_ADMIN_PASSWORD, usedDefault: true });
    expect(initialAdminPassword({ NODE_ENV: "test" })).toEqual({ password: "admin123", usedDefault: true });
    expect(initialAdminPassword({ NODE_ENV: "development", ADMIN_INITIAL_PASSWORD: "Shop#Admin2026" })).toEqual({ password: "Shop#Admin2026", usedDefault: false });
  });

  it("production requires ADMIN_INITIAL_PASSWORD: 12+ characters, not the default", () => {
    expect(() => initialAdminPassword({ NODE_ENV: "production" })).toThrow(/set ADMIN_INITIAL_PASSWORD/);
    expect(() => initialAdminPassword({ NODE_ENV: "production", ADMIN_INITIAL_PASSWORD: "" })).toThrow(/set ADMIN_INITIAL_PASSWORD/);
    expect(() => initialAdminPassword({ NODE_ENV: "production", ADMIN_INITIAL_PASSWORD: "admin123" })).toThrow(/at least 12 characters/);
    expect(() => initialAdminPassword({ NODE_ENV: "production", ADMIN_INITIAL_PASSWORD: "Short#2026" })).toThrow(/at least 12 characters/);
    expect(initialAdminPassword({ NODE_ENV: "production", ADMIN_INITIAL_PASSWORD: "Long#Enough#2026" })).toEqual({ password: "Long#Enough#2026", usedDefault: false });
  });

  it("anywhere: fewer than 8 characters is refused", () => {
    expect(() => initialAdminPassword({ NODE_ENV: "development", ADMIN_INITIAL_PASSWORD: "abc" })).toThrow(/at least 8 characters/);
  });
});
