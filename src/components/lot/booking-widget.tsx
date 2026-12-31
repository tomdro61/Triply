"use client";

import { useState, useMemo, useEffect } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import {
  Shield,
  Share2,
  Clock,
  ChevronDown,
  Wallet,
  AlertCircle,
} from "lucide-react";
import { DateRangePicker } from "@/components/ui/date-picker";
import { maxAdvanceBookingDate } from "@/lib/booking-window";
import { format, parse } from "date-fns";
import { Calendar as CalendarIcon } from "lucide-react";
import { UnifiedLot } from "@/types/lot";
import { trackLotView, trackBookingTimeChange } from "@/lib/analytics/gtag";
import { priceViewFromPricing } from "@/lib/pricing/price-view";
import { useLivePrice } from "./use-live-price";
import { isUnavailable, shownPrice } from "./shown-price";
import { PriceHeadline } from "./price-headline";
import { PriceBreakdown } from "./price-breakdown";
import { PriceFooter } from "./price-footer";
import { bookableCheckinTimes, stillBookableCheckinTime } from "@/lib/utils/time";
import { VehicleSizeModal } from "./vehicle-size-modal";
import { directReserveQuote, surchargeRangeText } from "@/lib/direct/vehicle-display";
import { shuttleStatus, shuttleTimeWarning } from "@/lib/lots/shuttle-status";
import { freeCancelText, freeCancelWindow } from "@/lib/cancellation/free-cancel-window";
import { isUsdLabelled } from "@/lib/fx/usd-label";

interface BookingWidgetProps {
  lot: UnifiedLot;
  initialCheckIn: string;
  initialCheckOut: string;
  initialCheckInTime?: string;
  initialCheckOutTime?: string;
  /** The airport's IANA timezone, to hide check-in slots already past today. */
  airportTimeZone?: string;
}

const timeOptions = [
  "12:00 AM",
  "12:30 AM",
  "1:00 AM",
  "1:30 AM",
  "2:00 AM",
  "2:30 AM",
  "3:00 AM",
  "3:30 AM",
  "4:00 AM",
  "4:30 AM",
  "5:00 AM",
  "5:30 AM",
  "6:00 AM",
  "6:30 AM",
  "7:00 AM",
  "7:30 AM",
  "8:00 AM",
  "8:30 AM",
  "9:00 AM",
  "9:30 AM",
  "10:00 AM",
  "10:30 AM",
  "11:00 AM",
  "11:30 AM",
  "12:00 PM",
  "12:30 PM",
  "1:00 PM",
  "1:30 PM",
  "2:00 PM",
  "2:30 PM",
  "3:00 PM",
  "3:30 PM",
  "4:00 PM",
  "4:30 PM",
  "5:00 PM",
  "5:30 PM",
  "6:00 PM",
  "6:30 PM",
  "7:00 PM",
  "7:30 PM",
  "8:00 PM",
  "8:30 PM",
  "9:00 PM",
  "9:30 PM",
  "10:00 PM",
  "10:30 PM",
  "11:00 PM",
  "11:30 PM",
];

