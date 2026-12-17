// Mechanical (non-AI) private-event quote templates for Painting and Vino.
// Triggered by the "private_event_quote" rule action (config/rules.yaml's
// event_booking_question rule) and rendered in the "private_event_quote"
// branch of src/pipeline.ts - no AI call, deterministic keyword
// classification + a literal template.
//
// REPLACES the AI-drafted approach event_booking_question used from
// 2026-09-18 (action: pending, bypass_draft_mode_for_auto_send: true,
// gated on the AI's own "high" confidence - see git history for
// ai.ts/pipeline.ts's old autoSendEligible logic). Christopher, 2026-09-22:
// "I don't want AI draft pending review. We want you to answer the quotes
// automatically with templates I already provided. Then do the follow up
// emails as trained." The AI-confidence gate was a real reliability gap -
// a quote could silently fall back to an internal note nobody reviewed
// (see ticket #81174) whenever the AI wasn't "highly confident," which
// defeated the whole point of auto-sending. A deterministic template has
// no confidence to be low about, so it always sends.
//
// "already provided" here means the structure, pricing tables, minimums,
// and venue links already written out in config/knowledge-base/shared.md's
// "Private events" section and each location file's own "Private events"
// section, which is itself sourced from the team's real Zendesk macros
// (see shared.md's header). The exact wording of each template below is
// mine, following that structure and the shape described against
// reference ticket #81048 (Tucson, corporate team-building quote) - not a
// verbatim paste, since PV's knowledge base gives a checklist/shape rather
// than word-for-word template text the way Christopher pasted for Wine
// and Canvas. Flag any wording he wants changed once he reviews the
// rendered previews. The follow-up sequence infrastructure this plugs
// into (src/followups.ts, src/followup-templates.ts, src/promo-codes.ts)
// predates this file and is unchanged - only the "how does the initial
// quote get written and sent" step changes here.
//
// Four categories, same as Wine and Canvas: corporate, standard, kids,
// fundraiser. IMPORTANT DIFFERENCE from Wine and Canvas's classifier:
// for Painting and Vino, adult birthdays/bachelorette parties/bridal
// showers are explicitly documented as STANDARD private events (see every
// location file's "Private events" section), while "Kids' events" is a
// separate, distinctly-priced category for children's parties (ages 6+).
// So unlike Wine and Canvas, a bare "birthday" mention does NOT default to
// the kids template here - see KIDS_KEYWORDS below.

import type { TicketContext, PrivateEventCategory } from "./types.js";
import { extractFormContactName, firstNameFromFullName, getTicketMatchText, keywordMatches } from "./util.js";

// PrivateEventCategory ("fundraiser" | "kiddos" | "standard" | "corporate")
// lives in types.ts, not here - it predates this file (originally used to
// tag the AI's own drafted-quote category before quotes moved off the AI
// entirely, see rules.yaml's event_booking_question history) and is still
// the type followups.ts/followup-templates.ts key off of, so this file
// imports it rather than declaring a second, parallel definition.

// ---------------------------------------------------------------------------
// Classification - keyword-matched against the ticket subject + latest
// customer message, NOT AI-classified (Christopher, 2026-09-22: "I don't
// want AI draft pending review... answer the quotes automatically").
//
// Priority when more than one set matches: kids > fundraiser > corporate >
// standard - same ordering assumption as Wine and Canvas's classifier,
// not something Christopher specified for this brand either. Confirm with
// him if a real ticket ever gets misclassified because of it.
// ---------------------------------------------------------------------------

// Matches shared.md's own wording for what reads as a company/work event:
// "mentions a company name, 'team', 'corporate', 'work', 'coworkers', etc."
const CORPORATE_KEYWORDS = [
  "staff",
  "office",
  "employees",
  "company",
  "team building",
  // Added 2026-11-25. keywordMatches is a literal whole-token match, so
  // "team building" with a space does not cover the closed-up or hyphenated
  // spellings - Christopher, on WC #32756: "Ticket #32756 says Teambuilding
  // in their quote. Why did you ask what the reason is for their party? It
  // should get the corporate quote sent." That form said "Work End of Year
  // teambuilding" and still got a what's-the-occasion clarifier.
  //
  // Measured on Wine and Canvas's 49 clarifier tickets since 2026-09-01:
  // exactly 2 carried a corporate signal the list missed - #32756
  // ("teambuilding") and #30358 ("a team event for our departmnet"). These
  // three spellings close both.
  //
  // "team event" checked separately for the obvious false positive, a sports
  // team: of its 26 matches since 2026-01-01, ZERO are sports-related (no
  // volleyball, soccer, dance team and so on). The phrase does appear in our
  // own follow-up email 2 copy, but match text is built from the CUSTOMER's
  // latest message, not ours.
  "teambuilding",
  "team-building",
  "team event",
  "team bonding",
  "coworkers",
  "co-workers",
  "work event",
  "work party",
  "corporate",
  "employee",
  "coworker",
  // "company" (bare word) added 2026-12-15, same change on both brands -
  // Christopher, on WC #31241 ("Company Holiday Party" quoted at the
  // standard rate instead of corporate): "Keywords should be the same for
  // both brands. Company holiday party is definitely corporate." Painting
  // and Vino already had bare "company" since 2026-09-22; Wine and Canvas
  // only had the narrower phrase "company event", which "Company Holiday
  // Party" doesn't contain. Folding "company event" into bare "company"
  // (strictly broader, so nothing is lost) rather than keeping both.
];

// The inflected forms at the end were supplied accidentally by substring
// matching. Now that this list is matched as whole tokens they must be
// spelled out, or "donations" and "fundraising" would stop matching.
const FUNDRAISER_KEYWORDS = [
  "fundraiser",
  "charity",
  "rescue",
  "donate",
  "donation",
  "cause",
  "fundraisers",
  "fundraising",
  "charities",
  "rescues",
  "donates",
  "donating",
  "donated",
  "donations",
  // Two-word spellings. Added 2026-10-28 with the nonprofit change below:
  // #70000 ("as part of a fund raising project") is a genuine fundraiser that
  // only ever said "fund raising", so it was classified off "non-profit"
  // alone. Once that word stops deciding the category, this is what has to
  // catch it.
  "fund raising",
  "fund raiser",
  "fund raisers",
];

