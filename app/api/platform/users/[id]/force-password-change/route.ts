import { NextResponse } from "next/server";
import { requireSuperAdmin } from "@/lib/tenant";
import { apiError } from "@/lib/api-error";
import { forcePasswordChange, parseId } from "@/lib/user-admin";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const sa = await requireSuperAdmin();
    const id = parseId((await params).id);
    return NextResponse.json({ user: await sa.db.$transaction((tx) => forcePasswordChange(tx, sa, id, req)) });
  } catch (e) {
    return apiError(e);
  }
}
