import { NextResponse } from "next/server";
import { createSessionToken, SESSION_COOKIE, type SessionUser } from "./session";

export async function setSessionCookie(res: NextResponse, user: SessionUser) {
  const token = await createSessionToken(user);
  res.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 60 * 60 * 12,
  });
}

export function clearSessionCookie(res: NextResponse) {
  res.cookies.set(SESSION_COOKIE, "", { path: "/", maxAge: 0 });
}
