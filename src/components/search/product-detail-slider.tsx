"use client";

import { useState, useMemo, useEffect, useRef } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  X,
  Star,
  MapPin,
  Check,
  ExternalLink,
  Wallet,
  ChevronLeft,
  ChevronRight,
  Clock,
  ChevronDown,
  Shield,
  AlertCircle,
} from "lucide-react";
import { DateRangePicker } from "@/components/ui/date-picker";
import { maxAdvanceBookingDate } from "@/lib/booking-window";
import { format, parse } from "date-fns";
import { Calendar as CalendarIcon } from "lucide-react";
import { UnifiedLot } from "@/types/lot";
import { getAirportByCode } from "@/config/airports";
import { priceViewFromPricing } from "@/lib/pricing/price-view";
import { useLivePrice } from "@/components/lot/use-live-price";
import { isUnavailable, shownPrice } from "@/components/lot/shown-price";
import { PriceHeadline } from "@/components/lot/price-headline";
import { PriceBreakdown } from "@/components/lot/price-breakdown";
import { PriceFooter } from "@/components/lot/price-footer";
import { bookableCheckinTimes, stillBookableCheckinTime } from "@/lib/utils/time";
import { VehicleSizeModal } from "@/components/lot/vehicle-size-modal";
import { directReserveQuote, surchargeRangeText } from "@/lib/direct/vehicle-display";
import { amenitiesBesideShuttle, shuttleStatus, shuttleTimeWarning } from "@/lib/lots/shuttle-status";
import { ShuttleChip } from "@/components/shared/shuttle-chip";
import { freeCancelText, freeCancelWindow } from "@/lib/cancellation/free-cancel-window";
import { trackBookingTimeChange, trackLotView } from "@/lib/analytics/gtag";
import { isUsdLabelled } from "@/lib/fx/usd-label";

const timeOptions = [
  "12:00 AM", "12:30 AM", "1:00 AM", "1:30 AM", "2:00 AM", "2:30 AM",
  "3:00 AM", "3:30 AM", "4:00 AM", "4:30 AM", "5:00 AM", "5:30 AM",
  "6:00 AM", "6:30 AM", "7:00 AM", "7:30 AM", "8:00 AM", "8:30 AM",
  "9:00 AM", "9:30 AM", "10:00 AM", "10:30 AM", "11:00 AM", "11:30 AM",
  "12:00 PM", "12:30 PM", "1:00 PM", "1:30 PM", "2:00 PM", "2:30 PM",
  "3:00 PM", "3:30 PM", "4:00 PM", "4:30 PM", "5:00 PM", "5:30 PM",
  "6:00 PM", "6:30 PM", "7:00 PM", "7:30 PM", "8:00 PM", "8:30 PM",
  "9:00 PM", "9:30 PM", "10:00 PM", "10:30 PM", "11:00 PM", "11:30 PM",
];

interface ProductDetailSliderProps {
  lot: UnifiedLot;
  checkIn: string;
  checkOut: string;
  checkInTime?: string;
  checkOutTime?: string;
  airportCode: string;
  onClose: () => void;
}

