"use client";

import { EventsNet } from "./eventsNet";
import type { NetClient } from "./types";

/** Drill rooms run over the Cloudflare Worker realtime server (see DEPLOY.md). Solo needs no server. */
export function createNet(): NetClient {
  return new EventsNet();
}

export * from "./types";
