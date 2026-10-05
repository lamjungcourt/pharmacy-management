import type { ReactNode } from "react";
import { guardChangePasswordPage } from "@/lib/authz";

// Deliberately does NOT redirect based on mustChangePassword (this IS that page) and requires no
// module permission — just a valid session. See lib/authz.ts's guardChangePasswordPage.
export default async function Layout({ children }: { children: ReactNode }) {
  await guardChangePasswordPage();
  return <>{children}</>;
}
