import fs from "node:fs";
import path from "node:path";
import "dotenv/config";

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name} (see .env.example)`);
  return v;
}

export const CONFIG_DIR = path.resolve(process.cwd(), "config");
export const RULES_PATH = path.join(CONFIG_DIR, "rules.yaml");
export const LOCATIONS_PATH = path.join(CONFIG_DIR, "locations.yaml");
export const KNOWLEDGE_BASE_DIR = path.join(CONFIG_DIR, "knowledge-base");
export const SHARED_KNOWLEDGE_BASE_PATH = path.join(KNOWLEDGE_BASE_DIR, "shared.md");
export const LOCATION_KNOWLEDGE_BASE_DIR = path.join(KNOWLEDGE_BASE_DIR, "locations");

export function loadSharedKnowledgeBase(): string {
  return fs.readFileSync(SHARED_KNOWLEDGE_BASE_PATH, "utf-8");
}

/** Returns the location-specific snippet, or null if that location has no file (yet). */
export function loadLocationSnippet(file: string): string | null {
  const p = path.join(LOCATION_KNOWLEDGE_BASE_DIR, file);
  if (!fs.existsSync(p)) return null;
  return fs.readFileSync(p, "utf-8");
}

export type Mode = "draft" | "auto";

// Zendesk custom field used by the "order_confirmation" rule action (see
// src/pipeline.ts): the "Reason for Customer Contacting Us" tagger field.
// Setting it to this option's value also auto-applies the matching
// "order_confirmation" Zendesk tag. Configurable via env in case the field
// or option ever gets rebuilt with a new ID, but these defaults are the
// real IDs confirmed against ticket #81025 on Painting and Vino's Zendesk.
export const ORDER_CONFIRMATION_FIELD_ID = Number(process.env.ORDER_CONFIRMATION_FIELD_ID ?? 114096070134);
export const ORDER_CONFIRMATION_FIELD_VALUE = process.env.ORDER_CONFIRMATION_FIELD_VALUE ?? "order_confirmation";

// "Reason for Customer Contacting Us" option for a storefront order in
// which an individual guest paid for their own seat at someone else's
// private party - the order body carries a "Paint Party Guest ..." product
// line (see findPaintPartyGuestLineItem in src/util.ts).
//
// Christopher, 2026-10-22: "Paint Party Guest tickets should be pending
// status and the reason for contacting should be Private Event Payment."
// He added the option while this was being built; read off the live field
// (114096070134) the same day, it is named "Private Event Party Guest
// Order" with value "private_event_party_guest_order". Zendesk silently
// ignores a tagger value that is not one of the field's options, so this
// has to match exactly.
// Christopher, 2026-11-16: "All orders for Deposit or Paint Party Guest should
// go to pending so the event coordinator can note the payment was made." The
// option already existed on this brand's Reason field (verified live
// 2026-11-16: private_event_deposit => "Private Event Deposit"); nothing was
// reading it, so every deposit order was filed as a plain Order Confirmation
// and closed.
export const PRIVATE_EVENT_DEPOSIT_FIELD_VALUE =
  process.env.PRIVATE_EVENT_DEPOSIT_FIELD_VALUE ?? "private_event_deposit";

export const PRIVATE_EVENT_PARTY_GUEST_ORDER_FIELD_VALUE =
  process.env.PRIVATE_EVENT_PARTY_GUEST_ORDER_FIELD_VALUE ?? "private_event_party_guest_order";

// "Reason for Customer Contacting Us" option for the storefront's
// newsletter form notifications - "New submission from Newsletter Signup"
// subject lines (Christopher, 2026-10-22: "Tickets with New submission from
// Newsletter Signup subject lines should be closed with reason for
// contacting newsletter signup and status closed with solved").
//
// NOTE the value differs between the two brands, so do not copy Wine and
// Canvas's: that field's option is "Newsletter Sign up" with value
// "newsletter_sign_up" (three words), while this one is "Newsletter Signup"
// with value "newsletter_signup". Read off Painting and Vino's live field
// (114096070134) on 2026-10-22. Zendesk silently ignores a tagger value
// that is not one of the field's options, which would leave the field blank
// on every ticket, so this has to match exactly.
export const NEWSLETTER_SIGNUP_FIELD_VALUE = process.env.NEWSLETTER_SIGNUP_FIELD_VALUE ?? "newsletter_signup";

// "Reason for Customer Contacting Us" option for PayPal's own "Notification
// of payment received" emails (Christopher, 2026-09-24). Confirmed against
// the live field and against ticket #81322, which he filed by hand as a
// sample: option "PayPal Receipt", value "paypal_receipt".
export const PAYPAL_RECEIPT_FIELD_VALUE = process.env.PAYPAL_RECEIPT_FIELD_VALUE ?? "paypal_receipt";

// Same "Reason for Customer Contacting Us" tagger field (114096070134) used
// by the "licensee_initial_response" rule action (see src/pipeline.ts), just
// a different option value - matches Zendesk's own "Licensee Initial
// Response" macro (id 43362301834899) on Painting and Vino, confirmed
// against real tickets #81030 and #81022 (both tagged
// artist__licensee_or_venue after that macro was applied by hand). The
// macro's reply text is copied verbatim below so the automated version
// matches what Christopher already sends for every one of these.
export const LICENSEE_INITIAL_RESPONSE_FIELD_VALUE =
  process.env.LICENSEE_INITIAL_RESPONSE_FIELD_VALUE ?? "artist__licensee_or_venue";
export const LICENSEE_INITIAL_RESPONSE_TEXT =
  process.env.LICENSEE_INITIAL_RESPONSE_TEXT ??
  'Please respond with "RECEIVED" so we know you are receiving our responses.';

// Tag applied by pipeline.ts the moment a private event quote actually
// auto-sends (event_booking_question, bypassDraftModeForAutoSend, high
// confidence - see pipeline.ts) - this is the follow-up poller's
// (src/followups.ts) entry point into its 24h/72h/120h "no response"
// sequence, per Christopher 2026-09-18. Always paired with a
// `${PRIVATE_EVENT_QUOTE_SENT_TAG}_<category>` tag (category = fundraiser |
// kiddos | standard | corporate, from DraftResult.eventCategory) so the
// poller knows which email 2 variant to send without re-deriving it.
// Text that only a real private-event FORM submission carries. Anything
// reaching the private-event branch WITHOUT all of these is free-form
// email, and free-form email is where every misfire has come from -
// Christopher, 2026-09-30: "Only auto-quote what came through the
// private-event form. If not a private event form it should be made a
// draft if it isn't 100% sure."
//
// Checked against live tickets before being chosen: every genuine form
// submission carries them, and none of the tickets that misfired
// (#81443 staff mail, #81500 a booked customer's quoted confirmation,
// #81301/#81302 agent threads) carry any.
export const PRIVATE_EVENT_FORM_MARKERS = (
  process.env.PRIVATE_EVENT_FORM_MARKERS ?? "source page|paintingandvino.com/"
)
  .split("|")
  .map((m) => m.trim().toLowerCase())
  .filter(Boolean);

export const PRIVATE_EVENT_QUOTE_SENT_TAG = "private_event_quote_sent";
/** The party is smaller than the group minimum, so we pointed them at public
 * classes instead of quoting. Deliberately NOT accompanied by
 * PRIVATE_EVENT_QUOTE_SENT_TAG: there is no quote to follow up on. */
export const PRIVATE_EVENT_BELOW_MINIMUM_TAG = "private_event_below_minimum";
/** Marks a ticket whose FIRST comment is ours - an outbound message we sent,
 * not an inbound inquiry. Nothing automated answers or follows up on these. */
export const OUTBOUND_THREAD_TAG = "private_event_outbound_thread";
/** Stamped by the pipeline when the customer replies after a quote went out. The
 * follow-up sweep treats it as a hard stop: a ticket with a live conversation on
 * it never gets an automated "did you get my quote?" nudge, whatever its status. */
export const PRIVATE_EVENT_REPLY_AFTER_QUOTE_TAG = "private_event_reply_after_quote";

// Stamped when we send a clarifying first response (focus and/or location
// unknown). Its only job is to make sure we ask ONCE: if the customer's
// reply still doesn't tell us, the ticket goes to a human rather than
// getting a second round of questions. Christopher, 2026-09-25.
// "Reason for Customer Contacting Us" option for private-event inquiries.
// Confirmed against the live field's option list: "Private Event Inquiry".
// Christopher, 2026-09-28 - until now nothing in this codebase set it, so
// every private-event ticket that had it got it by hand (all set via=web),
// and the ones nobody remembered stayed blank (#81426, #81246). Applied on
// every private-event path now, including the ones that hand the ticket to
// a human, so the categorisation doesn't depend on which branch a ticket
// happened to take.
export const PRIVATE_EVENT_FIELD_VALUE = process.env.PRIVATE_EVENT_FIELD_VALUE ?? "private_event_inquiry";

export const PRIVATE_EVENT_CLARIFICATION_SENT_TAG = "private_event_clarification_sent";

// Guards the "private_event_quote" pipeline branch against auto-quoting a
// message that only LOOKS like a private-event inquiry because it came
// from one of Painting and Vino's own internal/staff mailboxes, not a
// real customer. Confirmed on ticket #81236 (Morgan Palla, Event
// Coordinator/Artist OC & LA, requester paintingandvino.noc@gmail.com)
// proactively following up with a past customer on a closed ticket - the
// requester on that new ticket is Morgan herself, not the customer she
// was writing to, so her own outreach message was read as the "latest
// customer message" and auto-quoted. She emails FROM an address that is
// itself named after the brand ("paintingandvino.noc@gmail.com") rather
// than a personal address - see isInternalBrandSender in src/util.ts. A
// real customer's email is essentially never going to start with the
// company's own name.
export const PRIVATE_EVENT_INTERNAL_SENDER_PREFIX = "paintingandvino";

// The brand's own mail domains. Anything arriving FROM one of these is
// staff, never a customer - see isInternalBrandSender in src/util.ts and
// ticket #81443 (2026-09-29) for the incident that added this.
// Individual staff addresses that neither the brand-name prefix nor the
// brand domain would catch. Bonnie coordinates private events for BOTH
// brands from wineandcanvas.events@gmail.com - so on Wine and Canvas the
// "wineandcanvas" prefix catches her, and on Painting and Vino nothing
// would have. Christopher supplied the address 2026-09-30; adding it here
// closes the same gap #81443 opened, one brand over.
export const PRIVATE_EVENT_INTERNAL_SENDER_ADDRESSES = (
  process.env.PRIVATE_EVENT_INTERNAL_SENDER_ADDRESSES ?? "wineandcanvas.events@gmail.com"
)
  .split(",")
  .map((a) => a.trim().toLowerCase())
  .filter(Boolean);

export const PRIVATE_EVENT_INTERNAL_SENDER_DOMAINS = (
  process.env.PRIVATE_EVENT_INTERNAL_SENDER_DOMAINS ?? "paintingandvino.com"
)
  .split(",")
  .map((d) => d.trim().toLowerCase())
  .filter(Boolean);

// Prefix for a tag recording WHICH location a quoted ticket matched (e.g.
// "private_event_location_tucson"), applied alongside
// PRIVATE_EVENT_QUOTE_SENT_TAG. The follow-up poller (src/followups.ts)
// reads this back for email 3's location-specific calendar link, rather
// than re-running location resolution against (possibly stale) ticket text
// days later.
// Locations whose own team handles their private-event quotes. We never
// auto-quote these - the ticket is tagged and left for a human to pass to
// that location.
//
// EMPTY as of 2026-10-01: Christopher, "I was just informed that Tucson
// should not be handling their own Private Event inquiries anymore", so
// Tucson is auto-quoted again like every other launched location. The
// mechanism stays because it is the right shape if another location asks
// (Christopher, 2026-09-29: "Tucson likes to handle their own Private Event
// quotes. Can we not answer theirs?"), and because it can be turned on
// again from Railway without a deploy - set
// PRIVATE_EVENT_SELF_MANAGED_LOCATIONS to a comma-separated list of
// location keys.
//
// Deliberately scoped to PRIVATE EVENTS only: every other kind of ticket
// for these locations (FAQs, orders, PayPal receipts) is handled exactly as
// before. Wine and Canvas's out_of_scope_location rule is the broader
// version of this idea - it excludes a city's tickets entirely - and is a
// separate thing.
export const PRIVATE_EVENT_SELF_MANAGED_LOCATIONS = (
  process.env.PRIVATE_EVENT_SELF_MANAGED_LOCATIONS ?? ""
)
  .split(",")
  .map((l) => l.trim().toLowerCase())
  .filter(Boolean);

// Locations we cannot staff right now. The customer gets a straight answer -
// private events there are paused, we are actively looking for an artist -
// instead of a quote we could not honour or silence.
//
// Christopher, 2026-12-17: "San Francisco is currently on hold for any
// private events until we find a new artist... We won't be able to service
// them for now. Tell them we are actively looking."
//
// Default below, so it takes effect on deploy. It is also env-overridable,
// which is how to LIFT the hold the day an artist signs without waiting for
// a deploy: set PRIVATE_EVENT_ON_HOLD_LOCATIONS on Railway (to another key,
// or to "none" for no locations at all). Removing the key from the default
// list below is the permanent version of the same thing.
//
// Scoped to PRIVATE EVENTS only, exactly like the self-managed list above:
// Bay Area FAQs, orders and receipts are handled as before.
const ON_HOLD_DEFAULT = ["san-francisco-bay"];
export const PRIVATE_EVENT_ON_HOLD_LOCATIONS = (
  process.env.PRIVATE_EVENT_ON_HOLD_LOCATIONS
    ? process.env.PRIVATE_EVENT_ON_HOLD_LOCATIONS.split(",")
    : ON_HOLD_DEFAULT
)
  .map((l) => l.trim().toLowerCase())
  .filter((l) => l && l !== "none");

/** Sent a "this location is on hold" reply instead of a quote. */
export const PRIVATE_EVENT_ON_HOLD_TAG = "private_event_location_on_hold";

/**
 * "A human is working this ticket - automation, hands off."
 *
 * Raimey, 2026-11-04, on PV #82383: "I've gotten into the habit of clearing
 * the tags on tickets I'm actively working so the automations don't pick them
 * up, but that's easy to miss."
 *
 * Clearing the tags is the worst possible way to achieve that, because the
 * tags ARE the guards: private_event_quote_sent is what turns a later
 * customer reply into an internal note instead of a second quote, and
 * private_event_clarification_sent is what stops the intake questions being
 * asked twice. On #82383 the tags were cleared three times from the agent
 * interface and each clear was followed by exactly the canned email it was
 * meant to prevent - the intake questions, then the whole quote again, then
 * the intake questions again.
 *
 * So: one tag to ADD that silences everything, instead of a list to remove.
 * Checked by both the pipeline and the follow-up sweep.
 */
export const PRIVATE_EVENT_AGENT_WORKING_TAG = "private_event_agent_working";

export const PRIVATE_EVENT_LOCATION_TAG_PREFIX = "private_event_location_";

// Tags the follow-up poller (src/followups.ts) applies as each stage of the
// sequence fires, so a re-run never double-sends. Also used to detect that
// the sequence should stop (see followups.ts's isEligibleForFollowUp) -
// once the customer replies, Zendesk moves the ticket off "pending"
// automatically, which is the actual stop signal; these tags are purely
// per-stage idempotency guards.
export const FOLLOW_UP_1_SENT_TAG = "private_event_followup_1_sent";
export const FOLLOW_UP_2_SENT_TAG = "private_event_followup_2_sent";
export const FOLLOW_UP_3_SENT_TAG = "private_event_followup_3_sent";

export const env = {
  zendesk: {
    subdomain: required("ZENDESK_SUBDOMAIN"),
    email: required("ZENDESK_EMAIL"),
    apiToken: required("ZENDESK_API_TOKEN"),
  },
  webhookSecret: process.env.ZENDESK_WEBHOOK_SECRET ?? "",
  ai: {
    apiKey: required("ANTHROPIC_API_KEY"),
    model: process.env.ANTHROPIC_MODEL ?? "claude-sonnet-4-5",
  },
  mode: (process.env.MODE === "auto" ? "auto" : "draft") as Mode,
  brand: process.env.BRAND ?? "painting_and_vino",
  port: Number(process.env.PORT ?? 3000),
};

// Daily private-event digest (src/digest.ts). Off by default: it emails
// real people, so it stays dark until DIGEST_ENABLED=true is set in
// Railway. Everything else is overridable without a deploy.
export const DIGEST_ENABLED = process.env.DIGEST_ENABLED === "true";
export const DIGEST_BRAND_LABEL = process.env.DIGEST_BRAND_LABEL ?? "Painting and Vino";
export const DIGEST_TO = process.env.DIGEST_TO ?? "chris@paintingandvino.com";
export const DIGEST_CC = (process.env.DIGEST_CC ?? "jessica@paintingandvino.com")
  .split(",")
  .map((e) => e.trim())
  .filter(Boolean);
// Hour of the day, US Eastern, at or after which the digest goes out.
export const DIGEST_HOUR_ET = Number(process.env.DIGEST_HOUR_ET ?? 7);
