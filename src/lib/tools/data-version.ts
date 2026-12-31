import { createHash } from "node:crypto";
import type { ToolDataBlock } from "./types";

/** What /tools/<slug>/data.json returns. */
export interface ToolDataPayload {
  version: string;
  data: readonly ToolDataBlock[];
}

/** A short hash of a tool's data. The page and its data.json both carry it, so the runner can tell two builds apart. */
export function toolDataVersion(data: readonly ToolDataBlock[]): string {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 12);
}
