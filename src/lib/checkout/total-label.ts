import { money } from "@/lib/fx/usd-label";

/** The part of a direct lot's vehicle estimate these helpers read. */
interface AtLotEstimate {
  atLotCents: number;
}

/** A direct lot's oversized-vehicle surcharge, paid at drop-off. */
function hasAtLotCharge(vehicleEstimate: AtLotEstimate | null): vehicleEstimate is AtLotEstimate {
  return vehicleEstimate != null && vehicleEstimate.atLotCents > 0;
}

/**
 * The total-row label for the order summary and the trip strip. When a direct
 * lot collects a vehicle surcharge at drop-off, `total` is only the card
 * charge, so it reads "Charged today" (direct lots are never converted, so
 * that label has no "(USD)"). Elsewhere `total` is the whole trip, including
 * any part of the price a lot collects itself.
 */
export function totalRowLabel(vehicleEstimate: AtLotEstimate | null, usdLabel: boolean): string {
  if (hasAtLotCharge(vehicleEstimate)) return "Charged today";
  return usdLabel ? "Total (USD)" : "Total";
}

export interface TripStripPrice {
  totalLabel: string;
  /** The total as shown ("$123.40" / "US$123.40"); null until the page has a priced load (see isPricedLoad). */
  totalText: string | null;
  /**
   * The at-lot part: "+ $X due at the lot (est.)" (a direct lot's vehicle
   * surcharge) or "$A due now, $B at the lot" (a ResLab lot that collects part
   * of the price). null when nothing is due at the lot, or with no total.
   */
  atLotNote: string | null;
}

/**
 * What the details step's trip strip shows: the order summary's total, label
 * and split, from the same price breakdown, so the two never disagree. Any
 * amount the summary shows as due at the lot is shown here too.
 */
export function tripStripPrice(input: {
  /** isPricedLoad(costData): a real server price. Not a missing load, and not the fallback the checkout GET
   *  builds from the search estimate when ResLab's cost call fails: the POST re-prices from ResLab, so the
   *  amount charged can differ from that estimate. */
  priced: boolean;
  priceBreakdown: { total: number; dueNow: number; dueAtLocation: number };
  vehicleEstimate: AtLotEstimate | null;
  usdLabel: boolean;
}): TripStripPrice {
  const { priced, priceBreakdown: p, vehicleEstimate, usdLabel } = input;
  const totalLabel = totalRowLabel(vehicleEstimate, usdLabel);
  if (!priced) return { totalLabel, totalText: null, atLotNote: null };
  let atLotNote: string | null = null;
  if (hasAtLotCharge(vehicleEstimate)) {
    atLotNote = `+ ${money(vehicleEstimate.atLotCents / 100, usdLabel)} due at the lot (est.)`;
  } else if (p.dueAtLocation > 0) {
    atLotNote = `${money(p.dueNow, usdLabel)} due now, ${money(p.dueAtLocation, usdLabel)} at the lot`;
  }
  return { totalLabel, totalText: money(p.total, usdLabel), atLotNote };
}
