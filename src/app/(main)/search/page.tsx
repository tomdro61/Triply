"use client";

import { useState, useEffect, useMemo, useRef, Suspense } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { linkDates } from "@/lib/utils/link-date";
import { validateSearchDates } from "@/lib/booking-window";
import { Map, List } from "lucide-react";
import { Navbar } from "@/components/shared";
// Direct imports, not the "@/components/search" barrel: the barrel also
// re-exports SearchMap, which must stay out of this page's first-load bundle.
import { SearchHeader, type SearchTab } from "@/components/search/search-header";
import { SearchResultsList } from "@/components/search/search-results-list";
import { ProductDetailSlider } from "@/components/search/product-detail-slider";
import { LazySearchMap as SearchMap } from "@/components/search/lazy-search-map";
import { MobileMapCard } from "@/components/search/mobile-map-card";
import { useMediaQuery } from "@/hooks/use-media-query";
import { UnifiedLot, SortOption } from "@/types/lot";
import { getAirportByCode } from "@/config/airports";
import { bookableFirst, compareByTotal, compareByTotalDesc } from "@/lib/search/ranking";
import { NoLotsHere } from "@/components/search/no-lots-here";
import { trackSelectItem } from "@/lib/analytics/gtag";
import { trackSearch } from "@/lib/analytics/track-search";
import { searchResultFromResponse, type SearchResult, type SearchTrigger } from "@/lib/analytics/search-event";
import { deviceToday } from "@/lib/analytics/checkout-funnel";
// Park & Stay (admin-only until launch): the hook decides whether to ASK —
// signed out, it makes no request — and the slots lazy-load the switch and
// the card badge only when the access endpoint said yes. They get the raw
// URL strings only; every mapping rule lives in their lazy chunks.
import { useParkStayAccess } from "@/components/park-stay/use-park-stay-access";
import { ParkStayLotBadgeSlot, ParkStaySearchSwitchSlot, isParkStayAirport } from "@/components/park-stay/slots/search-slots";

function SearchPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const parkStayAccess = useParkStayAccess();
  // What was SEARCHED (the URL), never the header's unsubmitted edits.
  // A link's dates: a date-time keeps its date; anything unreadable reads as no
  // date, and an unreadable check-in drops the check-out too (see linkDates —
  // the raw values crashed the date fields before, TRIPLY-2D).
  const linked = linkDates(searchParams.get("checkin") ?? undefined, searchParams.get("checkout") ?? undefined);
  const urlSearch = { airport: searchParams.get("airport"), checkin: linked.checkin ?? null, checkout: linked.checkout ?? null };
  const parkStay =
    parkStayAccess.status === "visible" && isParkStayAirport(parkStayAccess.data, urlSearch.airport) ? parkStayAccess.data : null;

  // Get initial values from URL params
  const initialAirport = searchParams.get("airport") || "JFK";
  const initialCheckin =
    linked.checkin ||
    new Date().toISOString().split("T")[0];
  // A reversed range in the URL (bookmark, shared link, hand-edited) is NOT
  // rewritten here — that would silently search a different range than the
  // customer asked for. fetchResults refuses it with a "Check your dates" state.
  const initialCheckout =
    linked.checkout ||
    new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];

  // State
  const [tab, setTab] = useState<SearchTab>("parking");
  const [airport, setAirport] = useState(initialAirport);
  const [departDate, setDepartDate] = useState(initialCheckin);
  const [returnDate, setReturnDate] = useState(initialCheckout);
  const [sortBy, setSortBy] = useState<SortOption>("popularity");
  const [lots, setLots] = useState<UnifiedLot[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  // True when /api/search answered with direct lots only because ResLab was
  // unreachable (`reslabUnavailable`) — a partial list, shown with a banner.
  const [partialResults, setPartialResults] = useState(false);
  // True when the answer says some inventory wasn't read (a degraded or thin
  // location list, or the direct-lot read failed). An empty list is then NOT
  // "nothing bookable here", so the no-lots message must not claim it.
  const [incompleteResults, setIncompleteResults] = useState(false);
  // A deterministic date problem (the API's 400) is NOT a transient upstream
  // fault — it gets its own message and no "Try again" that can never succeed.
  const [dateError, setDateError] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [selectedLot, setSelectedLot] = useState<UnifiedLot | null>(null);
  // The dates the CURRENT results were priced for, as /api/search answered them
  // (a cleared return leg comes back as the defaulted date). The slider starts
  // from these — never the header's unsubmitted edits, which would show these
  // results' totals for dates they were not priced for.
  const [pricedStay, setPricedStay] = useState<{ checkIn: string; checkOut: string } | null>(null);
  // The airport the CURRENT results are for, as /api/search answered it. A sort
  // change re-fetches with the header's airport, so neither the URL nor the
  // header field is safe to name in the empty state.
  const [pricedAirport, setPricedAirport] = useState<string | null>(null);
  const [mobileView, setMobileView] = useState<"list" | "map">("list");
  const [activeMapCardIndex, setActiveMapCardIndex] = useState(0);
  const carouselRef = useRef<HTMLDivElement>(null);
  // The side-by-side map only exists at lg+. Below that its container is
  // display:none, but a mounted map still downloads and boots mapbox-gl, so
  // phones paid for a map they could not see. Mount it only on wide screens.
  // Tailwind's lg breakpoint is 1024px.
  const isDesktop = useMediaQuery("(min-width: 1024px)");
  // Analytics only: whether the visitor chose each date being searched (in the
  // link or the picker). A link without dates gets today / +7 days filled in
  // above; those are not a choice, and their lead time and trip length must
  // not be reported as one. (Known gap: our own links that carry made-up
  // default dates, e.g. the homepage's "View All Parking Options", count as chosen.)
  const checkinPickedRef = useRef(Boolean(linked.checkin));
  const checkoutPickedRef = useRef(Boolean(linked.checkout));

  const airportInfo = getAirportByCode(airport);
  const locationName = airportInfo?.city || "New York";

  // One `search` event per attempt, saying how it ended and what was shown.
  // trackSearch never throws: this runs inside the fetch below, where a throw
  // would replace good results with the "couldn't load" panel.
  const reportSearch = (trigger: SearchTrigger, datesPicked: boolean, result: SearchResult) =>
    trackSearch({
      airportCode: airport,
      trigger,
      sortBy,
      datesPicked,
      checkin: departDate,
      checkout: returnDate,
      today: deviceToday(),
      ...result,
    });

  // Fetch search results
  const fetchResults = async (trigger: SearchTrigger) => {
    // Read now, with the dates this request sends: the visitor can touch the
    // picker while the request is in flight.
    const datesPicked = checkinPickedRef.current && checkoutPickedRef.current;
    setLoading(true);
    setLoadError(false);
    setPartialResults(false);
    setIncompleteResults(false);
    setDateError(null);
    // Full date rules (past check-in, advance-booking window, reversed range) — a
    // bookmarked or emailed link with a bad check-in used to round-trip to
    // ResLab and come back as "no parking". The picker's cleared return leg
    // ("") is exempt: the API prices that as a defaulted range, as before.
    if (departDate && returnDate) {
      const dateProblem = validateSearchDates(departDate, returnDate);
      if (dateProblem) {
        setDateError(dateProblem);
        setLots([]);
        setLoading(false);
        reportSearch(trigger, datesPicked, { failure: "date_error" });
        return;
      }
    }
    try {
      const params = new URLSearchParams({
        airport,
        checkin: departDate,
        checkout: returnDate,
        sort: sortBy,
      });
      const response = await fetch(`/api/search?${params.toString()}`);
      const data = await response.json();
      // Treat an HTTP failure (e.g. ResLab degraded → 503) as an error, not as
      // "no lots". Showing an empty results page on an upstream failure is the
      // misleading silent-failure that hid the 2026-06-29 incident.
      if (!response.ok || data.error) {
        console.error("Search API error:", data.error || `HTTP ${response.status}`);
        if (response.status === 400) {
          // A 400 is deterministic — re-issuing the identical request can never
          // succeed, so it must not render the transient "try again" panel.
          setDateError(
            data?.code === "checkout_before_checkin"
              ? "Return date must be on or after your check-in date."
              : data?.code === "same_day_too_late"
                ? "It's too late to book parking for today at this airport. Try a check-in date of tomorrow."
                : data?.code === "checkin_in_past"
                  ? "That check-in date has already passed at this airport. Please pick a new date."
                  : "We couldn't read those search details — please re-pick your airport and dates."
          );
        } else {
          setLoadError(true);
        }
        setLots([]);
      } else {
        setLots(data.results || []);
        setPricedStay(
          typeof data.checkin === "string" && typeof data.checkout === "string"
            ? { checkIn: data.checkin, checkOut: data.checkout }
            : null
        );
        setPricedAirport(typeof data.airport?.code === "string" ? data.airport.code : null);
        setPartialResults(data.reslabUnavailable === true);
        setIncompleteResults(
          data.reslabUnavailable === true ||
            data.directUnavailable === true ||
            data.listIncomplete === true ||
            data.degraded === true
        );
        if (data.closedForToday === true && (data.results?.length ?? 0) === 0) {
          setDateError(
            "No lots near this airport can take a booking for the rest of today. Try a check-in date of tomorrow."
          );
        }
      }
      // Last in the try: if anything above threw, the catch reports instead,
      // so every attempt sends exactly one event.
      reportSearch(trigger, datesPicked, searchResultFromResponse(response.ok, response.status, data));
    } catch (err) {
      console.error("Error fetching search results:", err);
      setLoadError(true);
      setLots([]);
      reportSearch(trigger, datesPicked, { failure: "load_error" });
    } finally {
      setLoading(false);
    }
  };

  // Initial fetch
  useEffect(() => {
    fetchResults("initial");
  }, []);

  // Re-fetch when sort changes
  useEffect(() => {
    if (!loading) {
      fetchResults("sort");
    }
  }, [sortBy]);

  // Sort lots client-side for instant feedback
  const sortedLots = useMemo(() => {
    const sorted = [...lots];
    switch (sortBy) {
      // Same key as the server's price sorts and the "Lowest total" badge: the
      // total the card shows (src/lib/search/ranking.ts), not the per-day rate.
      case "price_asc":
        sorted.sort(compareByTotal);
        break;
      case "price_desc":
        sorted.sort(compareByTotalDesc);
        break;
      case "rating":
        sorted.sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0));
        break;
      case "distance":
        sorted.sort(
          (a, b) =>
            (a.distanceFromAirport ?? 999) - (b.distanceFromAirport ?? 999)
        );
        break;
      default:
        break;
    }
    // Lots the stay can't book (below their minimum) always come last.
    return bookableFirst(sorted);
  }, [lots, sortBy]);

  const handleSearch = () => {
    // Update URL params
    const params = new URLSearchParams({
      airport,
      checkin: departDate,
      checkout: returnDate,
    });
    router.push(`/search?${params.toString()}`);
    fetchResults("submit");
  };

  // Every way a lot's panel opens (list card, map pin, mobile map card) goes
  // through here, so each sends one select_item saying which list it came from.
  const openLot = (lot: UnifiedLot, list: "search_results" | "search_map") => {
    const position = sortedLots.findIndex((l) => l.id === lot.id);
    trackSelectItem({
      id: lot.id,
      name: lot.name,
      price: lot.pricing?.minPrice,
      airport: lot.airportCode,
      list,
      position: position >= 0 ? position : undefined,
    });
    setSelectedLot(lot);
  };
  const openFromList = (lot: UnifiedLot) => openLot(lot, "search_results");
  const openFromMap = (lot: UnifiedLot) => openLot(lot, "search_map");
  const retrySearch = () => fetchResults("retry");

  // Handle carousel scroll to detect active card
  const handleCarouselScroll = () => {
    const el = carouselRef.current;
    if (!el) return;
    const cardWidth = el.offsetWidth * 0.88 + 12; // 88% width + gap
    const index = Math.round(el.scrollLeft / cardWidth);
    setActiveMapCardIndex(Math.min(index, sortedLots.length - 1));
  };

  // Highlight the corresponding map marker when carousel scrolls
  useEffect(() => {
    if (mobileView === "map" && sortedLots[activeMapCardIndex]) {
      setHoveredId(sortedLots[activeMapCardIndex].id);
    }
  }, [activeMapCardIndex, mobileView, sortedLots]);

  return (
    <div className="bg-white h-screen flex flex-col">
      <Navbar forceSolid />

      {/* Add padding for navbar */}
      <div className="pt-20 flex flex-col flex-1 overflow-hidden">
        <SearchHeader
          tab={tab}
          onTabChange={setTab}
          airport={airport}
          onAirportChange={setAirport}
          departDate={departDate}
          onDepartDateChange={(d) => {
            checkinPickedRef.current = true;
            setDepartDate(d);
            // Keep the range valid: a depart after the current return pulls the
            // return up to it (the customer's newest pick wins, never dropped).
            // Guard on the NEW value: the range picker clears the return leg
            // with "" on every first click, and "" sorts before every date.
            if (d && returnDate && returnDate < d) setReturnDate(d);
          }}
          returnDate={returnDate}
          onReturnDateChange={(r) => {
            checkoutPickedRef.current = true;
            setReturnDate(r);
            if (r && departDate && r < departDate) setDepartDate(r);
          }}
          onSearch={handleSearch}
          modeSwitch={parkStay ? <ParkStaySearchSwitchSlot access={parkStay} search={urlSearch} /> : undefined}
        />

        {/* Split View Content */}
        <div className="flex-1 flex overflow-hidden relative">
          {/* Mobile: List View */}
          {loading ? (
            <div className="w-full lg:w-2/5 h-full flex items-center justify-center bg-gray-50">
              <div className="text-center">
                <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-brand-orange mx-auto mb-4" />
                <p className="text-gray-500">Searching for parking...</p>
              </div>
            </div>
          ) : dateError ? (
            <div className="w-full lg:w-2/5 h-full flex items-center justify-center bg-gray-50">
              <div className="text-center px-6 max-w-sm">
                <p className="text-gray-900 font-semibold mb-2">Check your dates</p>
                <p className="text-gray-500 text-sm">{dateError}</p>
              </div>
            </div>
          ) : loadError ? (
            // Never `hidden` in map view: the mobile map is suppressed on error,
            // so hiding this too left a blank screen with no way back.
            <div className="w-full lg:w-2/5 h-full flex items-center justify-center bg-gray-50">
              <div className="text-center px-6 max-w-sm">
                <p className="text-gray-900 font-semibold mb-2">
                  We couldn&apos;t load parking right now
                </p>
                <p className="text-gray-500 text-sm mb-4">
                  This is usually temporary. Please try again in a moment.
                </p>
                <button
                  onClick={retrySearch}
                  className="bg-brand-orange text-white font-semibold text-sm px-5 py-2.5 rounded-full active:scale-95 transition-transform"
                >
                  Try again
                </button>
              </div>
            </div>
          ) : (
            <SearchResultsList
              lots={sortedLots}
              tab={tab}
              location={locationName}
              sortBy={sortBy}
              onSortChange={setSortBy}
              hoveredId={hoveredId}
              onHover={setHoveredId}
              onSelect={openFromList}
              className={mobileView === "map" ? "hidden lg:block" : ""}
              partialResults={partialResults}
              onRetry={retrySearch}
              emptyState={
                incompleteResults ? (
                  // Some inventory wasn't read: an empty list is not "nothing
                  // here", so say so and offer a retry (lesson 5).
                  <div className="text-center py-12 px-4">
                    <p className="text-gray-700 font-medium">We couldn&apos;t load every lot for this search.</p>
                    {/* The partial-results banner above already has a Try again. */}
                    {!partialResults && (
                    <button
                      onClick={retrySearch}
                      className="mt-3 text-brand-orange font-semibold text-sm underline underline-offset-2"
                    >
                      Try again
                    </button>
                    )}
                  </div>
                ) : pricedAirport ? (
                  // The airport and dates the empty answer was for.
                  <NoLotsHere
                    airportCode={pricedAirport}
                    checkin={pricedStay?.checkIn ?? ""}
                    checkout={pricedStay?.checkOut ?? ""}
                  />
                ) : undefined
              }
              renderExtraBadge={
                parkStay
                  ? (lot) => <ParkStayLotBadgeSlot access={parkStay} search={urlSearch} reslabLocationId={lot.reslabLocationId ?? null} />
                  : undefined
              }
            />
          )}

          {/* Mobile: Map View */}
          {mobileView === "map" && !loading && !loadError && !dateError && (
            <div className="lg:hidden w-full h-full relative">
              <SearchMap
                lots={sortedLots}
                hoveredId={hoveredId}
                onHover={setHoveredId}
                onSelect={openFromMap}
                showControls={false}
                airport={airportInfo}
              />

              {/* The list (and its banner) is hidden in map view — repeat the partial notice here */}
              {partialResults && (
                <div
                  role="status"
                  className="absolute top-3 left-3 right-3 z-10 flex items-center justify-between gap-3 p-3 bg-amber-50/95 border border-amber-200 rounded-lg text-xs shadow"
                >
                  <span className="font-semibold text-amber-800">Some lots are temporarily unavailable</span>
                  <button onClick={retrySearch} className="shrink-0 text-amber-900 font-semibold underline underline-offset-2">
                    Try again
                  </button>
                </div>
              )}

              {/* Card carousel at bottom */}
              {sortedLots.length > 0 && (
                <div className="absolute bottom-0 left-0 right-0 pb-20 pt-2">
                  <div
                    ref={carouselRef}
                    onScroll={handleCarouselScroll}
                    className="flex gap-3 overflow-x-auto snap-x snap-mandatory px-4 no-scrollbar"
                  >
                    {sortedLots.map((lot) => (
                      <MobileMapCard
                        key={lot.id}
                        lot={lot}
                        onSelect={openFromMap}
                        extraBadge={
                          parkStay ? <ParkStayLotBadgeSlot access={parkStay} search={urlSearch} reslabLocationId={lot.reslabLocationId ?? null} /> : undefined
                        }
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Desktop: Map (always visible on lg+) */}
          <div className="hidden lg:block w-3/5 h-full relative border-l border-gray-200 bg-gray-100">
            {isDesktop && (
              <SearchMap
                lots={sortedLots}
                hoveredId={hoveredId}
                onHover={setHoveredId}
                onSelect={openFromMap}
                airport={airportInfo}
              />
            )}
          </div>
        </div>
      </div>

      {/* Mobile View Toggle Button */}
      {!loading && sortedLots.length > 0 && (
        <button
          onClick={() => setMobileView(mobileView === "list" ? "map" : "list")}
          className="lg:hidden fixed bottom-6 left-1/2 -translate-x-1/2 z-40 flex items-center gap-2 bg-navy text-white font-semibold text-sm px-5 py-3 rounded-full shadow-lg active:scale-95 transition-transform"
        >
          {mobileView === "list" ? (
            <>
              <Map size={18} />
              Map
            </>
          ) : (
            <>
              <List size={18} />
              List
            </>
          )}
        </button>
      )}

      {/* Slide-out Product Detail */}
      {selectedLot && pricedStay && (
        <ProductDetailSlider
          lot={selectedLot}
          checkIn={pricedStay.checkIn}
          checkOut={pricedStay.checkOut}
          checkInTime=""
          checkOutTime=""
          airportCode={airport}
          onClose={() => setSelectedLot(null)}
        />
      )}
    </div>
  );
}

export default function SearchPage() {
  return (
    <Suspense
      fallback={
        <div className="h-screen flex items-center justify-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-brand-orange" />
        </div>
      }
    >
      <SearchPageContent />
    </Suspense>
  );
}
