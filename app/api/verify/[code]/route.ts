import { NextResponse } from "next/server";

/**
 * Card-free build: the advisory drill-record check lives on the realtime
 * server (GET {NEXT_PUBLIC_REALTIME_URL}/verify/{code}). This stub keeps the
 * old URL answering honestly; the client no longer calls it.
 */
export async function GET() {
  return NextResponse.json(
    { verified: false, reason: "persistence-off", hint: "use the realtime server /verify endpoint" },
    { status: 501 },
  );
}
