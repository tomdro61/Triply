"use client";

import { CustomerDetails } from "@/types/checkout";
import Link from "next/link";
import { User, Mail, Phone, CalendarX, UserCheck, Lock, MailCheck } from "lucide-react";

interface CustomerDetailsStepProps {
  data: CustomerDetails;
  onChange: (data: CustomerDetails) => void;
  onNext: () => void;
  errors: Partial<Record<keyof CustomerDetails, string>>;
  /**
   * Show "Free cancellation up to 24 hours before check-in". Only when the check-in
   * is two or more calendar days away AND the lot's own clock says the cutoff hasn't
   * passed (checkoutCancelTerms). Policy: Terms §5; the server enforces the gate.
   */
  showFreeCancellation: boolean;
  /** Shown instead when the badge is hidden: the dated cutoff, the rule alone, or "Not cancellable online". */
  shortNoticeCancelText: string;
  /** Online cancellation is still open: say how, and link the policy. */
  canCancelOnline: boolean;
  /** Park Guard is sold on this lot, so its refund caveat applies. */
  parkGuardOffered: boolean;
}

export function CustomerDetailsStep({
  data,
  onChange,
  onNext,
  errors,
  showFreeCancellation,
  shortNoticeCancelText,
  canCancelOnline,
  parkGuardOffered,
}: CustomerDetailsStepProps) {
  const handleChange = (field: keyof CustomerDetails, value: string) => {
    onChange({ ...data, [field]: value });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onNext();
  };

  return (
    // data-clarity-mask: Clarity session recordings never capture what the
    // customer types here (name, email, phone, plate) — see /privacy §6.
    <form onSubmit={handleSubmit} className="space-y-4 sm:space-y-5" data-clarity-mask="true">
      <div>
        <h2 className="text-xl font-bold text-gray-900 mb-1">Your Details</h2>
        <p className="text-gray-500 text-sm">
          We'll send your booking confirmation to this email
        </p>
      </div>

      {/* Reassurance before the first field: many visitors left this step
          without touching a field, so short chips sit above the form; the
          cancellation detail stays under the button. Every line must stay
          true, read on its own (a bare "24h" reads as 24 hours after booking). */}
      <ul className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs text-gray-600">
        {showFreeCancellation && (
          <li className="flex items-start gap-1.5">
            <CalendarX className="w-3.5 h-3.5 mt-px text-green-600 shrink-0" aria-hidden="true" />
            <span>Free cancellation up to 24h before check-in</span>
          </li>
        )}
        <li className="flex items-start gap-1.5">
          <UserCheck className="w-3.5 h-3.5 mt-px text-green-600 shrink-0" aria-hidden="true" />
          <span>No account needed</span>
        </li>
        <li className="flex items-start gap-1.5">
          <Lock className="w-3.5 h-3.5 mt-px text-green-600 shrink-0" aria-hidden="true" />
          <span>Secure payment by Stripe</span>
        </li>
        <li className="flex items-start gap-1.5">
          <MailCheck className="w-3.5 h-3.5 mt-px text-green-600 shrink-0" aria-hidden="true" />
          <span>Confirmation emailed instantly</span>
        </li>
      </ul>

      {/* Email */}
      <div>
        <label className="block text-sm font-medium text-gray-700 mb-1">
          Email Address *
        </label>
        <div className="relative">
          <Mail
            size={18}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400"
          />
          <input
            type="email"
            data-funnel-field="email"
            value={data.email}
            onChange={(e) => handleChange("email", e.target.value)}
            className={`w-full pl-10 pr-4 py-3 border rounded-lg focus:ring-2 focus:ring-brand-orange focus:border-transparent outline-none transition-colors ${
              errors.email ? "border-red-500" : "border-gray-300"
            }`}
            placeholder="john@example.com"
            required
          />
        </div>
        {errors.email && (
          <p className="text-red-500 text-xs mt-1">{errors.email}</p>
        )}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {/* First Name */}
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">
            First Name *
          </label>
          <div className="relative">
            <User
              size={18}
              className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400"
            />
            <input
              type="text"
              data-funnel-field="firstName"
              value={data.firstName}
              onChange={(e) => handleChange("firstName", e.target.value)}
              className={`w-full pl-10 pr-4 py-3 border rounded-lg focus:ring-2 focus:ring-brand-orange focus:border-transparent outline-none transition-colors ${
                errors.firstName ? "border-red-500" : "border-gray-300"
              }`}
              placeholder="John"
              required
            />
          </div>
          {errors.firstName && (
            <p className="text-red-500 text-xs mt-1">{errors.firstName}</p>
          )}
        </div>

        {/* Last Name */}
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">
            Last Name *
          </label>
          <div className="relative">
            <User
              size={18}
              className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400"
            />
            <input
              type="text"
              data-funnel-field="lastName"
              value={data.lastName}
              onChange={(e) => handleChange("lastName", e.target.value)}
              className={`w-full pl-10 pr-4 py-3 border rounded-lg focus:ring-2 focus:ring-brand-orange focus:border-transparent outline-none transition-colors ${
                errors.lastName ? "border-red-500" : "border-gray-300"
              }`}
              placeholder="Doe"
              required
            />
          </div>
          {errors.lastName && (
            <p className="text-red-500 text-xs mt-1">{errors.lastName}</p>
          )}
        </div>
      </div>

      {/* Phone */}
      <div>
        <label className="block text-sm font-medium text-gray-700 mb-1">
          Phone Number *
        </label>
        <p id="phone-why" className="text-gray-500 text-xs -mt-0.5 mb-1">
          For booking updates and shuttle coordination
        </p>
        <div className="relative">
          <Phone
            size={18}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400"
          />
          <input
            type="tel"
            aria-describedby="phone-why"
            data-funnel-field="phone"
            value={data.phone}
            onChange={(e) => handleChange("phone", e.target.value)}
            className={`w-full pl-10 pr-4 py-3 border rounded-lg focus:ring-2 focus:ring-brand-orange focus:border-transparent outline-none transition-colors ${
              errors.phone ? "border-red-500" : "border-gray-300"
            }`}
            placeholder="(555) 123-4567"
            required
          />
        </div>
        {errors.phone && (
          <p className="text-red-500 text-xs mt-1">{errors.phone}</p>
        )}
      </div>

      <button
        type="submit"
        className="w-full bg-brand-orange text-white font-bold py-3.5 rounded-lg hover:bg-orange-600 transition-all shadow-md active:scale-[0.98]"
      >
        Continue to Vehicle Info
      </button>


      {(showFreeCancellation || canCancelOnline) && (
        <p className="text-xs text-gray-500">
          {showFreeCancellation ? "Free cancellation up to 24 hours before check-in" : shortNoticeCancelText.replace(/\.$/, "")}.
          {" "}Cancel online from your Triply account (booking as a guest? sign up later with this email).
          {showFreeCancellation && parkGuardOffered && " Park Guard protection plans are partly non-refundable."}{" "}
          <Link
            href="/terms#cancellation"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Cancellation policy (opens in a new tab)"
            className="underline hover:text-gray-700"
          >
            Policy
          </Link>
        </p>
      )}
      {!showFreeCancellation && !canCancelOnline && (
        <p className="text-xs text-gray-500">{shortNoticeCancelText}</p>
      )}
    </form>
  );
}
