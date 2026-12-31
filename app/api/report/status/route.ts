import { NextResponse } from "next/server";

/** No server-side verification flow in the card-free build. See ../route.ts. */
export async function GET() {
  return NextResponse.json({ status: "unavailable" }, { status: 501 });
}