export function BookingWidget({
  lot,
  initialCheckIn,
  initialCheckOut,
  initialCheckInTime = "",
  initialCheckOutTime = "",
  airportTimeZone,
}: BookingWidgetProps) {
  const router = useRouter();

  useEffect(() => {
    trackLotView({ id: lot.id, name: lot.name, price: lot.pricing?.minPrice, surface: "lot_page" });
  }, [lot.id, lot.name, lot.pricing?.minPrice]);

  const [checkIn, setCheckIn] = useState(initialCheckIn);
  const [checkOut, setCheckOut] = useState(initialCheckOut);
  const [checkInTime, setCheckInTime] = useState(initialCheckInTime);
  // A link's check-out time counts only if it is one of the picker's options
  // ("08:00 AM" or "14:00" from an old link reads as unselected, like a passed
  // check-in time) — anything else would reach the quote and checkout malformed.
  const [checkOutTime, setCheckOutTime] = useState(timeOptions.includes(initialCheckOutTime) ? initialCheckOutTime : "");

  // For a check-in today, hide slots already past (or inside the lot's notice
  // period) at the airport: ResLab refuses them at checkout. A pre-filled time
  // that has passed (an old link) reads as unselected, so the times gate below
  // keeps Reserve off until the customer picks a real one.
  // Re-evaluated every minute so a slot that passes while the page sits open
  // drops out of the list (Reserve re-checks at click time too). Null until
  // mounted: the server render and hydration show the same full list, and the
  // filter applies on the client only — no hydration mismatch at a slot edge.
  const [clock, setClock] = useState<number | null>(null);
  useEffect(() => {
    setClock(Date.now());
    const id = setInterval(() => setClock(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  const checkInTimeOptions = useMemo(
    () =>
      bookableCheckinTimes(timeOptions, checkIn, airportTimeZone, lot.hoursBeforeReservation, clock === null ? null : new Date(clock)),
    [checkIn, airportTimeZone, lot.hoursBeforeReservation, clock]
  );
  const selectedCheckInTime = checkInTimeOptions.includes(checkInTime) ? checkInTime : "";

  // The lot's pre-tax daily rate without our service fee — shown only when the
  // lot has no total at all, and then without the "included" line.
  const price = lot.pricing?.minPrice ?? 0;

  // The price the page was loaded with (the URL's dates, at the page's pricing
  // times). Once the customer has picked both times, a live quote for the stay
  // on screen replaces it — the total checkout will charge, before protection.
  const loadedView = useMemo(
    () => priceViewFromPricing(lot.pricing, lot.dueAtLocationAmount),
    [lot.pricing, lot.dueAtLocationAmount]
  );
  // Reserve is off unless `lot.checkoutOpen` — resolved on the server by
  // isDirectCheckoutOpen() (DIRECT_BOOKING_OPEN, or DIRECT_CHECKOUT_PREVIEW on
  // preview/staging/dev). /api/checkout/lot refuses them too, so this is the
  // courteous gate, not the only one.
  const bookingNotOpenYet = lot.source === "direct" && !lot.checkoutOpen;
  const live = useLivePrice({
    lotId: lot.id,
    checkIn,
    checkOut,
    checkInTime: selectedCheckInTime,
    checkOutTime,
    pricedCheckIn: initialCheckIn,
    pricedCheckOut: initialCheckOut,
    enabled: !bookingNotOpenYet,
    fxRateId: lot.fxRateId,
  });
  const shown = shownPrice(live, loadedView, price);

  // The real promise for the chosen check-in: dated cutoff, or "not cancellable
  // online" once inside 24 h (lib/cancellation/free-cancel-window.ts). The
  // clock stays null until mount: the server render states only the rule.
  const cancelWindow = freeCancelWindow(
    checkIn,
    selectedCheckInTime,
    lot.timeZone,
    clock === null ? null : new Date(clock)
  );
  const cancellationText = freeCancelText(cancelWindow);

  const timesMissing = !selectedCheckInTime || !checkOutTime;
  // Same warning as the search slider when a time is outside shuttle hours.
  const shuttleWarning = shuttleTimeWarning(shuttleStatus(lot.shuttleInfo?.summary), selectedCheckInTime, checkOutTime);
  // Direct lots bill 24-hour days from the dates AND times on screen, so the
  // minimum stay is checked against a fresh count (review R12, same as the
  // search slider). null until both times are set (timesMissing covers that).
  // ResLab lots use the billed days of the price on screen; while none is
  // showing (loading, failed) the count is unknown and Reserve isn't blocked
  // on it — counting calendar nights would under-count and block valid stays.
  const directQuote =
    lot.source === "direct"
      ? directReserveQuote({
          rateCents: Math.round(price * 100),
          taxRatePercent: lot.pricing?.taxValue ?? 0,
          checkIn,
          checkInTime: selectedCheckInTime,
          checkOut,
          checkOutTime,
        })
      : null;
  let stayDays: number | null = null;
  if (lot.source === "direct") stayDays = directQuote?.days ?? null;
  else if (shown.kind === "view") stayDays = shown.view.days;
  const belowMinDays = lot.minimumBookingDays && stayDays !== null ? stayDays < lot.minimumBookingDays : false;
  const soldOutForStay = isUnavailable(live);
  // When ResLab has refused the stay (Reserve is already off), a short stay is
  // the likely reason: calendar nights may name it. Message only — never a
  // block, since calendar nights can under-count the billed days.
  const calendarDays =
    checkIn && checkOut
      ? Math.max(1, Math.round((Date.parse(checkOut) - Date.parse(checkIn)) / 86_400_000))
      : null;
  const minStayHintDays = stayDays ?? (live.kind === "not_bookable" ? calendarDays : null);
  const reserveDisabled = timesMissing || belowMinDays || bookingNotOpenYet || soldOutForStay;
  const reserveDisabledReason = bookingNotOpenYet
    ? "Online booking for this lot opens soon"
    : timesMissing
      ? "Select check-in and check-out times"
      : belowMinDays
        ? `Minimum ${lot.minimumBookingDays} days required`
        : soldOutForStay
          ? "Not available for these dates and times"
          : undefined;

  // Direct lots with oversized-vehicle surcharges ask for the vehicle size in a
  // pop-up BEFORE checkout (vehicle-surcharge plan §1.4). Every other lot:
  // Reserve goes straight to checkout, exactly as before.
  const vehicleSurcharges = lot.source === "direct" ? (lot.vehicleSurcharges ?? []) : [];
  const asksVehicleSize = vehicleSurcharges.length > 0;
  const [vehicleModalOpen, setVehicleModalOpen] = useState(false);
  const surchargeNotice = asksVehicleSize ? surchargeRangeText(vehicleSurcharges) : null;

  /** The check-in slot may have passed while the page (or pop-up) sat open. */
  const checkinStillBookable = (): boolean => {
    if (stillBookableCheckinTime(selectedCheckInTime, timeOptions, checkIn, airportTimeZone, lot.hoursBeforeReservation)) return true;
    setCheckInTime("");
    setClock(Date.now());
    return false;
  };

  const goToCheckout = (vehicleSize?: string) => {
    const params = new URLSearchParams({
      lot: lot.id,
      checkin: checkIn,
      checkout: checkOut,
      checkinTime: selectedCheckInTime,
      checkoutTime: checkOutTime,
    });
    if (vehicleSize) params.set("vehicleSize", vehicleSize);
    router.push(`/checkout?${params.toString()}`);
  };

  const handleReserve = () => {
    if (reserveDisabled) return;
    // The list refreshes once a minute; re-check against the clock now so a
    // slot that passed since then never reaches checkout.
    if (!checkinStillBookable()) return;
    if (asksVehicleSize) {
      setVehicleModalOpen(true);
      return;
    }
    goToCheckout();
  };

  const handleVehicleSizeContinue = (vehicleSize: string) => {
    // Re-checked on Continue too: the pop-up can sit open past a slot.
    if (!checkinStillBookable()) {
      setVehicleModalOpen(false);
      return;
    }
    goToCheckout(vehicleSize);
  };

  const [copied, setCopied] = useState(false);

  const handleShare = async () => {
    const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
    if (isMobile && navigator.share) {
      try {
        await navigator.share({
          title: lot.name,
          text: `Check out ${lot.name} for airport parking!`,
          url: window.location.href,
        });
      } catch {
        // User cancelled or error
      }
    } else {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);

  return (
    <>
    {/* Mobile-only Sticky Footer — rendered via portal to escape parent stacking context */}
    {mounted && createPortal(
      <div
        className="lg:hidden"
        style={{
          position: "fixed",
          bottom: 0,
          left: 0,
          right: 0,
          zIndex: 9998,
          borderTop: "1px solid #e5e7eb",
          padding: "12px 16px",
          backgroundColor: "white",
          boxShadow: "0 -4px 6px -1px rgba(0,0,0,0.05)",
        }}
      >
      <div style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 16,
        }}>
        <PriceFooter shown={shown} dailyRate={price} usdLabel={isUsdLabelled(lot)} />
        <button
          onClick={handleReserve}
          disabled={reserveDisabled}
          title={reserveDisabledReason}
          className="bg-brand-orange text-white font-bold py-2.5 px-6 rounded-lg shadow-md hover:bg-orange-600 transition-all active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed"
        >
          Reserve Now
        </button>
      </div>
      </div>,
      document.body
    )}

    <div className="bg-white rounded-xl shadow-lg border border-gray-200 p-6 sticky top-24">
      {/* Price Header */}
      <div className="mb-6" aria-live="polite">
        <PriceHeadline shown={shown} dailyRate={price} usdLabel={isUsdLabelled(lot)} />
      </div>

      {bookingNotOpenYet && (
        <div className="flex items-start gap-2 mb-4 p-3 bg-blue-50 border border-blue-200 rounded-lg">
          <AlertCircle size={18} className="text-blue-600 flex-shrink-0 mt-0.5" />
          <div className="text-sm">
            <span className="font-semibold text-blue-800">Online booking opens soon</span>
            <p className="text-blue-700 text-xs mt-0.5">
              This lot is new to Triply. Check back shortly to reserve it online.
            </p>
          </div>
        </div>
      )}

      {/* Pay at Location Indicator */}
      {lot.dueAtLocation && (
        <div className="flex items-start gap-2 mb-4 p-3 bg-amber-50 border border-amber-200 rounded-lg">
          <Wallet size={18} className="text-amber-600 flex-shrink-0 mt-0.5" />
          <div className="text-sm">
            <span className="font-semibold text-amber-800">Pay at Location</span>
            <p className="text-amber-700 text-xs mt-0.5">
              Payment will be collected on-site at check-in
            </p>
          </div>
        </div>
      )}

      {/* Minimum Booking Days Warning */}
      {lot.minimumBookingDays && lot.minimumBookingDays > 1 && minStayHintDays !== null && minStayHintDays < lot.minimumBookingDays && (
        <div className="flex items-start gap-2 mb-4 p-3 bg-red-50 border border-red-200 rounded-lg">
          <AlertCircle size={18} className="text-red-600 flex-shrink-0 mt-0.5" />
          <div className="text-sm">
            <span className="font-semibold text-red-800">Minimum {lot.minimumBookingDays} days required</span>
            <p className="text-red-700 text-xs mt-0.5">
              Please select at least {lot.minimumBookingDays} days for this location
            </p>
          </div>
        </div>
      )}

      {/* Date Selection */}
      <DateRangePicker
        startDate={checkIn}
        endDate={checkOut}
        onStartChange={setCheckIn}
        onEndChange={setCheckOut}
        minDate={new Date()}
        maxDate={maxAdvanceBookingDate()}
      >
        {({ startTriggerProps, endTriggerProps }) => (
          <div className="space-y-3 mb-6">
            {/* Check-in Date & Time */}
            <div className="border border-gray-200 rounded-lg p-3 hover:border-brand-orange transition-colors">
              <label className="block text-xs font-bold text-gray-500 uppercase mb-1">
                Check-in
              </label>
              <div className="flex items-center gap-2">
                <div className="flex-1">
                  <button
                    type="button"
                    ref={startTriggerProps.ref}
                    onClick={startTriggerProps.onClick}
                    className="flex items-center w-full text-left cursor-pointer text-sm font-bold"
                  >
                    <CalendarIcon size={20} className="mr-2 text-brand-blue opacity-80 flex-shrink-0" />
                    <span className={checkIn ? "text-gray-900 font-medium truncate" : "text-gray-400 truncate"}>
                      {checkIn ? format(parse(checkIn, "yyyy-MM-dd", new Date()), "MMM d, yyyy") : "Check-in date"}
                    </span>
                  </button>
                </div>
                <div className="relative w-28">
                  <Clock size={14} className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400" />
                  <select
                    value={selectedCheckInTime}
                    onChange={(e) => {
                      setCheckInTime(e.target.value);
                      trackBookingTimeChange({ surface: "lot_page", which: "checkin", time: e.target.value });
                    }}
                    className={`w-full pl-7 pr-6 py-1 border rounded text-xs font-medium appearance-none cursor-pointer ${
                      selectedCheckInTime
                        ? "bg-gray-50 border-gray-200 text-gray-900"
                        : "bg-orange-50 border-brand-orange text-gray-500"
                    }`}
                  >
                    <option value="" disabled>Select</option>
                    {checkInTimeOptions.map((time) => (
                      <option key={time} value={time}>{time}</option>
                    ))}
                  </select>
                  <ChevronDown size={12} className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
                </div>
              </div>
            </div>

            {/* Check-out Date & Time */}
            <div className="border border-gray-200 rounded-lg p-3 hover:border-brand-orange transition-colors">
              <label className="block text-xs font-bold text-gray-500 uppercase mb-1">
                Check-out
              </label>
              <div className="flex items-center gap-2">
                <div className="flex-1">
                  <button
                    type="button"
                    ref={endTriggerProps.ref}
                    onClick={endTriggerProps.onClick}
                    className="flex items-center w-full text-left cursor-pointer text-sm font-bold"
                  >
                    <CalendarIcon size={20} className="mr-2 text-brand-blue opacity-80 flex-shrink-0" />
                    <span className={checkOut ? "text-gray-900 font-medium truncate" : "text-gray-400 truncate"}>
                      {checkOut ? format(parse(checkOut, "yyyy-MM-dd", new Date()), "MMM d, yyyy") : "Check-out date"}
                    </span>
                  </button>
                </div>
                <div className="relative w-28">
                  <Clock size={14} className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400" />
                  <select
                    value={checkOutTime}
                    onChange={(e) => {
                      setCheckOutTime(e.target.value);
                      trackBookingTimeChange({ surface: "lot_page", which: "checkout", time: e.target.value });
                    }}
                    className={`w-full pl-7 pr-6 py-1 border rounded text-xs font-medium appearance-none cursor-pointer ${
                      checkOutTime
                        ? "bg-gray-50 border-gray-200 text-gray-900"
                        : "bg-orange-50 border-brand-orange text-gray-500"
                    }`}
                  >
                    <option value="" disabled>Select</option>
                    {timeOptions.map((time) => (
                      <option key={time} value={time}>{time}</option>
                    ))}
                  </select>
                  <ChevronDown size={12} className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
                </div>
              </div>
            </div>

            {checkIn && checkInTimeOptions.length === 0 && (
              <p className="text-xs text-brand-orange font-medium flex items-center gap-1">
                <AlertCircle size={12} className="flex-shrink-0" />
                No check-in times left today. Please pick a later date.
              </p>
            )}
            {timesMissing && (
              <p className="text-xs text-brand-orange font-medium flex items-center gap-1">
                <AlertCircle size={12} className="flex-shrink-0" />
                Please select check-in and check-out times
              </p>
            )}
            {shuttleWarning && (
              <p className="text-xs text-brand-orange font-medium flex items-start gap-1">
                <AlertCircle size={12} className="flex-shrink-0 mt-0.5" />
                {shuttleWarning}
              </p>
            )}
            {/* Under the times it depends on, so phones see it too (Reserve is desktop-only). */}
            <p className="text-xs text-gray-600 font-medium flex items-start gap-1">
              <Shield size={12} className={`flex-shrink-0 mt-0.5 ${cancelWindow.kind === "open" ? "text-green-500" : "text-gray-400"}`} />
              {cancellationText}
            </p>
          </div>
        )}
      </DateRangePicker>

      <PriceBreakdown
        shown={shown}
        usdLabel={isUsdLabelled(lot)}
        className="mb-6"
        note={
          surchargeNotice && (
            // Before Reserve, so the fee is never a surprise (review R10).
            <p className="mt-2 pt-2 border-t border-gray-200 text-xs text-gray-600">
              Oversized vehicles {surchargeNotice}, paid at the lot.
            </p>
          )
        }
      />

      {/* Reserve Button — hidden on mobile, sticky footer handles it */}
      <div className="hidden lg:block space-y-3">
        <button
          onClick={handleReserve}
          disabled={reserveDisabled}
          title={reserveDisabledReason}
          className="w-full bg-brand-orange text-white font-bold py-3.5 rounded-lg hover:bg-orange-600 transition-all shadow-md active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-brand-orange"
        >
          Reserve Now
        </button>
      </div>

      {/* Share */}
      <div className="mt-6 pt-6 border-t border-gray-100">
        <button
          onClick={handleShare}
          className="flex items-center text-gray-500 hover:text-gray-900 text-sm font-medium transition-colors"
        >
          <Share2 size={16} className="mr-2" /> {copied ? "Copied!" : "Share"}
        </button>
      </div>
    </div>
    {asksVehicleSize && (
      <VehicleSizeModal
        open={vehicleModalOpen}
        onOpenChange={setVehicleModalOpen}
        surcharges={vehicleSurcharges}
        rateCents={Math.round(price * 100)}
        taxRatePercent={lot.pricing?.taxValue ?? 0}
        checkIn={checkIn}
        checkInTime={selectedCheckInTime}
        checkOut={checkOut}
        checkOutTime={checkOutTime}
        onContinue={handleVehicleSizeContinue}
      />
    )}
    </>
  );
}
