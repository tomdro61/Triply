import { AirportContent } from "./types";

const sjcContent: AirportContent = {
  publishedOn: "2026-12-08",
  updatedOn: "2026-12-08",
  metaDescription:
    "San Jose airport parking compared: on-airport parking at SJC runs $20–$41/day, charged per 24 hours. Compare off-site SJC lots and book ahead on Triply.",

  sections: [
    {
      heading: "San Jose Airport Parking — What SJC Charges",
      body: `San José Mineta International Airport is just 3 miles from downtown San José, with two terminals, A and B. Every SJC lot has a 30-day maximum stay.

Current daily rates at SJC:
• **Economy Lot 1** (2300 Airport Blvd) — $20 a day, with a free shuttle to both terminals every 7–10 minutes, 24/7. The full daily rate is charged at the start of each 24-hour period.
• **Hourly Lot 2** (Terminal A Garage) — $4 per 30 minutes, $26 a day; Premium Reserved covered stalls closest to Terminal A are also sold by reservation.
• **Hourly Lot 3** (Terminal B Garage) — $5 per 30 minutes, $41 a day.
• **Daily Lot 4 and Lot 5** — $4 per 30 minutes, $31 a day, about a 10-minute walk to Terminal B.

Which garage is closest depends on your airline: Lot 2 serves Terminal A (American, Delta, Frontier, United, Volaris), and Lots 3, 4 and 5 serve Terminal B (Alaska, Hawaiian, Southwest).`,
    },
    {
      heading: "Off-Airport Parking Near SJC",
      body: `Off-site lots Triply listed on December 8, 2026 (the list changes):

**Spring Park San Jose Airport Parking** — Lot 0.8 miles from the airport with a **24/7 on-demand** shuttle.

**Holiday Inn San Jose Airport** — Hotel lot 1.1 miles out with a **24/7 on-demand** shuttle.

**Joy Park Fly** — Lot 1.2 miles out. Shuttles to the airport run **24 hours a day, every 10 to 15 minutes**, and return pickups are on demand.

Each of these lists a shuttle around the clock. The lot list on this page shows today's rates, and a search with your dates shows the total with taxes and fees before you pay.`,
    },
    {
      heading: "Tips for Parking at San Jose Airport",
      body: `• **Free EV charging** — Free chargers in Daily Lot 5 next to Terminal B and in the Terminal A Garage, first come, first served. The lot's parking fee still applies.
• **Picking someone up** — The free Cell Phone Waiting Area at 2470 Airport Blvd has a 30-minute limit.
• **Check your height** — The Terminal A Garage clears 7'0" and the Economy Lot 1 garage 8'2".
• **Know the limit** — Every SJC lot and garage has a 30-day maximum stay.`,
    },
  ],

  faqs: [
    {
      question: "How much is parking at San Jose airport?",
      answer:
        "SJC charges $20 a day in Economy Lot 1, $26 in Hourly Lot 2 (Terminal A Garage), $41 in Hourly Lot 3 (Terminal B Garage), and $31 in Daily Lots 4 and 5. For an off-site lot, the lot list on this page shows today's rate.",
    },
    {
      question: "What is the cheapest parking at SJC?",
      answer:
        "On the airport, Economy Lot 1 is the cheapest at $20 a day, with a free 24/7 shuttle every 7–10 minutes. On December 8, 2026, the off-site lots Triply listed near SJC had 24/7 shuttles; the lot list on this page shows current rates.",
    },
    {
      question: "Do off-site San Jose airport lots run a shuttle at night?",
      answer:
        "The lots listed on December 8, 2026 do. Spring Park San Jose Airport Parking (0.8 miles out) and Holiday Inn San Jose Airport (1.1 miles) run 24/7 on demand, and Joy Park Fly (1.2 miles) runs 24 hours a day every 10 to 15 minutes, with return pickups on demand.",
    },
    {
      question: "How far is SJC from downtown San Jose?",
      answer:
        "SJC is just 3 miles from downtown San José.",
    },
    {
      question: "Where is the cell phone lot at SJC?",
      answer:
        "The free Cell Phone Waiting Area is at 2470 Airport Blvd, with a 30-minute maximum wait.",
    },
    {
      question: "Does SJC have free EV charging?",
      answer:
        "Yes. SJC has free chargers in Daily Lot 5 next to Terminal B and in the Terminal A Garage, first come, first served. The lot's parking fee still applies.",
    },
    {
      question: "Can I cancel my SJC parking reservation?",
      answer:
        "Most SJC parking booked through Triply can be cancelled free up to 24 hours before your scheduled check-in. Check the cancellation policy on each lot's page for its exact terms.",
    },
  ],
};

export default sjcContent;