/**
 * Being a nonprofit is WHO THE CUSTOMER IS, not what the event is - so these
 * words no longer decide the category.
 *
 * #82266 (2026-10-28) got the fundraiser quote because Rose at PBS KVIE
 * wrote "I'm hosting an employee party ... Can you share pricing and if you
 * have non-profit rates?". She said "employee party" in so many words, and
 * "employee" is a CORPORATE keyword - but classifyPrivateEvent checks
 * fundraiser first, so "non-profit" won and she was sent donation mechanics
 * for a staff Christmas party. Raimey had to retract it by hand.
 *
 * Checked against the last 400 private-event inquiries before making this
 * change. Five said nonprofit/non-profit without any stronger fundraiser
 * word, and only ONE of those was really a fundraiser (#70000, "fund raising
 * project" - now caught by the two-word spellings above). The rest were a
 * nonprofit association booking its ANNUAL CONFERENCE (#80826), a nonprofit
 * running resident programming (#75346), and a nonprofit family services org
 * booking a STAFF RETREAT (#77541, the same bug as #82266). So this word was
 * wrong more often than it was right.
 *
 * It still matters, just not for the category: NONPROFIT_SELF_DESCRIPTION
 * tickets get needs_human, because they tend to ask about nonprofit rates or
 * wave a tax-exempt certificate (#82266 and #77541 both did) and no quote
 * template answers that.
 */
const NONPROFIT_SELF_DESCRIPTION_KEYWORDS = [
  "nonprofit",
  "non-profit",
  "nonprofits",
  "non-profits",
  "not-for-profit",
  "501c3",
  "501(c)(3)",
  "tax-exempt",
  "tax exempt",
];

/** True when the ticket describes the CUSTOMER as a nonprofit (or waves a
 * tax-exempt certificate) - which says nothing about what kind of event they
 * want, but does mean someone should answer them about rates by hand. */
export function mentionsNonprofitStatus(ctx: TicketContext): boolean {
  const text = getTicketMatchText(ctx);
  return NONPROFIT_SELF_DESCRIPTION_KEYWORDS.some((k) => keywordMatches(text, k));
}

// Deliberately NOT including a bare "birthday" - see the file header note.
// PV's "Kids' events" are ages 6+ children's parties, distinct from adult
// birthdays (which are a standard private event here). Needs an explicit
// child signal or a young-age mention.
const KIDS_KEYWORDS = [
  "kids party",
  "kid's party",
  "kids' party",
  "children's party",
  "childrens party",
  "kids birthday",
  "kid's birthday",
  "kids' birthday",
  "children's birthday",
  "childrens birthday",
  "child's birthday",
  "childs birthday",
  "son's birthday",
  "sons birthday",
  "daughter's birthday",
  "daughters birthday",
  "my son",
  "my daughter",
  "children",
  "sweet 16",
  "sweet sixteen",
  "cookies and canvas",
  "cookies & canvas",
  "girls and boys",
  "boys and girls",
  "kids event",
  "kids' event",
  "for the kids",
  "for my kids",
];

// Catches "turning 8", "8th birthday", "8 year old" for ages 4-12, the
// practical range for a children's party (PV's kids pricing note says
// "ages 6+, adults welcome too" - I'm starting the pattern a little below
// 6 to also catch a slightly-early "turning 5" party inquiry, and capping
// at 12 so a teen/adult milestone birthday isn't miscategorized). Flagging
// this range as my own reasonable default, same as Wine and Canvas's
// analogous age pattern.
const KIDS_AGE_PATTERN = /\b(?:turning\s+)?([4-9]|1[0-2])(?:st|nd|rd|th)?\s*[- ]?(?:years?|yrs?)?[- ]?(?:olds?\b|birthdays?\b)/i;

// An age RANGE - how people describe a group of children rather than one
// birthday child: "ages 7-9", "ages 7 to 9", "7-9 year olds". The single-age
// pattern above cannot see these, because it needs a number immediately
// followed by "old" or "birthday". WC #30423 (2026-10-14, Kristina Ripani)
// wrote "Girls and boys ages 7-9 with a few adults" for a 13-guest party and
// classified as null, so she was sent the occasion clarifier instead of the
// kids quote.
//
// Both ends must land inside the kids range, so "ages 21-30" and a "Guests:
// 20-30" headcount are not mistaken for children.
const KIDS_AGE_RANGE_PATTERN =
  /\b(?:ages?|aged)\s*:?\s*(\d{1,2})\s*(?:-|\u2013|\u2014|to|through|and|&)\s*(\d{1,2})\b|\b(\d{1,2})\s*(?:-|\u2013|\u2014|to)\s*(\d{1,2})\s*(?:year|yr)s?[\s-]?olds?\b/i;

function mentionsKidsAgeRange(text: string, maxAge: number): boolean {
  const m = text.match(KIDS_AGE_RANGE_PATTERN);
  if (!m) return false;
  const low = Number(m[1] ?? m[3]);
  const high = Number(m[2] ?? m[4]);
  if (!Number.isFinite(low) || !Number.isFinite(high)) return false;
  return low >= 1 && high >= low && high <= maxAge;
}


// Adult celebration signals - what makes an inquiry genuinely "standard"
// rather than merely unclassified. Added 2026-09-25 so the classifier can
// tell those two apart; see the null return below.
const STANDARD_KEYWORDS = [
  "association",
  "hoa",
  "homeowners association",
  "homeowner's association",
  "condo association",
  "condominium association",
  "neighborhood",
  "neighbourhood",
  "residents",
  "community event",
  "community group",
  "church group",
  "book club",
  "birthday",
  "bachelorette",
  "bachelor party",
  "bridal shower",
  "baby shower",
  "anniversary",
  "girls night",
  "girls' night",
  "girl's night",
  "ladies night",
  "celebration",
  "celebrating",
  "get together",
  "get-together",
  "reunion",
  "retirement",
  "graduation",
  "holiday party",
  "christmas party",
  "date night",
  "couples",
  "friends",
  "family",
  "celebrations",
  "celebrate",
  "resident",
  "couple",
  "friend",
  "families",
  "neighborhoods",
  "anniversaries",
  "reunions",
  "graduations",
];

