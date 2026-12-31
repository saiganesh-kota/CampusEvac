import { NextResponse } from "next/server";

/**
 * Card-free build: report email, when configured, is sent by the realtime
 * server (POST {NEXT_PUBLIC_REALTIME_URL}/report via Resend). This stub keeps
 * the old URL answering honestly instead of pretending mail was sent.
 */
export async function POST() {
  return NextResponse.json(
    { error: "email-not-configured", hint: "use the realtime server /report endpoint" },
    { status: 501 },
  );
}
