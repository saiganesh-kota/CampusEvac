import { NextResponse } from "next/server";

/**
 * Card-free build: no cloud narration endpoint. Scripted lines play from
 * pre-rendered clips in public/voice and situational lines use the browser's
 * speechSynthesis (see app/simulation/narration.ts). This stub keeps the old
 * URL answering honestly instead of 404ing.
 */
export async function POST() {
  return NextResponse.json(
    { error: "narration is client-side in this build (pre-rendered clips + speechSynthesis)" },
    { status: 501 },
  );
}