/**
 * The event's focus, or null when the inquiry doesn't say.
 *
 * Christopher, 2026-09-25: "I noticed a couple Corporate Team building
 * parties were sent the general response because it was not clear what the
 * focus of the party was." This used to end in `return "standard"`, so an
 * inquiry that said nothing about its occasion was indistinguishable from
 * one that genuinely was a standard adult party - #81236 ("company holiday
 * party") and #81211 ("Family birthday party", ages 9 to 69) both went out
 * with the general quote because of it.
 *
 * Returning null instead lets the pipeline ask the customer what the
 * occasion is rather than guess. Only a total miss returns null: if any
 * category's keywords match, including STANDARD_KEYWORDS above, we still
 * quote immediately and nobody gets an extra email.
 */
/**
 * WHOLE-TOKEN matching, not substring - keywordMatches(), not includes().
 *
 * With plain substring matching these lists misfired on ordinary English:
 *   "cause"   matched "because"   -> any inquiry saying "because" was a FUNDRAISER
 *   "company" matched "accompany" -> "my husband will accompany me" was CORPORATE
 *   "staff"   matched "staffing"  -> "we are staffing it ourselves" was CORPORATE
 *
 * The first is the serious one. "because" is ordinary writing, and a false
 * fundraiser sends donation mechanics to someone throwing a birthday party.
 * Found 2026-10-05 auditing the categories after the kids-template bug
 * (#29784) - the same root cause as that one: a keyword that matches far more
 * than it looks like it does.
 *
 * Whole-token matching means inflections no longer come free, so "donations",
 * "fundraising" and the rest are spelled out in the lists above.
 */
