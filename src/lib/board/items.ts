import { z } from "zod";

/**
 * The shared team board (/admin/board): one row per thing one of us is waiting
 * on the other for. `owner` is whose turn it is. Table: team_board_items (054).
 */

export const BOARD_OWNERS = ["tom", "vin"] as const;
export type BoardOwner = (typeof BOARD_OWNERS)[number];
export const BOARD_STATUSES = ["open", "done"] as const;
export type BoardStatus = (typeof BOARD_STATUSES)[number];

export const BOARD_COLUMNS = "id, title, owner, link, notes, status, created_by, done_at, created_at, updated_at";

export interface BoardItem {
  id: string;
  title: string;
  owner: BoardOwner;
  link: string | null;
  notes: string;
  status: BoardStatus;
  created_by: string;
  done_at: string | null;
  created_at: string;
  updated_at: string;
}

// https only: the link is rendered as an <a href>, so javascript: and data:
// URLs must never reach the page. The table's CHECK says the same.
const httpsLink = z
  .string()
  .trim()
  .max(2000)
  .url()
  .refine((u) => u.startsWith("https://"), { message: "Links must start with https://" });

const title = z.string().trim().min(1, "Title is required").max(300);

export const createItemSchema = z
  .object({
    title,
    owner: z.enum(BOARD_OWNERS),
    link: httpsLink.nullable().optional(),
    notes: z.string().max(5000).optional(),
  })
  .strict();

export const patchItemSchema = z
  .object({
    title: title.optional(),
    owner: z.enum(BOARD_OWNERS).optional(),
    link: httpsLink.nullable().optional(),
    notes: z.string().max(5000).optional(),
    status: z.enum(BOARD_STATUSES).optional(),
    // The item's updated_at as the page last loaded it: a save made after
    // someone else's is refused (409) instead of silently erasing theirs.
    expectedUpdatedAt: z.string().max(64).datetime({ offset: true }),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 1, { message: "Nothing to update" });

export const BOARD_OWNER_LABELS: Record<BoardOwner, string> = { tom: "Tom", vin: "Vin" };
