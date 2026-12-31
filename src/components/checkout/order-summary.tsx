"use client";

import Image from "next/image";
import { Calendar, MapPin, Star, Shield, Clock, Wallet } from "lucide-react";
import { UnifiedLot } from "@/types/lot";
import { PriceBreakdown } from "@/types/checkout";
import { PromoCode, type ApplyPromoResult, type PromoLock } from "./promo-code";
import { formatDate } from "@/lib/utils";
import { currencySign } from "@/lib/fx/usd-label";
import { totalRowLabel } from "@/lib/checkout/total-label";

interface OrderSummaryProps {
  lot: UnifiedLot;
  checkIn: string;
  checkOut: string;
  /** The customer's own picks ("8:00 AM"), airport-local — required, never defaulted. */
  checkInTime: string;
  checkOutTime: string;
  priceBreakdown: PriceBreakdown;
  promoCode: string | null;
  /** The applied code's percent (shown beside the amount); null for a fixed code or none. */
  promoPercent: number | null;
  onApplyPromo: (code: string) => Promise<ApplyPromoResult>;
  onRemovePromo: () => void;
  /**
   * Locks the PromoCode widget while the PaymentIntent is being created and
   * once it exists: its amount is fixed at the vehicle→payment transition, so
   * applying or removing a promo then would change the displayed total but NOT
   * the amount Stripe charges.
   */
  promoLocked?: PromoLock;
  /**
   * DIRECT lots: the declared vehicle and the ESTIMATED amount due at the lot
   * (vehicle-surcharge plan R1/R10). Display only and never added to `Total`,
   * which stays what the card is charged.
   */
  vehicleEstimate?: {
    label: string;
    surchargeCents: number;
    surchargeTaxCents: number;
    atLotCents: number;
    /** priceBreakdown.total (online) + atLotCents, in cents. */
    tripTotalCents: number;
  } | null;
  /** Same gate as the details step's line (checkout-form `showFreeCancellation`):
   *  hidden when check-in is under two calendar days away or the lot's cutoff has
   *  passed. A next-day booking may still be cancellable; the text below says until when. */
  showFreeCancellation: boolean;
  /** Shown instead when the badge is hidden (checkout-form `shortNoticeCancelText`). */
  shortNoticeCancelText: string;
  /** Park Guard is sold on this lot, so its refund caveat applies. */
  parkGuardOffered: boolean;
  /** The lot's price is converted from Canadian dollars: every amount reads
   *  "US$" and the total row "Total (USD)". Required: no default. */
  usdLabel: boolean;
}