export function classifyPrivateEvent(ctx: TicketContext): PrivateEventCategory | null {
  const text = getTicketMatchText(ctx);

  if (KIDS_KEYWORDS.some((k) => keywordMatches(text, k)) || KIDS_AGE_PATTERN.test(text) || mentionsKidsAgeRange(text, 12)) {
    return "kiddos";
  }
  if (FUNDRAISER_KEYWORDS.some((k) => keywordMatches(text, k))) {
    return "fundraiser";
  }
  if (CORPORATE_KEYWORDS.some((k) => keywordMatches(text, k))) {
    return "corporate";
  }
  if (STANDARD_KEYWORDS.some((k) => keywordMatches(text, k))) {
    return "standard";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Location/pricing resolution.
//
// Unlike Wine and Canvas, this maps 1:1 to locations.yaml's slugs - no
// further splitting needed, since every PV location that has private-event
// data is already its own slug. Phoenix and Chattanooga are excluded (not
// launched yet - shared.md/locations.yaml both say not to guess pricing or
// venues for them), so a private-event inquiry for those two falls back to
// a human-review internal note instead of auto-sending, same as an
// unmatched location.
// ---------------------------------------------------------------------------

export type PrivateEventLocationKey =
  | "tucson"
  | "los-angeles"
  | "orange-county"
  | "sacramento"
  | "san-diego"
  | "san-francisco-bay"
  | "riverside-county"
  | "kansas-city"
  | "phoenix"
  | "chattanooga";

const LAUNCHED_LOCATION_KEYS: ReadonlySet<string> = new Set<PrivateEventLocationKey>([
  "tucson",
  "los-angeles",
  "orange-county",
  "sacramento",
  "san-diego",
  "san-francisco-bay",
  "riverside-county",
  "kansas-city",
  // Launched 2026-10-02 on Christopher's go-ahead. Was "coming soon" since
  // 2026-09-14; config/knowledge-base/locations/phoenix.md was rewritten in
  // the same commit, because it told customers the location was not open.
  "phoenix",
  // Launched 2026-10-03, same sequence as Phoenix the day before.
  "chattanooga",
]);

/** Returns the location key if this brand's private-event system has pricing for it (the 8 launched locations), or null (Phoenix, Chattanooga, or anything unmatched) - fails safe to human review rather than guessing. */
export function resolvePrivateEventLocationKey(matchedSlug: string): PrivateEventLocationKey | null {
  return LAUNCHED_LOCATION_KEYS.has(matchedSlug) ? (matchedSlug as PrivateEventLocationKey) : null;
}

// ---------------------------------------------------------------------------
// Pricing - from config/knowledge-base/shared.md's "Private events" table
// (confirmed against the team's real Zendesk macros) plus each location's
// own "Private events" section for minimum group size and venue links.
// ---------------------------------------------------------------------------

export interface PricingTierRow {
  range: string; // "8-29", "30-49", "50+"
  pricePerPerson: number;
}

export interface PrivateEventPricing {
  corporateTiers: PricingTierRow[];
  standardTiers: PricingTierRow[];
  /** Per-person rate customers/ticket-buyers pay at a fundraiser event; Painting and Vino keeps fundraiserRetail - 5, the $5 difference goes to the cause (the group can raise the retail rate above this to raise more). */
  fundraiserRetail: number;
  /** Flat per-person rate for the Kids' events template (no group-size tiers given for kids - shared.md states one flat rate per market). */
  kidsPricePerPerson: number;
}

// Default tiers - most cities (shared.md's main pricing table).
const DEFAULT_STANDARD_TIERS: PricingTierRow[] = [
  { range: "8-29", pricePerPerson: 45 },
  { range: "30-49", pricePerPerson: 40 },
  { range: "50+", pricePerPerson: 35 },
];
const DEFAULT_CORPORATE_TIERS: PricingTierRow[] = [
  { range: "8-29", pricePerPerson: 50 },
  { range: "30-49", pricePerPerson: 45 },
  { range: "50+", pricePerPerson: 40 },
];
// San Francisco Bay Area runs its own HIGHER tier, confirmed by Christopher
// 2026-09-16 and tabulated in shared.md. This was missing: every SF quote
// used the default tables and went out $5/person light, in both categories.
// shared.md even documents the earlier human version of the same mistake
// (ticket #81129, "a Corporate SF event was quoted $40/person from the wrong
// table"), and the code reproduced it four more times - #81445, #81426,
// #81244 and #81272 all received 50/45/40 instead of 55/50/45.
const SAN_FRANCISCO_BAY_STANDARD_TIERS: PricingTierRow[] = [
  { range: "8-29", pricePerPerson: 50 },
  { range: "30-49", pricePerPerson: 45 },
  { range: "50+", pricePerPerson: 40 },
];
const SAN_FRANCISCO_BAY_CORPORATE_TIERS: PricingTierRow[] = [
  { range: "8-29", pricePerPerson: 55 },
  { range: "30-49", pricePerPerson: 50 },
  { range: "50+", pricePerPerson: 45 },
];

// Kansas City runs its own lower tier (shared.md, confirmed explicitly).
const KANSAS_CITY_STANDARD_TIERS: PricingTierRow[] = [
  { range: "8-29", pricePerPerson: 39 },
  { range: "30-49", pricePerPerson: 35 },
  { range: "50+", pricePerPerson: 30 },
];
const KANSAS_CITY_CORPORATE_TIERS: PricingTierRow[] = [
  { range: "8-29", pricePerPerson: 44 },
  { range: "30-49", pricePerPerson: 40 },
  { range: "50+", pricePerPerson: 35 },
];

// Fundraiser retail = the location's 8-29 standard tier rate (the "retail
// rate" shared.md refers to) - PV keeps retail-5, donates $5/ticket to the
// cause by default. Same simplification Wine and Canvas's build used:
// quote the base tier rather than parsing an exact guest count.
const DEFAULT_FUNDRAISER_RETAIL = DEFAULT_STANDARD_TIERS[0].pricePerPerson; // 45
const KANSAS_CITY_FUNDRAISER_RETAIL = KANSAS_CITY_STANDARD_TIERS[0].pricePerPerson; // 39
const SAN_FRANCISCO_BAY_FUNDRAISER_RETAIL = SAN_FRANCISCO_BAY_STANDARD_TIERS[0].pricePerPerson; // 50
const FUNDRAISER_DISCOUNT = 5;

// Kids' events flat per-person rate: "$35/person for most cities, $29/
// person in Kansas City, $40/person in San Francisco" (shared.md).
const KIDS_DEFAULT_PRICE = 35;
const KIDS_KANSAS_CITY_PRICE = 29;
const KIDS_SAN_FRANCISCO_BAY_PRICE = 40;

// Minimum group size: 8 default, 10 for Sacramento (confirmed in that
// location's own file). Tucson sat at 10 until 2026-12-03, when Christopher
// moved it to the standard 8. Fundraisers have their own
// company-wide 12-person minimum (shared.md's "Other formats" note) that
// overrides the location's usual minimum - see FUNDRAISER_MINIMUM below.
const DEFAULT_MINIMUM_GROUP_SIZE = 8;
// San Francisco was in here until 2026-10-01; shared.md has had it at the
// standard 8 since 2026-09-15 (per Jessica).
const HIGHER_MINIMUM_LOCATIONS: ReadonlySet<PrivateEventLocationKey> = new Set(["sacramento"]);
const HIGHER_MINIMUM_GROUP_SIZE = 10;
const FUNDRAISER_MINIMUM_GROUP_SIZE = 12;

// Lead Bros is a paid lead-gen source. Its inquiries arrive through the same
// form as everything else, so the BODY is indistinguishable from a regular
// inquiry - the only thing that marks them is the subject line, which the
// source sets to "New Private Event Inquiry (Lead Bros)". Christopher,
// 2026-10-11: these quote at a 10-person minimum regardless of location.
// Matching on the subject alone is what keeps regular inquiries untouched.
const LEAD_BROS_MINIMUM_GROUP_SIZE = 10;
/** Both brands' markers, so either feed naming works on either brand. */
const LEAD_BROS_SUBJECT_MARKERS = ["lead bros", "(lb)"];

/** True when this ticket came in through the Lead Bros feed. Subject only - a
 * customer writing "lead bros" in the body of a normal inquiry is not one, and
 * "Re: New Private Event Inquiry (Lead Bros)" on a reply still is. */
export function isLeadBrosInquiry(ctx: TicketContext): boolean {
  const subject = (ctx.ticket.subject ?? "").toLowerCase();
  return LEAD_BROS_SUBJECT_MARKERS.some((m) => subject.includes(m));
}

export interface VenueLink {
  label: string;
  url: string;
}

export interface PrivateEventLocationInfo {
  displayName: string;
  /** Venue/restaurant partner list link(s) for this city - Tucson has two (a restaurant list and a separate pricing/project list); Orange County and San Diego have none on file. Rendered as real hyperlinks with a descriptive label, never a raw URL. */
  venueLinks: VenueLink[];
  pricing: PrivateEventPricing;
  minimumGroupSize: number;
}

// Real links, from each location's own knowledge-base file (config/
// knowledge-base/locations/*.md's "Venues"/"Private events" sections).
const KANSAS_CITY_VENUE_LIST = "https://drive.google.com/file/d/18KzW9OAIjSl9xBfU9HNxa94BkYVfcAbU/view?usp=sharing";
const LOS_ANGELES_VENUE_LIST = "https://drive.google.com/file/d/1doScHbxiC546AQsrZoD5L3h2S2Nwo2Xy/view?usp=sharing";
const RIVERSIDE_COUNTY_VENUE_LIST = "https://drive.google.com/file/d/1VzVqrKgYp0RuGr-hEm3fsFRCt4JNK0Zr/view?usp=sharing";
const SACRAMENTO_VENUE_LIST = "https://drive.google.com/file/d/150NGoWBPzLopJ89S0SQKpOWkFEisYixb/view?usp=sharing";
const SAN_FRANCISCO_BAY_VENUE_LIST = "https://drive.google.com/file/d/1hw8ah1CYraxxCEsVWSLwuuGoUb5pyKIU/view?usp=sharing";
const TUCSON_RESTAURANT_LIST = "https://drive.google.com/file/d/1zGFN3J3-xl9roNdF1sWwnSfnHWYpfJYG/view?usp=sharing";
const TUCSON_PRICING_PROJECT_LIST = "https://drive.google.com/file/d/1bNQ26jfKvNsl8kQuSJWrg0jv6qTp6iJr/view?usp=sharing";

export const PRIVATE_EVENT_LOCATIONS: Record<PrivateEventLocationKey, PrivateEventLocationInfo> = {
  tucson: {
    displayName: "Tucson, AZ",
    venueLinks: [
      { label: "Tucson Restaurant List Link", url: TUCSON_RESTAURANT_LIST },
      { label: "Tucson Pricing/Project List Link", url: TUCSON_PRICING_PROJECT_LIST },
    ],
    pricing: {
      corporateTiers: DEFAULT_CORPORATE_TIERS,
      standardTiers: DEFAULT_STANDARD_TIERS,
      fundraiserRetail: DEFAULT_FUNDRAISER_RETAIL,
      kidsPricePerPerson: KIDS_DEFAULT_PRICE,
    },
    minimumGroupSize: DEFAULT_MINIMUM_GROUP_SIZE,
  },
  "los-angeles": {
    displayName: "Los Angeles, CA",
    venueLinks: [{ label: "Los Angeles Venue List Link", url: LOS_ANGELES_VENUE_LIST }],
    pricing: {
      corporateTiers: DEFAULT_CORPORATE_TIERS,
      standardTiers: DEFAULT_STANDARD_TIERS,
      fundraiserRetail: DEFAULT_FUNDRAISER_RETAIL,
      kidsPricePerPerson: KIDS_DEFAULT_PRICE,
    },
    minimumGroupSize: DEFAULT_MINIMUM_GROUP_SIZE,
  },
  "orange-county": {
    displayName: "Orange County, CA",
    // No dedicated venue list on file (orange-county.md: "if the customer
    // needs a venue, say we'll send a list of partners once we confirm
    // which artist is available" - the fallback line is in the render
    // function, not invented here as a link).
    venueLinks: [],
    pricing: {
      corporateTiers: DEFAULT_CORPORATE_TIERS,
      standardTiers: DEFAULT_STANDARD_TIERS,
      fundraiserRetail: DEFAULT_FUNDRAISER_RETAIL,
      kidsPricePerPerson: KIDS_DEFAULT_PRICE,
    },
    minimumGroupSize: DEFAULT_MINIMUM_GROUP_SIZE,
  },
  sacramento: {
    displayName: "Sacramento, CA",
    venueLinks: [{ label: "Sacramento Venue List Link", url: SACRAMENTO_VENUE_LIST }],
    pricing: {
      corporateTiers: DEFAULT_CORPORATE_TIERS,
      standardTiers: DEFAULT_STANDARD_TIERS,
      fundraiserRetail: DEFAULT_FUNDRAISER_RETAIL,
      kidsPricePerPerson: KIDS_DEFAULT_PRICE,
    },
    minimumGroupSize: HIGHER_MINIMUM_GROUP_SIZE,
  },
  "san-diego": {
    displayName: "San Diego, CA",
    // No dedicated venue list on file (san-diego.md - same fallback-line
    // treatment as Orange County).
    venueLinks: [],
    pricing: {
      corporateTiers: DEFAULT_CORPORATE_TIERS,
      standardTiers: DEFAULT_STANDARD_TIERS,
      fundraiserRetail: DEFAULT_FUNDRAISER_RETAIL,
      kidsPricePerPerson: KIDS_DEFAULT_PRICE,
    },
    minimumGroupSize: DEFAULT_MINIMUM_GROUP_SIZE,
  },
  "san-francisco-bay": {
    displayName: "San Francisco Bay Area, CA",
    venueLinks: [{ label: "San Francisco Bay Area Venue List Link", url: SAN_FRANCISCO_BAY_VENUE_LIST }],
    pricing: {
      corporateTiers: SAN_FRANCISCO_BAY_CORPORATE_TIERS,
      standardTiers: SAN_FRANCISCO_BAY_STANDARD_TIERS,
      fundraiserRetail: SAN_FRANCISCO_BAY_FUNDRAISER_RETAIL,
      kidsPricePerPerson: KIDS_SAN_FRANCISCO_BAY_PRICE,
    },
    // 8, not 10: shared.md says so in three separate places - "San
    // Francisco moved from a 10-person to the standard 8-person minimum per
    // Jessica, 2026-09-15".
    minimumGroupSize: DEFAULT_MINIMUM_GROUP_SIZE,
  },
  "riverside-county": {
    displayName: "Riverside County, CA",
    venueLinks: [{ label: "Riverside County Venue List Link", url: RIVERSIDE_COUNTY_VENUE_LIST }],
    pricing: {
      corporateTiers: DEFAULT_CORPORATE_TIERS,
      standardTiers: DEFAULT_STANDARD_TIERS,
      fundraiserRetail: DEFAULT_FUNDRAISER_RETAIL,
      kidsPricePerPerson: KIDS_DEFAULT_PRICE,
    },
    minimumGroupSize: DEFAULT_MINIMUM_GROUP_SIZE,
  },
  phoenix: {
    displayName: "Phoenix, AZ",
    // No venue list on file yet - same treatment as Orange County and San
    // Diego, where the render function supplies the "we'll send a list of
    // partners once we confirm which artist is available" fallback line
    // rather than inventing a link.
    venueLinks: [],
    pricing: {
      // shared.md: "San Diego, Orange County, Los Angeles, Sacramento,
      // Riverside County/Temecula, Tucson, and Phoenix use 45/40/35" - so
      // Phoenix was already on the default tables there before it had a key.
      corporateTiers: DEFAULT_CORPORATE_TIERS,
      standardTiers: DEFAULT_STANDARD_TIERS,
      fundraiserRetail: DEFAULT_FUNDRAISER_RETAIL,
      kidsPricePerPerson: KIDS_DEFAULT_PRICE,
    },
    // 8, confirmed by Christopher 2026-10-02. Only Sacramento is at 10.
    minimumGroupSize: DEFAULT_MINIMUM_GROUP_SIZE,
  },
  chattanooga: {
    displayName: "Chattanooga, TN",
    // No venue list on file yet - the render function supplies the "we'll
    // send a list of partners once we confirm which artist is available"
    // fallback rather than inventing a link.
    venueLinks: [],
    pricing: {
      // The default tables. shared.md names Kansas City and San Francisco Bay
      // as the only two locations with their own tiers, so Chattanooga sits in
      // the default group with everywhere else.
      corporateTiers: DEFAULT_CORPORATE_TIERS,
      standardTiers: DEFAULT_STANDARD_TIERS,
      fundraiserRetail: DEFAULT_FUNDRAISER_RETAIL,
      kidsPricePerPerson: KIDS_DEFAULT_PRICE,
    },
    // 8 - the default, ASSUMED rather than confirmed. Christopher gave 8
    // explicitly for Phoenix on 2026-10-02 but did not state one for
    // Chattanooga; only Sacramento is at 10. One line to change if
    // Tennessee runs a different minimum.
    minimumGroupSize: DEFAULT_MINIMUM_GROUP_SIZE,
  },
  "kansas-city": {
    displayName: "Kansas City, MO",
    venueLinks: [{ label: "Kansas City Venue List Link", url: KANSAS_CITY_VENUE_LIST }],
    pricing: {
      corporateTiers: KANSAS_CITY_CORPORATE_TIERS,
      standardTiers: KANSAS_CITY_STANDARD_TIERS,
      fundraiserRetail: KANSAS_CITY_FUNDRAISER_RETAIL,
      kidsPricePerPerson: KIDS_KANSAS_CITY_PRICE,
    },
    minimumGroupSize: DEFAULT_MINIMUM_GROUP_SIZE,
  },
};

export function getLocationInfo(key: PrivateEventLocationKey): PrivateEventLocationInfo {
  return PRIVATE_EVENT_LOCATIONS[key];
}

/** The minimum group size to quote for a given category at this location - fundraisers use the company-wide 12-person minimum regardless of location. */
export function minimumGroupSizeFor(
  loc: PrivateEventLocationInfo,
  category: PrivateEventCategory,
  leadBros = false
): number {
  const base = category === "fundraiser" ? FUNDRAISER_MINIMUM_GROUP_SIZE : loc.minimumGroupSize;
  // Math.max, not a replacement: the Lead Bros floor must never LOWER a
  // minimum. Sacramento already sits at 10, and fundraisers stay on
  // the company-wide 12 everywhere.
  return leadBros ? Math.max(base, LEAD_BROS_MINIMUM_GROUP_SIZE) : base;
}

// ---------------------------------------------------------------------------
// Template rendering.
// ---------------------------------------------------------------------------

/** First name for the "Hi [First Name]," greeting - falls back to "there" if we only have a full name or nothing. */
export function getFirstName(ctx: TicketContext): string {
  // The name the customer typed on the form beats the one Zendesk invented
  // from their email address - see extractFormContactName in util.ts.
  // #81249 was on file as "Bnieto1" and #81445 as "Crichardson".
  return (
    firstNameFromFullName(extractFormContactName(ctx)) ??
    firstNameFromFullName(ctx.requester?.name) ??
    "there"
  );
}

export interface RenderedQuote {
  category: PrivateEventCategory;
  locationKey: PrivateEventLocationKey;
  /** Plain-text version (used for the internal-review note, and as Zendesk's non-HTML comment.body fallback). */
  plainBody: string;
  /** HTML version with real <a href> hyperlinks. */
  htmlBody: string;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function joinLines(lines: Array<string | null | undefined>): string {
  return lines.filter((l): l is string => l !== null && l !== undefined).join("\n");
}

/** "Here's our partner venue list for Tucson, AZ — most don't charge extra beyond food and beverage costs per person." or the no-list-on-file fallback (never an invented link) - shared across all four templates. */
function venueOfferLines(loc: PrivateEventLocationInfo): Array<string | null> {
  if (loc.venueLinks.length === 0) {
    return [
      `Need a space? We'll send a list of partner venues once we confirm which artist is available for your date, rather than guessing at one now.`,
    ];
  }
  return [
    `Need a space? Here's our partner venue list for ${loc.displayName} — most don't charge for use of the space, but they do expect everyone to order food and drinks during the event.`,
    ...loc.venueLinks.map((l) => `${l.label}: ${l.url}`),
  ];
}

function venueLinksFor(loc: PrivateEventLocationInfo): VenueLink[] {
  return loc.venueLinks;
}

function toHtml(plainBody: string, links: VenueLink[]): string {
  const escaped = escapeHtml(plainBody);
  let html = escaped.replace(/\n/g, "<br>\n");
  for (const { label, url } of links) {
    const escapedLabel = escapeHtml(label);
    const escapedUrl = escapeHtml(url);
    const pattern = `${escapedLabel}: ${escapedUrl}`;
    html = html.split(pattern).join(`<a href="${escapedUrl}">${escapedLabel}</a>`);
  }
  return `<p>${html}</p>`;
}

const SIGN_OFF = ["Cheers,", "", "Jessica Muylle", "Private Event Coordinator, Painting & Vino"];

/** The first pricing tier is written as "8-29" in the tier tables, but the
 * quote must not advertise a band that starts below the minimum we are
 * actually quoting - Sacramento is a 10-guest market, and Lead Bros
 * inquiries are 10 everywhere. Rewrites the lower bound of the
 * first band to the effective minimum and leaves every later band alone
 * ("30-49", "50+" are unaffected). A band whose lower bound already matches,
 * or that has no leading number, is returned untouched. */
function tierRangeForDisplay(range: string, index: number, minimum: number): string {
  if (index !== 0) return range;
  return range.replace(/^\d+/, String(minimum));
}

/**
 * Reply for a party smaller than the group minimum: point them at public
 * classes instead of quoting a private event they cannot book.
 *
 * Wording follows Raimey's own hand-written reply on Wine and Canvas #30268
 * ("Since it's just the two of you, one of our public paint and sip classes
 * would be a great fit. Private parties start at 8 guests...") rather than
 * inventing a tone. Where a market has no calendar page on file, falls back to
 * the email address rather than guessing a link.
 */
export function renderBelowMinimumReply(
  firstName: string,
  locationDisplayName: string | null,
  calendarLink: string | null,
  minimum: number,
  guests: number
): { plainBody: string; htmlBody: string } {
  const groupPhrase = guests === 2 ? "just the two of you" : `a group of ${guests}`;
  const browseLabel = locationDisplayName
    ? `Browse upcoming classes in ${locationDisplayName}`
    : "Browse upcoming classes";
  const lines: Array<string | null> = [
    `Hi ${firstName},`,
    ``,
    `What a fun idea! Since it's ${groupPhrase}, one of our public paint and sip classes would be a great fit — you get the same artist-led, step-by-step painting experience, and there's no minimum.`,
    ``,
    `Private parties start at ${minimum} guests, so a public class is the easier way to go for a smaller group.`,
    ``,
    calendarLink
      ? `${browseLabel}: ${calendarLink}`
      : `${browseLabel} — email events@paintingandvino.com and we'll send you the current schedule.`,
    ``,
    `If your plans grow and you end up with ${minimum} or more, just reply here and I'll put a private quote together.`,
    ``,
    ...SIGN_OFF,
  ];
  const plainBody = joinLines(lines);
  const links: VenueLink[] = calendarLink ? [{ label: browseLabel, url: calendarLink }] : [];
  return { plainBody, htmlBody: toHtml(plainBody, links) };
}

/**
 * Sent when a location is on the PRIVATE_EVENT_ON_HOLD_LOCATIONS list: we
 * cannot staff private events there at the moment, so the customer gets a
 * straight answer rather than a quote we could not honour.
 *
 * Deliberately does NOT offer public classes the way the below-minimum reply
 * does: if there is no artist, there may be no public schedule either, and
 * pointing someone at a calendar we have not checked is worse than saying
 * nothing. It does invite a reply so their event can be noted - see the
 * comment on the pipeline branch about who owes that follow-up.
 */
export function renderLocationOnHoldReply(
  firstName: string,
  locationDisplayName: string | null
): { plainBody: string; htmlBody: string } {
  const where = locationDisplayName ? `in ${locationDisplayName}` : "in your area";
  const lines: Array<string | null> = [
    `Hi ${firstName},`,
    ``,
    `Thank you so much for reaching out about a private Painting and Vino event!`,
    ``,
    `I want to be straight with you rather than leave you waiting on a quote: private events ${where} are on hold at the moment while we bring a new artist on board, so we are not able to take a booking for your date right now.`,
    ``,
    `We are actively looking, and I am sorry for the disappointing timing - yours sounds like a lovely event to be part of.`,
    ``,
    `If you would like, just reply here and we will make a note of your event so we can reach out as soon as we are booking in the area again.`,
    ``,
    ...SIGN_OFF,
  ];
  const plainBody = joinLines(lines);
  return { plainBody, htmlBody: toHtml(plainBody, []) };
}

/** The travel-fee sentence every quote carries unless the inquiry names a town with a certain fee. */
const TRAVEL_FEE_LINE_GENERIC =
  `Please note: a travel fee may apply outside the greater city limits — we'll confirm before your date is locked in.`;

/**
 * Towns we cover from a market but that sit far enough outside it that a
 * travel fee is CERTAIN rather than possible, so the quote says "will be
 * required" instead of "may apply". Matched against the ticket text with the
 * same whole-token matcher the location resolver uses, so "walnut creek"
 * cannot fire on "walnut".
 */
const CERTAIN_TRAVEL_FEE_AREAS: ReadonlyArray<{
  keywords: readonly string[];
  locationKey: PrivateEventLocationKey;
  line: string;
}> = [
  {
    // Christopher, 2026-12-07 (ticket #83245): "For now let's give it to
    // Sacramento just highlight a travel fee will be needed", and 2026-12-17:
    // "Anything on the east side - closer to Sacramento can still happen with
    // a travel fee." These are the east-side Bay Area towns Sacramento's
    // artist covers while San Francisco Bay is on hold. The list mirrors the
    // east-side block of Sacramento's match_keywords in
    // config/locations.yaml, which explains why each town is state-qualified
    // and why Oakland, Berkeley, Richmond, El Cerrito, Hayward, Fremont and
    // Brentwood are left out. KEEP THE TWO LISTS IN STEP: a town routed to
    // Sacramento without being here would quote with the soft "may apply"
    // line instead.
    //
    // The sentence names no town, so it reads correctly for all of them.
    keywords: [
      "walnut creek", "san ramon", "orinda", "moraga",
      "concord, ca", "concord ca", "pleasant hill, ca", "pleasant hill ca",
      "martinez, ca", "martinez ca", "clayton, ca", "clayton ca",
      "antioch, ca", "antioch ca", "pittsburg, ca", "pittsburg ca",
      "oakley, ca", "oakley ca", "danville, ca", "danville ca",
      "lafayette, ca", "lafayette ca",
      "pleasanton", "livermore", "castro valley", "dublin, ca", "dublin ca",
      "vacaville", "benicia", "suisun city",
      "fairfield, ca", "fairfield ca", "vallejo, ca", "vallejo ca",
      "dixon, ca", "dixon ca",
      "tracy, ca", "tracy ca",
    ],
    locationKey: "sacramento",
    line:
      `Please note: your location is outside our Sacramento artist's local area, so a travel fee will be required for your event — we'll confirm the exact amount before your date is locked in.`,
  },
];

/**
 * The travel-fee sentence for this quote: the area-specific "will be
 * required" line when the inquiry names such a town, otherwise the generic
 * "may apply" line.
 */
export function travelFeeLineFor(locationKey: PrivateEventLocationKey, ctx: TicketContext): string {
  const text = getTicketMatchText(ctx);
  const hit = CERTAIN_TRAVEL_FEE_AREAS.find(
    (area) => area.locationKey === locationKey && area.keywords.some((k) => keywordMatches(text, k))
  );
  return hit ? hit.line : TRAVEL_FEE_LINE_GENERIC;
}

export function renderPrivateEventQuote(
  ctx: TicketContext,
  category: PrivateEventCategory,
  locationKey: PrivateEventLocationKey
): RenderedQuote {
  const loc = getLocationInfo(locationKey);
  const firstName = getFirstName(ctx);
  const leadBros = isLeadBrosInquiry(ctx);
  const travelLine = travelFeeLineFor(locationKey, ctx);

  switch (category) {
    case "corporate":
      return renderCorporateOrStandard(loc, locationKey, firstName, "corporate", travelLine, leadBros);
    case "fundraiser":
      return renderFundraiser(loc, locationKey, firstName, travelLine, leadBros);
    case "kiddos":
      return renderKids(loc, locationKey, firstName, travelLine, leadBros);
    case "standard":
    default:
      return renderCorporateOrStandard(loc, locationKey, firstName, "standard", travelLine, leadBros);
  }
}

// Corporate and standard share the same shape (shared.md's numbered
// checklist), differing only in which pricing tier and opening line are
// used - matching how the real macros are described as picking between
// "Private Event Inquiry - Corporate/Business Quote" vs "...Standard
// Quote" based on the same underlying info.
function renderCorporateOrStandard(
  loc: PrivateEventLocationInfo,
  locationKey: PrivateEventLocationKey,
  firstName: string,
  category: "corporate" | "standard",
  travelLine: string,
  leadBros = false
): RenderedQuote {
  const tiers = category === "corporate" ? loc.pricing.corporateTiers : loc.pricing.standardTiers;
  const minimum = minimumGroupSizeFor(loc, category, leadBros);
  const opener =
    category === "corporate"
      ? `Thank you for reaching out about a corporate event with Painting and Vino — we'd love to help make it a memorable one for your team!`
      : `What a fun occasion to plan for — thank you for reaching out about a private Painting and Vino event!`;

  const plainBody = joinLines([
    `Hi ${firstName},`,
    ``,
    opener,
    ``,
    `We're 100% mobile — we bring everything needed to paint (canvases, easels, aprons, table covers) right to your home, office, or a venue of your choice. You (or your venue) provide the space, tables, and chairs, and you're welcome to serve your own food and drinks.`,
    ``,
    ...venueOfferLines(loc),
    ``,
    `Pricing for ${loc.displayName} (per person, 3-hour event, standard 16x20 canvas):`,
    `Minimum group size: ${minimum} guests`,
    `${tiers.map((t, i) => `$${t.pricePerPerson}/person (${tierRangeForDisplay(t.range, i, minimum)} guests)`).join(", ")}`,
    travelLine,
    ``,
    `A deposit locks in your date — it covers 2 seats or 20% of your expected headcount, whichever is higher. It's non-refundable but transferable to a future date for up to one year. The remaining balance is due the day before your event. Up to 3 no-shows can still be refunded or credited off the final invoice, as long as your group stays at or above the ${minimum}-guest minimum.`,
    ``,
    `You can choose any painting from our portfolio (we'll send the link once your deposit is in), or go custom for an extra $75 flat fee. We also offer other project formats on request — glass painting, board painting, pet portraits (send us photos at least 3 days ahead), and Couples Events — just ask for current pricing.`,
    ``,
    `Ready to lock in your date? Just reply with your preferred date and approximate headcount and I'll check availability right away — dates go fast, especially on weekends!`,
    ``,
    ...SIGN_OFF,
  ]);

  const htmlBody = toHtml(plainBody, venueLinksFor(loc));
  return { category, locationKey, plainBody, htmlBody };
}

function renderFundraiser(loc: PrivateEventLocationInfo, locationKey: PrivateEventLocationKey, firstName: string, travelLine: string, leadBros = false): RenderedQuote {
  const retail = loc.pricing.fundraiserRetail;
  const keep = retail - FUNDRAISER_DISCOUNT;
  const minimum = minimumGroupSizeFor(loc, "fundraiser", leadBros);

  const plainBody = joinLines([
    `Hi ${firstName},`,
    ``,
    `Thank you for reaching out about hosting a Painting and Vino fundraiser — we'd love to help you raise money for your cause!`,
    ``,
    `We're 100% mobile — we bring everything needed to paint (canvases, easels, aprons, table covers) right to your home, office, or a venue of your choice. You (or your venue) provide the space, tables, and chairs, and you're welcome to serve your own food and drinks.`,
    ``,
    ...venueOfferLines(loc),
    ``,
    `Pricing for ${loc.displayName} (per person, 3-hour event, standard 16x20 canvas):`,
    `The group minimum to host a fundraising event is ${minimum} guests.`,
    `Standard rate: $${retail} per person — we keep $${keep}, and $${FUNDRAISER_DISCOUNT} per ticket goes to your cause by default (you're welcome to raise the ticket price above $${retail} to raise more).`,
    `If you're selling tickets to attendees, we'll need a donation receipt with your organization's EIN.`,
    travelLine,
    ``,
    `A deposit locks in your date — it covers 2 seats or 20% of your expected headcount, whichever is higher. It's non-refundable but transferable to a future date for up to one year. The remaining balance is due the day before your event.`,
    ``,
    `You can choose any painting from our portfolio, or go custom for an extra $75 flat fee. We also offer other project formats on request — glass painting, board painting, and pet portraits (send us photos at least 3 days ahead, a great option for animal rescues and shelters) — just ask for current pricing.`,
    ``,
    `Ready to lock in your date? Just reply with your preferred date and approximate headcount and I'll check availability right away — dates go fast, especially on weekends!`,
    ``,
    ...SIGN_OFF,
  ]);

  const htmlBody = toHtml(plainBody, venueLinksFor(loc));
  return { category: "fundraiser", locationKey, plainBody, htmlBody };
}

function renderKids(loc: PrivateEventLocationInfo, locationKey: PrivateEventLocationKey, firstName: string, travelLine: string, leadBros = false): RenderedQuote {
  const price = loc.pricing.kidsPricePerPerson;
  // shared.md doesn't state a separate minimum for Kids' events - using
  // this location's general private-event minimum as a reasonable
  // default (flagged, same as Wine and Canvas's INFERRED pricing notes).
  const minimum = minimumGroupSizeFor(loc, "kiddos", leadBros);

  const plainBody = joinLines([
    `Hi ${firstName},`,
    ``,
    `Thank you for reaching out about a Painting and Vino kids' event — we'd love to help make it a fun one! Our kids' events are designed for ages 6 and up (adults are welcome to join in too).`,
    ``,
    `We're 100% mobile — we bring everything needed to paint (canvases, easels, aprons, table covers) right to your home, office, or a venue of your choice. You (or your venue) provide the space, tables, and chairs, and you're welcome to serve your own food and drinks (we don't provide food, drinks, or cookies).`,
    ``,
    ...venueOfferLines(loc),
    ``,
    `Pricing for ${loc.displayName}: $${price} per person, minimum group size ${minimum} guests.`,
    travelLine,
    ``,
    `A deposit locks in your date — it covers 2 seats or 20% of your expected headcount, whichever is higher. It's non-refundable but transferable to a future date for up to one year. The remaining balance is due the day before your event.`,
    ``,
    `You can choose any painting from our portfolio (we'll send the link once your deposit is in), or go custom for an extra $75 flat fee.`,
    ``,
    `Ready to lock in your date? Just reply with your preferred date and approximate headcount and I'll check availability right away — dates go fast, especially on weekends!`,
    ``,
    ...SIGN_OFF,
  ]);

  const htmlBody = toHtml(plainBody, venueLinksFor(loc));
  return { category: "kiddos", locationKey, plainBody, htmlBody };
}