export function ProductDetailSlider({
  lot,
  checkIn,
  checkOut,
  checkInTime = "",
  checkOutTime = "",
  airportCode,
  onClose,
}: ProductDetailSliderProps) {
  const router = useRouter();
  // Analytics: opening this panel is a lot view (view_item), once per lot
  // shown. The page mounts the panel per opening, so that is once per opening;
  // the ref keeps React's dev-mode double effect from counting twice.
  // trackLotView never throws.
  const viewReportedRef = useRef<string | null>(null);
  useEffect(() => {
    if (viewReportedRef.current === lot.id) return;
    viewReportedRef.current = lot.id;
    trackLotView({ id: lot.id, name: lot.name, price: lot.pricing?.minPrice, surface: "search_panel" });
  }, [lot.id, lot.name, lot.pricing?.minPrice]);
  const [localCheckIn, setLocalCheckIn] = useState(checkIn);
  const [localCheckOut, setLocalCheckOut] = useState(checkOut);
  const [localCheckInTime, setLocalCheckInTime] = useState(checkInTime);
  // Only a time the picker offers counts as picked (same rule as BookingWidget).
  const [localCheckOutTime, setLocalCheckOutTime] = useState(timeOptions.includes(checkOutTime) ? checkOutTime : "");
  const [currentPhoto, setCurrentPhoto] = useState(0);

  const price = lot.pricing?.minPrice ?? 0;
  const photoCount = lot.photos.length || 1;

  // The price the search priced this lot at (`checkIn`/`checkOut` are the
  // dates that search was run for, at its pricing times). Same live
  // re-pricing as the lot page's BookingWidget.
  const loadedView = useMemo(
    () => priceViewFromPricing(lot.pricing, lot.dueAtLocationAmount),
    [lot.pricing, lot.dueAtLocationAmount]
  );

  // The airport this lot was found for; the header may show one not searched yet.
  const airport = getAirportByCode(lot.airportCode ?? airportCode);
  const amenities = amenitiesBesideShuttle(lot.amenities, lot.shuttleInfo?.summary);

  // Same rule as the lot page's BookingWidget: for a check-in today, hide
  // slots already past (or inside the lot's notice period) at the airport —
  // ResLab refuses them at checkout — and treat a passed pre-filled time as
  // unselected so the times gate keeps Reserve off.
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
      bookableCheckinTimes(timeOptions, localCheckIn, airport?.timezone, lot.hoursBeforeReservation, clock === null ? null : new Date(clock)),
    [localCheckIn, airport?.timezone, lot.hoursBeforeReservation, clock]
  );
  const selectedCheckInTime = checkInTimeOptions.includes(localCheckInTime) ? localCheckInTime : "";

  const lotDetailUrl = (() => {
    if (!airport) return "#";
    const params = new URLSearchParams({
      checkin: localCheckIn,
      checkout: localCheckOut,
    });
    if (selectedCheckInTime) params.set("checkinTime", selectedCheckInTime);
    if (localCheckOutTime) params.set("checkoutTime", localCheckOutTime);
    return `/${airport.slug}/airport-parking/${lot.slug}?${params.toString()}`;
  })();

  const timesMissing = !selectedCheckInTime || !localCheckOutTime;
  // Same gate as the lot page's BookingWidget: a direct lot is listed before
  // its checkout ships, so Reserve stays off here too (review M1).
  const bookingNotOpenYet = lot.source === "direct" && !lot.checkoutOpen;
  const live = useLivePrice({
    lotId: lot.id,
    checkIn: localCheckIn,
    checkOut: localCheckOut,
    checkInTime: selectedCheckInTime,
    checkOutTime: localCheckOutTime,
    pricedCheckIn: checkIn,
    pricedCheckOut: checkOut,
    enabled: !bookingNotOpenYet,
    fxRateId: lot.fxRateId,
  });
  const shown = shownPrice(live, loadedView, price);
  const soldOutForStay = isUnavailable(live);
  // Direct lots price in billed 24-hour days (directDays); a stay shorter than
  // the lot's minimum must not reach checkout (review R12). The lot page's
  // widget runs the same check on the same on-screen count.
  const directRateCents = Math.round((lot.pricing?.minPrice ?? 0) * 100);
  const directTaxRate = lot.pricing?.taxValue ?? 0;
  const directQuote =
    lot.source === "direct"
      ? directReserveQuote({
          rateCents: directRateCents,
          taxRatePercent: directTaxRate,
          checkIn: localCheckIn,
          checkInTime: selectedCheckInTime,
          checkOut: localCheckOut,
          checkOutTime: localCheckOutTime,
        })
      : null;
  // ResLab lots: the billed days of the price on screen (unknown while none is
  // showing — same rule as the lot page's BookingWidget).
  let stayDays: number | null = null;
  if (lot.source === "direct") stayDays = directQuote?.days ?? null;
  else if (shown.kind === "view") stayDays = shown.view.days;
  const belowMinDays = !!lot.minimumBookingDays && stayDays !== null && stayDays < lot.minimumBookingDays;
  const reserveDisabled = timesMissing || bookingNotOpenYet || belowMinDays || soldOutForStay;
  // Dated cutoff, or "not cancellable online" inside 24 h (audit item 4).
  const cancelWindow = freeCancelWindow(
    localCheckIn,
    selectedCheckInTime,
    // The lot's own zone, never the header's airport: that can be edited after the search.
    lot.timeZone,
    clock === null ? null : new Date(clock)
  );
  // Warn (never block: some lots take after-hours drop-offs) when a chosen time
  // falls outside the lot's shuttle hours (audit item 3).
  const shuttleWarning = shuttleTimeWarning(
    shuttleStatus(lot.shuttleInfo?.summary),
    selectedCheckInTime,
    localCheckOutTime
  );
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
  // pop-up BEFORE checkout (vehicle-surcharge plan §1.4); other lots unchanged.
  const vehicleSurcharges = lot.source === "direct" ? (lot.vehicleSurcharges ?? []) : [];
  const asksVehicleSize = vehicleSurcharges.length > 0;
  const [vehicleModalOpen, setVehicleModalOpen] = useState(false);
  const surchargeNotice = asksVehicleSize ? surchargeRangeText(vehicleSurcharges) : null;

  /** The check-in slot may have passed while the slider (or pop-up) sat open. */
  const checkinStillBookable = (): boolean => {
    if (stillBookableCheckinTime(selectedCheckInTime, timeOptions, localCheckIn, airport?.timezone, lot.hoursBeforeReservation)) return true;
    setLocalCheckInTime("");
    setClock(Date.now());
    return false;
  };

  const goToCheckout = (vehicleSize?: string) => {
    const params = new URLSearchParams({
      lot: lot.id,
      checkin: localCheckIn,
      checkout: localCheckOut,
      checkinTime: selectedCheckInTime,
      checkoutTime: localCheckOutTime,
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

  return (
    <div className="fixed inset-0 z-[60] flex justify-end">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/50 backdrop-blur-sm transition-opacity"
        onClick={onClose}
      />

      {/* Slider Panel */}
      <div className="relative w-full max-w-2xl bg-white h-full shadow-2xl flex flex-col transform transition-transform animate-slide-in-right overflow-hidden">
        {/* Close button (fixed position) */}
        <button
          onClick={onClose}
          className="absolute top-4 left-4 p-2 bg-white/90 backdrop-blur rounded-full shadow-md hover:bg-white transition-colors z-10"
        >
          <X size={20} className="text-gray-900" />
        </button>

        {/* Scrollable Content (image scrolls with content) */}
        <div className="flex-1 overflow-y-auto bg-white">
          {/* Image Area */}
          <div className="relative h-72 sm:h-80 group">
            <Image
              src={lot.photos[currentPhoto]?.url || "/placeholder-lot.jpg"}
              alt={lot.name}
              fill
              className="object-cover"
              sizes="(max-width: 672px) 100vw, 672px"
            />
            <div className="absolute inset-0 bg-gradient-to-t from-black/50 to-transparent opacity-60" />

            {/* Photo navigation arrows */}
            {photoCount > 1 && (
              <>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    setCurrentPhoto((prev) => (prev - 1 + photoCount) % photoCount);
                  }}
                  className="absolute left-3 top-1/2 -translate-y-1/2 p-1.5 bg-white/80 backdrop-blur rounded-full shadow hover:bg-white transition-colors"
                >
                  <ChevronLeft size={18} className="text-gray-800" />
                </button>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    setCurrentPhoto((prev) => (prev + 1) % photoCount);
                  }}
                  className="absolute right-3 top-1/2 -translate-y-1/2 p-1.5 bg-white/80 backdrop-blur rounded-full shadow hover:bg-white transition-colors"
                >
                  <ChevronRight size={18} className="text-gray-800" />
                </button>
              </>
            )}

            <div className="absolute bottom-4 right-4 bg-black/50 backdrop-blur px-3 py-1 rounded-lg text-xs font-bold text-white shadow-sm border border-white/20">
              {currentPhoto + 1}/{photoCount} Photos
            </div>
          </div>

          <div className="p-6 md:p-8 space-y-8">
          {/* Header Info */}
          <div>
            <h2 className="text-2xl font-bold text-gray-900 mb-2 leading-tight">
              {lot.name}
            </h2>
            <div className="flex items-center text-gray-500 text-sm mb-3">
              <MapPin
                size={16}
                className="mr-1 flex-shrink-0 text-brand-orange"
              />
              <span>
                {lot.distanceFromAirport !== undefined
                  ? `${lot.distanceFromAirport.toFixed(1)} mi from airport`
                  : `${lot.address}, ${lot.city}, ${lot.state}`}
              </span>
            </div>
            <div className="flex items-center space-x-4 text-sm">
              {lot.rating && (
                <div className="flex items-center">
                  <Star
                    size={16}
                    className="text-yellow-400 fill-yellow-400 mr-1"
                  />
                  <span className="font-bold text-gray-900">
                    {lot.rating.toFixed(1)}
                  </span>
                  <span className="text-gray-500 ml-1">
                    ({lot.reviewCount || 0} ratings)
                  </span>
                </div>
              )}
              <div className={`${cancelWindow.kind === "open" ? "text-green-600" : "text-gray-600"} font-medium flex items-center`}>
                {cancelWindow.kind === "open" ? (
                  <Check size={14} className="mr-1" />
                ) : (
                  <AlertCircle size={14} className="mr-1" />
                )}{" "}
                {freeCancelText(cancelWindow)}
              </div>
              <ShuttleChip shuttleInfo={lot.shuttleInfo} className="text-gray-700 font-medium flex items-center gap-1" />
            </div>
          </div>

          {/* Date & Time Selection — placed up top because Reserve is gated on the user picking times */}
          <DateRangePicker
            startDate={localCheckIn}
            endDate={localCheckOut}
            onStartChange={setLocalCheckIn}
            onEndChange={setLocalCheckOut}
            minDate={new Date()}
            maxDate={maxAdvanceBookingDate()}
          >
            {({ startTriggerProps, endTriggerProps }) => (
              <div className="space-y-3">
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
                        <span className={localCheckIn ? "text-gray-900 font-medium truncate" : "text-gray-400 truncate"}>
                          {localCheckIn ? format(parse(localCheckIn, "yyyy-MM-dd", new Date()), "MMM d, yyyy") : "Check-in date"}
                        </span>
                      </button>
                    </div>
                    <div className="relative w-28">
                      <Clock size={14} className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400" />
                      <select
                        value={selectedCheckInTime}
                        onChange={(e) => {
                          setLocalCheckInTime(e.target.value);
                          trackBookingTimeChange({ surface: "search_slider", which: "checkin", time: e.target.value });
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
                        <span className={localCheckOut ? "text-gray-900 font-medium truncate" : "text-gray-400 truncate"}>
                          {localCheckOut ? format(parse(localCheckOut, "yyyy-MM-dd", new Date()), "MMM d, yyyy") : "Check-out date"}
                        </span>
                      </button>
                    </div>
                    <div className="relative w-28">
                      <Clock size={14} className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400" />
                      <select
                        value={localCheckOutTime}
                        onChange={(e) => {
                          setLocalCheckOutTime(e.target.value);
                          trackBookingTimeChange({ surface: "search_slider", which: "checkout", time: e.target.value });
                        }}
                        className={`w-full pl-7 pr-6 py-1 border rounded text-xs font-medium appearance-none cursor-pointer ${
                          localCheckOutTime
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

                {localCheckIn && checkInTimeOptions.length === 0 && (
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
                {/* Every other reason Reserve is disabled, as visible text: a
                    `title` tooltip never shows on a phone (audit item 1). */}
                {!timesMissing && reserveDisabledReason && (
                  <p className="text-xs text-brand-orange font-medium flex items-center gap-1">
                    <AlertCircle size={12} className="flex-shrink-0" />
                    {reserveDisabledReason}
                  </p>
                )}
                {shuttleWarning && (
                  <p className="text-xs text-brand-orange font-medium flex items-start gap-1">
                    <AlertCircle size={12} className="flex-shrink-0 mt-0.5" />
                    {shuttleWarning}
                  </p>
                )}
              </div>
            )}
          </DateRangePicker>

          <hr className="border-gray-100" />

          {/* Overview / Description */}
          {lot.description && (
            <div className="bg-gray-50 rounded-xl p-6 border border-gray-100">
              <h3 className="font-bold text-gray-900 mb-2 text-lg">
                Overview
              </h3>
              <p className="text-gray-600 text-sm leading-relaxed">
                {lot.description}
              </p>
            </div>
          )}

          {/* Amenities Section */}
          {amenities.length > 0 && (
            <div>
              <h3 className="font-bold text-gray-900 mb-4 text-lg">Amenities</h3>
              <div className="grid grid-cols-2 gap-y-4 gap-x-6">
                {amenities.map((amenity) => (
                  <div key={amenity.id} className="flex items-center text-gray-700">
                    <div className="w-8 h-8 rounded-full bg-gray-50 border border-gray-100 flex items-center justify-center mr-3 shrink-0">
                      <Check size={14} className="text-brand-orange stroke-[3]" />
                    </div>
                    <span className="capitalize font-medium text-sm">
                      {amenity.displayName}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Shuttle Information */}
          {lot.shuttleInfo && (
            <div className="bg-blue-50/50 rounded-xl p-6 border border-blue-100">
              <h3 className="font-bold text-gray-900 mb-2 text-lg">
                Shuttle Information
              </h3>
              <p className="text-gray-600 text-sm leading-relaxed">
                {lot.shuttleInfo.summary}
                {lot.shuttleInfo.details && ` ${lot.shuttleInfo.details}`}
              </p>
            </div>
          )}

          {lot.directions && (
            <div className="bg-gray-50 rounded-xl p-6 border border-gray-100">
              <h3 className="font-bold text-gray-900 mb-2 text-lg">
                Directions
              </h3>
              <p className="text-gray-600 text-sm leading-relaxed">
                {lot.directions}
              </p>
            </div>
          )}

          {/* View Full Details Link */}
          <Link
            href={lotDetailUrl}
            className="text-brand-orange font-bold text-sm flex items-center hover:underline"
          >
            View full details <ExternalLink size={14} className="ml-1.5" />
          </Link>

          {/* Booking Section — dates & price breakdown */}
          <div>
            {/* Price Header */}
            <div className="mb-4" aria-live="polite">
              <PriceHeadline shown={shown} dailyRate={price} usdLabel={isUsdLabelled(lot)} />
            </div>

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

            <PriceBreakdown
              shown={shown}
              usdLabel={isUsdLabelled(lot)}
              note={
                surchargeNotice && (
                  // Before Reserve, so the fee is never a surprise (review R10).
                  <p className="mt-2 pt-2 border-t border-gray-200 text-xs text-gray-600">
                    Oversized vehicles {surchargeNotice}, paid at the lot.
                  </p>
                )
              }
            />
          </div>
          </div>
        </div>

        {/* Sticky Footer — both mobile and desktop */}
        <div className="border-t border-gray-200 px-4 py-3 bg-white shadow-[0_-4px_6px_-1px_rgba(0,0,0,0.05)] flex items-center justify-between gap-4">
          <div>
            <PriceFooter shown={shown} dailyRate={price} usdLabel={isUsdLabelled(lot)} />
          </div>
          <button
            onClick={handleReserve}
            disabled={reserveDisabled}
            title={reserveDisabledReason}
            className="bg-brand-orange text-white font-bold py-2.5 px-6 rounded-lg shadow-md hover:bg-orange-600 transition-all active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-brand-orange"
          >
            Reserve Now
          </button>
        </div>
      </div>
      {asksVehicleSize && (
        <VehicleSizeModal
          open={vehicleModalOpen}
          onOpenChange={setVehicleModalOpen}
          surcharges={vehicleSurcharges}
          rateCents={directRateCents}
          taxRatePercent={directTaxRate}
          checkIn={localCheckIn}
          checkInTime={selectedCheckInTime}
          checkOut={localCheckOut}
          checkOutTime={localCheckOutTime}
          onContinue={handleVehicleSizeContinue}
        />
      )}
    </div>
  );
}