export function OrderSummary({
  lot,
  checkIn,
  checkOut,
  checkInTime,
  checkOutTime,
  priceBreakdown,
  promoCode,
  promoPercent,
  onApplyPromo,
  onRemovePromo,
  promoLocked = null,
  vehicleEstimate = null,
  showFreeCancellation,
  shortNoticeCancelText,
  parkGuardOffered,
  usdLabel,
}: OrderSummaryProps) {
  const sign = currencySign(usdLabel);
  const mainImage = lot.photos[0]?.url || "/placeholder-lot.jpg";

  const formatCheckoutDate = (dateStr: string) => {
    return formatDate(dateStr + "T00:00:00", {
      weekday: "short",
      month: "short",
      day: "numeric",
    });
  };

  return (
    <div className="bg-white rounded-xl shadow-lg border border-gray-200 overflow-hidden sticky top-24">
      {/* Lot Image */}
      <div className="relative h-40">
        <Image
          src={mainImage}
          alt={lot.name}
          fill
          className="object-cover"
          sizes="400px"
        />
        <div className="absolute inset-0 bg-gradient-to-t from-black/60 to-transparent" />
        <div className="absolute bottom-3 left-3 right-3">
          <h3 className="text-white font-bold text-lg leading-tight">
            {lot.name}
          </h3>
          <div className="flex items-center gap-2 mt-1">
            {lot.rating && (
              <div className="flex items-center bg-white/20 backdrop-blur px-2 py-0.5 rounded text-white text-xs">
                <Star size={12} className="fill-yellow-400 text-yellow-400 mr-1" />
                {lot.rating.toFixed(1)}
              </div>
            )}
            {lot.distanceFromAirport !== undefined && (
              <div className="flex items-center text-white/90 text-xs">
                <MapPin size={12} className="mr-1" />
                {lot.distanceFromAirport.toFixed(1)} mi from airport
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Booking Details */}
      <div className="p-4 border-b border-gray-100">
        <h4 className="font-semibold text-gray-900 mb-3">Booking Details</h4>
        <div className="space-y-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-gray-100 rounded-lg flex items-center justify-center">
              <Calendar size={18} className="text-brand-orange" />
            </div>
            <div>
              <p className="text-xs text-gray-500">Check-in</p>
              <p className="font-medium text-gray-900">{formatCheckoutDate(checkIn)} · {checkInTime}</p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-gray-100 rounded-lg flex items-center justify-center">
              <Calendar size={18} className="text-brand-orange" />
            </div>
            <div>
              <p className="text-xs text-gray-500">Check-out</p>
              <p className="font-medium text-gray-900">{formatCheckoutDate(checkOut)} · {checkOutTime}</p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-gray-100 rounded-lg flex items-center justify-center">
              <Clock size={18} className="text-brand-orange" />
            </div>
            <div>
              <p className="text-xs text-gray-500">Duration</p>
              <p className="font-medium text-gray-900">
                {priceBreakdown.days} {priceBreakdown.days === 1 ? "day" : "days"}
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* Promo Code */}
      <div className="p-4 border-b border-gray-100">
        <h4 className="font-semibold text-gray-900 mb-3">Promo Code</h4>
        <PromoCode
          appliedCode={promoCode}
          discount={priceBreakdown.discount}
          percent={promoPercent}
          onApply={onApplyPromo}
          onRemove={onRemovePromo}
          locked={promoLocked}
          usdLabel={usdLabel}
        />
      </div>

      {/* Price Breakdown */}
      <div className="p-4">
        <h4 className="font-semibold text-gray-900 mb-3">Price Summary</h4>
        <div className="space-y-2">
          <div className="flex justify-between text-sm">
            <span className="text-gray-600">
              {sign}{priceBreakdown.dailyRate.toFixed(2)} x {priceBreakdown.days}{" "}
              {priceBreakdown.days === 1 ? "day" : "days"}
            </span>
            <span className="text-gray-900">
              {sign}{priceBreakdown.subtotal.toFixed(2)}
            </span>
          </div>
          {priceBreakdown.discount > 0 && (
            <div className="flex justify-between text-sm text-green-600">
              <span>Promo Discount{promoCode && ` (${promoCode})`}</span>
              <span>-{sign}{priceBreakdown.discount.toFixed(2)}</span>
            </div>
          )}
          {priceBreakdown.fees > 0 && (
            <div className="flex justify-between text-sm">
              <span className="text-gray-600">Fees</span>
              <span className="text-gray-900">
                {sign}{priceBreakdown.fees.toFixed(2)}
              </span>
            </div>
          )}
          {priceBreakdown.serviceFee > 0 && (
            <div className="flex justify-between text-sm">
              <span className="text-gray-600">Service Fee</span>
              <span className="text-gray-900">
                {sign}{priceBreakdown.serviceFee.toFixed(2)}
              </span>
            </div>
          )}
          {priceBreakdown.protectionPlan > 0 && (
            <div className="flex justify-between text-sm">
              <span className="text-gray-600">Parking Protection</span>
              <span className="text-gray-900">
                {sign}{priceBreakdown.protectionPlan.toFixed(2)}
              </span>
            </div>
          )}
          <div className="flex justify-between text-sm">
            <span className="text-gray-600">Taxes</span>
            <span className="text-gray-900">
              {sign}{priceBreakdown.taxes.toFixed(2)}
            </span>
          </div>
          {vehicleEstimate && vehicleEstimate.atLotCents > 0 ? (
            // An oversized vehicle on a direct lot: money changes hands twice, so
            // the card charge is never labelled "Total" (it reads as the whole
            // trip). Same words as the Reserve pop-up.
            <>
              <div className="border-t border-gray-200 pt-2 mt-2">
                <div className="flex justify-between">
                  <span className="font-bold text-gray-900">{totalRowLabel(vehicleEstimate, usdLabel)}</span>
                  <span className="font-bold text-gray-900 text-xl">
                    {sign}{priceBreakdown.total.toFixed(2)}
                  </span>
                </div>
                <p className="text-xs text-gray-500">Paid by card now</p>
              </div>
              <div className="mt-3">
                <div className="flex justify-between gap-3 text-sm">
                  <span className="flex items-center gap-1 font-medium text-amber-700">
                    <Wallet size={14} />
                    Due at the lot (est.)
                  </span>
                  <span className="font-semibold text-amber-700">{sign}{(vehicleEstimate.atLotCents / 100).toFixed(2)}</span>
                </div>
                <p className="text-xs text-gray-500">
                  {vehicleEstimate.label}: {sign}{(vehicleEstimate.surchargeCents / 100).toFixed(2)} + {sign}
                  {(vehicleEstimate.surchargeTaxCents / 100).toFixed(2)} tax, paid at drop-off
                </p>
              </div>
              <div className="mt-3 pt-3 border-t border-gray-200 flex justify-between text-sm">
                <span className="font-medium text-gray-900">Trip total (est.)</span>
                <span className="font-semibold text-gray-900">{sign}{(vehicleEstimate.tripTotalCents / 100).toFixed(2)}</span>
              </div>
            </>
          ) : (
            <>
              <div className="border-t border-gray-200 pt-2 mt-2">
                <div className="flex justify-between">
                  <span className="font-bold text-gray-900">{totalRowLabel(vehicleEstimate, usdLabel)}</span>
                  <span className="font-bold text-gray-900 text-xl">
                    {sign}{priceBreakdown.total.toFixed(2)}
                  </span>
                </div>
              </div>
              {vehicleEstimate && (
                <div className="mt-3 pt-3 border-t border-gray-200 flex justify-between gap-3 text-sm">
                  <span className="text-gray-600">Vehicle</span>
                  <span className="text-gray-900 text-right">{vehicleEstimate.label}</span>
                </div>
              )}
            </>
          )}
          {priceBreakdown.dueAtLocation > 0 && (
            <div className="mt-3 pt-3 border-t border-gray-200">
              <div className="flex justify-between text-sm">
                <span className="text-gray-600">Due Now</span>
                <span className="font-medium text-gray-900">
                  {sign}{priceBreakdown.dueNow.toFixed(2)}
                </span>
              </div>
              <div className="flex justify-between text-sm mt-1">
                <span className="flex items-center gap-1 text-amber-700">
                  <Wallet size={14} />
                  Due at Location
                </span>
                <span className="font-medium text-amber-700">
                  {sign}{priceBreakdown.dueAtLocation.toFixed(2)}
                </span>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Trust Badges */}
      {showFreeCancellation && (
        <div className="px-4 pb-4">
          <div className="bg-green-50 rounded-lg p-3 flex items-center gap-2">
            <Shield size={18} className="text-green-600" />
            <div className="text-sm">
              <p className="font-medium text-green-800">Free Cancellation</p>
              <p className="text-green-600 text-xs">Up to 24 hours before check-in{parkGuardOffered && " · Park Guard plans partly non-refundable"}</p>
            </div>
          </div>
        </div>
      )}
      {!showFreeCancellation && (
        <div className="px-4 pb-4">
          <p className="text-xs text-gray-600">{shortNoticeCancelText}</p>
        </div>
      )}
    </div>
  );
}
