// The core pipeline: fetch ticket -> run rules -> draft with AI -> act.
// Shared by the live webhook server (src/index.ts) and the local mock test
// (scripts/test-local.ts) so both exercise identical logic.

import type { IAiDrafter } from "./ai.js";
import type { RulesEngine } from "./rules.js";
import type { LocationResolver } from "./locations.js";
import type { IZendeskClient, ZendeskStatus } from "./zendesk.js";
import type { Mode } from "./config.js";
import {
  ORDER_CONFIRMATION_FIELD_ID,
  ORDER_CONFIRMATION_FIELD_VALUE,
  NEWSLETTER_SIGNUP_FIELD_VALUE,
  PRIVATE_EVENT_DEPOSIT_FIELD_VALUE,
  PRIVATE_EVENT_PARTY_GUEST_ORDER_FIELD_VALUE,
  PAYPAL_RECEIPT_FIELD_VALUE,
  LICENSEE_INITIAL_RESPONSE_FIELD_VALUE,
  LICENSEE_INITIAL_RESPONSE_TEXT,
  PRIVATE_EVENT_QUOTE_SENT_TAG,
  PRIVATE_EVENT_FORM_MARKERS,
  PRIVATE_EVENT_CLARIFICATION_SENT_TAG,
  PRIVATE_EVENT_FIELD_VALUE,
  PRIVATE_EVENT_LOCATION_TAG_PREFIX,
  PRIVATE_EVENT_SELF_MANAGED_LOCATIONS,
  PRIVATE_EVENT_ON_HOLD_LOCATIONS,
  PRIVATE_EVENT_ON_HOLD_TAG,
  PRIVATE_EVENT_INTERNAL_SENDER_PREFIX,
  PRIVATE_EVENT_INTERNAL_SENDER_DOMAINS,
  PRIVATE_EVENT_INTERNAL_SENDER_ADDRESSES,
  PRIVATE_EVENT_REPLY_AFTER_QUOTE_TAG,
  OUTBOUND_THREAD_TAG,
  PRIVATE_EVENT_BELOW_MINIMUM_TAG,
  PRIVATE_EVENT_AGENT_WORKING_TAG,
} from "./config.js";
import type { DraftResult, RuleDecision, TicketContext } from "./types.js";
import {
  extractOrderTotal,
  findDepositLineItem,
  orderDiscountOrVoucherUsed,
  findPaintPartyGuestLineItem,
  extractFormContactName,
  getLatestComment,
  looksLikeReceivedConfirmation,
  looksMachineDerivedName,
  looksLikePrivateEventFormSubmission,
  isInternalBrandSender,
  extractGuestCount,
  extractCalendarLink,
} from "./util.js";
import { classifyPrivateEvent, renderPrivateEventQuote, resolvePrivateEventLocationKey,
  renderBelowMinimumReply,
  renderLocationOnHoldReply,
  minimumGroupSizeFor,
  isLeadBrosInquiry,
  getLocationInfo,
  getFirstName,
  mentionsNonprofitStatus,
} from "./private-event-quotes.js";
import { renderClarifier, type ClarifierKind } from "./private-event-clarifiers.js";

export interface PipelineResult {
  ticketId: number;
  ruleDecision: RuleDecision;
  matchedLocation: string | null;
  // Absent when the rules engine short-circuited to "no_action",
  // "order_confirmation", "licensee_initial_response", or
  // "private_event_quote" (e.g. an out-of-scope-location ticket, an
  // automated new-order notification, an automated licensee-application
  // notification, or a mechanically-quoted private event) - the AI is
  // never called for those, so there's nothing to draft and no cost
  // incurred.
  draft?: DraftResult;
  finalAction:
    | "posted_public_reply"
    | "posted_internal_note"
    | "skipped_out_of_scope"
    | "order_confirmation_solved"
    | "private_event_party_guest_order_pending"
    | "private_event_deposit_pending"
    | "order_confirmation_held_discount_or_voucher"
    | "newsletter_signup_solved_and_closed"
    | "paypal_receipt_solved_and_closed"
    | "order_confirmation_left_open"
    | "licensee_initial_response_sent"
    | "licensee_initial_response_already_sent"
    | "licensee_received_confirmed_resolved"
    | "private_event_needs_location"
    | "private_event_clarification_sent"
  | "private_event_below_minimum"
  | "private_event_location_on_hold"
    | "private_event_held_not_form"
    | "private_event_self_managed_location"
    | "no_op";
  mode: Mode;
}

export interface PipelineDeps {
  zendesk: IZendeskClient;
  rules: RulesEngine;
  locations: LocationResolver;
  ai: IAiDrafter;
  sharedKnowledgeBase: string;
  loadLocationSnippet: (file: string) => string | null;
  mode: Mode;
}

/**
 * Combines the shared knowledge base with the matched location's snippet
 * (if any), so the AI gets location-specific pricing/booking/venue info
 * instead of a generic answer. If no location was identified, the shared
 * doc already instructs the AI to ask rather than guess.
 */
function buildKnowledgeBase(
  deps: PipelineDeps,
  ctx: TicketContext
): { text: string; locationDisplayName: string | null; locationSlug: string | null } {
  const match = deps.locations.resolve(ctx);
  if (!match) {
    return { text: deps.sharedKnowledgeBase, locationDisplayName: null, locationSlug: null };
  }
  const snippet = deps.loadLocationSnippet(match.file);
  if (!snippet) {
    // Location matched but has no file yet (e.g. Adrian/Cadillac MI) - fall
    // back to shared-only rather than erroring the whole ticket.
    return { text: deps.sharedKnowledgeBase, locationDisplayName: match.displayName, locationSlug: match.slug };
  }
  const text = [deps.sharedKnowledgeBase, "---", `# Matched location: ${match.displayName}`, snippet].join(
    String.fromCharCode(10, 10)
  );
  return { text, locationDisplayName: match.displayName, locationSlug: match.slug };
}

/**
 * A view of the ticket whose "latest customer message" is the customer's
 * WHOLE side of the thread - the original inquiry plus every reply they
 * have sent - used only once a clarifying question has gone out.
 *
 * getTicketMatchText deliberately looks at the latest customer message
 * alone, which is right for a fresh inquiry. It is wrong for an answer to
 * a clarifying question: on ticket #29509 (Taylor Rosand, 2026-09-29) the
 * contact form supplied "Location: Fort Lauderdale, FL" and we asked what
 * the occasion was. She answered "It's a team building, self care evening
 * for my team of therapists" - which names the focus but of course does
 * NOT repeat her location. Matching on that reply alone, the focus was
 * suddenly clear and the LOCATION had gone missing, so she was told her
 * event was still unclear. Every detail the customer has given us has to
 * stay in view.
 */
function withFullCustomerHistory(ctx: TicketContext): TicketContext {
  const customerComments = ctx.comments.filter((c) => c.author_id === ctx.ticket.requester_id);
  const latest = customerComments[customerComments.length - 1];
  if (!latest) return ctx;
  const merged = [ctx.ticket.description ?? "", ...customerComments.map((c) => c.body)].join(String.fromCharCode(10));
  return { ...ctx, comments: ctx.comments.map((c) => (c === latest ? { ...c, body: merged } : c)) };
}

export async function processTicket(deps: PipelineDeps, ticketId: number): Promise<PipelineResult> {
  const ctx: TicketContext = await deps.zendesk.getTicketContext(ticketId);

  const ruleDecision = deps.rules.evaluate(ctx);

  // "no_action" means this ticket is out of scope entirely (e.g. a location
  // we don't provide support for) - never reply to it or answer on its
  // behalf. No AI call, no comment. Only tags are applied.
  //
  // Status: a brand-new ticket gets moved from "new" to "open" so it
  // surfaces in the queue for Bonnie to notice and forward to whoever
  // actually owns it. It must NOT force status on every reprocess, though -
  // this webhook re-fires on ANY ticket update, including an agent marking
  // the ticket Solved themselves, which re-matches the same rule. Forcing
  // status:"open" unconditionally here was silently reopening tickets
  // agents had just solved seconds earlier - confirmed as the cause of
  // Painting and Vino tickets refusing to stay Solved, 2026-09-13. Once a
  // human has moved it off "new" (solved it, left it pending, whatever),
  // leave status alone from then on.
  if (ruleDecision.action === "no_action") {
    const statusUpdate: { status?: ZendeskStatus } = ctx.ticket.status === "new" ? { status: "open" } : {};
    await deps.zendesk.updateTicket(ticketId, { ...statusUpdate, addTags: ruleDecision.addTags });
    return { ticketId, ruleDecision, matchedLocation: null, finalAction: "skipped_out_of_scope", mode: deps.mode };
  }

  // "order_confirmation" is a purely mechanical rule for automated "New
  // order" notification tickets from the storefront - it's not a real
  // support question, so no AI draft and no reply/comment of any kind, in
  // draft mode or auto mode alike. We just categorize the ticket (which
  // also auto-applies Zendesk's "order_confirmation" tag via the tagger
  // field) and close it - UNLESS the order total is $0 or unparseable, in
  // which case it's left Open for Bonnie to check by hand.
  if (ruleDecision.action === "order_confirmation") {
    const description = ctx.ticket.description ?? "";

    // An individual guest paying for their own seat at someone else's
    // private party. Left PENDING rather than Solved, and filed under its
    // own reason so private-event money is not buried in the ~21,500
    // ordinary Order Confirmation tickets.
    //
    // Christopher, 2026-10-22: "Paint Party Guest tickets should be pending
    // status and the reason for contacting should be Private Event Payment."
    //
    // Still mechanical: no AI call and no comment of any kind, same as every
    // other order notification. Nobody is writing in.
    //
    // Deposits are handled too as of 2026-11-16 (see the branch below), so
    // this is no longer the only private-event payment this brand knows
    // about. The guest check stays FIRST, which keeps the four live orders
    // carrying both a Deposit line and a Paint Party Guest line (#79922,
    // #82241, #82022, #81605) filing exactly as they do today. Both now go
    // Pending either way, so the precedence only decides which Reason they
    // carry - flagged to Christopher rather than quietly reassigned.
    const guestLine = findPaintPartyGuestLineItem(description);
    if (guestLine) {
      await deps.zendesk.updateTicket(ticketId, {
        status: "pending",
        addTags: ruleDecision.addTags,
        fields: [{ id: ORDER_CONFIRMATION_FIELD_ID, value: PRIVATE_EVENT_PARTY_GUEST_ORDER_FIELD_VALUE }],
      });
      return {
        ticketId,
        ruleDecision,
        matchedLocation: null,
        finalAction: "private_event_party_guest_order_pending",
        mode: deps.mode,
      };
    }

    // A private-event deposit. Same treatment as a guest order and for the
    // same reason: this is private-event money the coordinator has to note
    // against the booking, not an ordinary seat sale to be closed.
    //
    // Christopher, 2026-11-16, on PV order #222238 ("Deposit - 2 Seats",
    // $100, HD Supply Holiday Party): "All orders for Deposit or Paint Party
    // Guest should go to pending so the event coordinator can note the
    // payment was made." Its ticket #82724 had been Solved and tagged a plain
    // order_confirmation - as had all 32 deposit orders since 2026-08-01
    // (31 closed, 1 solved, none ever Pending).
    //
    // Still mechanical: no AI call and no comment, same as every other order
    // notification. Nobody is writing in.
    //
    // NOT ported from Wine and Canvas: its second-payment/Final Balance
    // split, which keys off the event id in the SKU. This brand's line-item
    // parser deliberately does not read that id - #82724's deposit SKU is
    // "#222117-4-DEPOSIT---2-SEATS" on order #222238, so the second segment
    // is far too small to be an event id and the two segments do not mean
    // what they mean on the other brand. Every deposit here files as
    // Private Event Deposit until those semantics are confirmed against real
    // paired payments; private_event_final_balance exists on the field and
    // is simply unused.
    const depositLine = findDepositLineItem(description);
    if (depositLine) {
      await deps.zendesk.updateTicket(ticketId, {
        status: "pending",
        addTags: ruleDecision.addTags,
        fields: [{ id: ORDER_CONFIRMATION_FIELD_ID, value: PRIVATE_EVENT_DEPOSIT_FIELD_VALUE }],
      });
      return {
        ticketId,
        ruleDecision,
        matchedLocation: null,
        finalAction: "private_event_deposit_pending",
        mode: deps.mode,
      };
    }

    // A discount code or a redeemed gift voucher. Christopher, 2026-11-18:
    // "Tickets orders that have Gift Voucher or discount codes used should
    // only be closed by a human. Same with tickets orders with $0 totals."
    //
    // Left Open with needs_human. Solving is not a safe middle ground here:
    // a Zendesk automation on this account closes solved tickets a few days
    // later (confirmed on #82446, solved by this service 2026-11-04 and
    // closed by rule 2026-11-08), and a closed ticket cannot be reopened.
    //
    // #82446 is exactly the case this is for - a $40 seat with "Gift Voucher
    // Used: -$20.00", solved three seconds after it arrived and auto-closed
    // four days later. Correct under the old rules, held under these.
    //
    // Checked AFTER the guest and deposit branches: both of those go Pending,
    // which is not closed either, so they already satisfy the rule and keep
    // their own Reason. Flagged rather than assumed - say so if a voucher on
    // a private-event payment should instead land here.
    const reduced = orderDiscountOrVoucherUsed(description);
    if (reduced) {
      await deps.zendesk.updateTicket(ticketId, {
        status: "open",
        addTags: [...(ruleDecision.addTags ?? []), "needs_human", `order_${reduced}_used`],
        fields: [{ id: ORDER_CONFIRMATION_FIELD_ID, value: ORDER_CONFIRMATION_FIELD_VALUE }],
      });
      return {
        ticketId,
        ruleDecision,
        matchedLocation: null,
        finalAction: "order_confirmation_held_discount_or_voucher",
        mode: deps.mode,
      };
    }

    const total = extractOrderTotal(description);
    const status: ZendeskStatus = total !== null && total > 0 ? "solved" : "open";
    await deps.zendesk.updateTicket(ticketId, {
      status,
      addTags: ruleDecision.addTags,
      fields: [{ id: ORDER_CONFIRMATION_FIELD_ID, value: ORDER_CONFIRMATION_FIELD_VALUE }],
    });
    return {
      ticketId,
      ruleDecision,
      matchedLocation: null,
      finalAction: status === "solved" ? "order_confirmation_solved" : "order_confirmation_left_open",
      mode: deps.mode,
    };
  }

  // "newsletter_signup" - the storefront's newsletter form notifications,
  // subject "New submission from Newsletter Signup". Same shape as
  // order_confirmation above: nobody is asking anything, so no AI call and
  // no reply of any kind, draft or auto mode alike. Categorize it (which
  // also auto-applies Zendesk's own tag for that option via the tagger
  // field), then Solve and Close.
  //
  // Christopher, 2026-10-22: "Tickets with New submission from Newsletter
  // Signup subject lines should be closed with reason for contacting
  // newsletter signup and status closed with solved."
  //
  // Solved and Closed go as two sequential updates so the ticket passes
  // through Solved on its way to Closed, matching Zendesk's normal status
  // flow - the same thing the order_confirmation and paypal_receipt
  // branches do, and verified over the API on Wine and Canvas's newsletter
  // tickets (e.g. #29280: solved(api) -> closed(api)). Zendesk rejects a
  // direct new -> closed jump.
  if (ruleDecision.action === "newsletter_signup") {
    await deps.zendesk.updateTicket(ticketId, {
      status: "solved",
      addTags: ruleDecision.addTags,
      fields: [{ id: ORDER_CONFIRMATION_FIELD_ID, value: NEWSLETTER_SIGNUP_FIELD_VALUE }],
    });
    await deps.zendesk.updateTicket(ticketId, { status: "closed" });
    return {
      ticketId,
      ruleDecision,
      matchedLocation: null,
      finalAction: "newsletter_signup_solved_and_closed",
      mode: deps.mode,
    };
  }

  // "paypal_receipt" - PayPal's own "Notification of payment received"
  // emails, which land in the support inbox because payments go to
  // info@paintingandvino.com. Not a customer question at all: nobody is
  // writing in, PayPal is. No AI call and no reply of any kind, draft or
  // auto mode alike.
  //
  // Christopher, 2026-09-24: "Notification of payment received - these
  // type of tickets are closed like orders but the reason for contact is
  // PayPal Receipt. I closed this one for a sample." The sample is ticket
  // #81322. Solved and Closed are applied as two sequential updates so the
  // ticket passes through Solved on the way to Closed, matching Zendesk's
  // normal status flow (verified working over the API on Wine and Canvas's
  // newsletter tickets, e.g. #29280: solved(api) -> closed(api)).
  //
  // Before this rule existed these fell through to general_faq - the
  // PayPal receipt body contains "Unit price", which hits that rule's
  // "price" keyword - and sat Open tagged faq_auto_answered.
  if (ruleDecision.action === "paypal_receipt") {
    await deps.zendesk.updateTicket(ticketId, {
      status: "solved",
      addTags: ruleDecision.addTags,
      fields: [{ id: ORDER_CONFIRMATION_FIELD_ID, value: PAYPAL_RECEIPT_FIELD_VALUE }],
    });
    await deps.zendesk.updateTicket(ticketId, { status: "closed" });
    return {
      ticketId,
      ruleDecision,
      matchedLocation: null,
      finalAction: "paypal_receipt_solved_and_closed",
      mode: deps.mode,
    };
  }

  // "licensee_initial_response" is a purely mechanical rule for automated
  // "New submission from Licensee Application" notification tickets from
  // the storefront's licensee application form - it's not a real support
  // question, so no AI draft. Unlike order_confirmation, this DOES send an
  // actual public reply, because that's the whole point: it's a fixed
  // deliverability-check message ("please respond RECEIVED") that Christopher
  // already sends by hand via Zendesk's own "Licensee Initial Response"
  // macro for every single one of these tickets, with zero variation - see
  // config.ts for the source. Categorizes the ticket (auto-applies the
  // "Artist, Licensee or Venue" reason/tag) and solves it, matching exactly
  // what that macro does. Runs in both draft and auto mode alike, same as
  // order_confirmation - this bypasses the usual MODE=draft human-review
  // hold because it's a fixed template, not an AI judgment call.
  if (ruleDecision.action === "licensee_initial_response") {
    // IDEMPOTENCY GUARD (added 2026-09-14 after ticket #81117): Zendesk's
    // "Support AI" trigger fires on ANY ticket update matching "Ticket
    // Created" OR "Comment is Public" - with no restriction on the
    // comment's author. The public reply posted just below satisfies that
    // second condition itself, so it was re-triggering this same webhook,
    // which re-evaluated this same rule (nothing about the match text
    // changes) and posted ANOTHER public reply - a tight loop, confirmed as
    // ~30 duplicate "please respond RECEIVED" emails to one real licensee
    // applicant in under 3 minutes before it stopped. Christopher is
    // tightening the Zendesk trigger condition itself (should stop the
    // re-trigger at the source), but this guard is a required backstop
    // regardless - it makes this branch safe to re-run no matter how many
    // times the webhook fires for the same ticket. Once handled, Zendesk's
    // tagger field auto-applies LICENSEE_INITIAL_RESPONSE_FIELD_VALUE
    // ("artist__licensee_or_venue") to the ticket - its presence means "the
    // fixed reply already went out," so skip rather than send it again.
    if (ctx.ticket.tags.includes(LICENSEE_INITIAL_RESPONSE_FIELD_VALUE)) {
      // AUTO-RESOLVE ON "RECEIVED" (added 2026-09-18 per Christopher): the
      // fixed reply above solves the ticket the moment it sends, so when
      // the applicant's "RECEIVED" reply lands, Zendesk auto-reopens the
      // ticket (its normal behavior for any reply to a solved ticket) and
      // this webhook fires again. Before this, that re-trigger was a pure
      // no-op (see the idempotency guard note above) - correct for
      // preventing a duplicate "please respond RECEIVED" send, but it also
      // meant every single one of these sat reopened in the queue for a
      // human to close by hand, even a clean, simple confirmation. Now: if
      // the ticket isn't already solved AND the latest reply is basically
      // just "RECEIVED" (see looksLikeReceivedConfirmation - deliberately
      // narrow, so a longer message that happens to mention "received" in
      // passing still goes to a human instead of being silently closed),
      // close it again with no further reply needed - matching what a
      // human would do by hand for a clean confirmation. Anything else
      // (a real question, an unrelated reply, silence) still falls through
      // to the plain no-op below, same as before.
      const latest = getLatestComment(ctx);
      const isReceivedConfirmation =
        ctx.ticket.status !== "solved" &&
        latest?.public &&
        latest.author_id === ctx.ticket.requester_id &&
        looksLikeReceivedConfirmation(latest.body);

      if (isReceivedConfirmation) {
        await deps.zendesk.updateTicket(ticketId, {
          status: "solved",
          addTags: ["licensee_received_confirmed"],
        });
        return {
          ticketId,
          ruleDecision,
          matchedLocation: null,
          finalAction: "licensee_received_confirmed_resolved",
          mode: deps.mode,
        };
      }

      return {
        ticketId,
        ruleDecision,
        matchedLocation: null,
        finalAction: "licensee_initial_response_already_sent",
        mode: deps.mode,
      };
    }
    await deps.zendesk.postComment(ticketId, LICENSEE_INITIAL_RESPONSE_TEXT, {
      isPublic: true,
      status: "solve",
      addTags: ruleDecision.addTags,
      fields: [{ id: ORDER_CONFIRMATION_FIELD_ID, value: LICENSEE_INITIAL_RESPONSE_FIELD_VALUE }],
    });
    return {
      ticketId,
      ruleDecision,
      matchedLocation: null,
      finalAction: "licensee_initial_response_sent",
      mode: deps.mode,
    };
  }

  // "private_event_quote" is a purely mechanical rule (config/rules.yaml's
  // event_booking_question) for private-event pricing inquiries - no AI
  // call. Christopher, 2026-09-22: "I don't want AI draft pending review.
  // We want you to answer the quotes automatically with templates I
  // already provided. Then do the follow up emails as trained." Replaces
  // the AI-drafted-with-confidence-gate approach this rule used from
  // 2026-09-18 (see git history) - that gate was a real reliability gap
  // (see ticket #81174: a quote could silently fall back to an unreviewed
  // internal note whenever the AI wasn't "highly confident"). Classifies
  // the inquiry (corporate/standard/kiddos/fundraiser) and location purely
  // by keyword (src/private-event-quotes.ts), and ALWAYS auto-sends - no
  // human review hold, unlike every other category on this brand. Tags the
  // ticket so the follow-up poller (src/followups.ts) picks it up for the
  // 24h/72h/120h no-response sequence - same tag scheme the old AI-drafted
  // path already used, so followups.ts needed no changes.
  // ---------------------------------------------------------------------
  // One guard for the whole conversational half of the pipeline: never act
  // on a ticket whose newest message is OUR OWN.
  //
  // This webhook fires on every ticket update, including the ones we cause.
  // Five separate incidents in September 2026 were all this same shape,
  // found one ticket at a time:
  //
  //   #29107  a hand-sent quote left no tag, so when the agent replied
  //           later we read her message as a new inquiry and sent the
  //           customer a SECOND copy of the quote
  //   #29490  an agent's reply produced an internal note claiming the
  //           customer had replied, plus a spurious needs_human
  //   #29229  our own 120h follow-up did the same to itself
  //   #29509  our own clarifying question was declared "still unclear
  //           after asking" two seconds after we posted it
  //   #81443  (related) staff mail read as a customer inquiry
  //
  // Each was patched in the branch where it surfaced, which is why the
  // next one kept appearing somewhere else. The rule belongs here instead:
  // if the last person to speak was not the customer, there is nothing for
  // the conversational branches to respond to.
  //
  // Deliberately placed AFTER the mechanical branches above
  // (order_confirmation, newsletter_signup, paypal_receipt and friends):
  // those file an automated notification rather than answer a person, and
  // must still run whoever commented last.
  // A human has claimed this ticket and wants the automation to stay out of
  // it. Sits with the other conversational guards - deliberately AFTER the
  // mechanical branches above, so an order confirmation or newsletter signup
  // still files normally even if someone tagged the ticket.
  //
  // This exists so nobody has to clear tags to get the same effect. Raimey
  // was doing that on PV #82383 and it produced the opposite result: the
  // cleared tags were the guards, so each clear was followed by the exact
  // canned email it was meant to prevent. See the note on
  // PRIVATE_EVENT_AGENT_WORKING_TAG in config.ts.
  if (ctx.ticket.tags.includes(PRIVATE_EVENT_AGENT_WORKING_TAG)) {
    return { ticketId, ruleDecision, matchedLocation: null, finalAction: "no_op", mode: deps.mode };
  }

  const newestCommentOnTicket = ctx.comments[ctx.comments.length - 1];
  if (newestCommentOnTicket && newestCommentOnTicket.author_id !== ctx.ticket.requester_id) {
    return {
      ticketId,
      ruleDecision,
      matchedLocation: null,
      finalAction: "no_op",
      mode: deps.mode,
    };
  }

  // A thread WE started. The first comment on a real inquiry is always the
  // customer's; when it is one of ours, this ticket is an outbound message
  // we sent - an internal note to a licensee, a re-engagement campaign, a
  // payment reminder - and whatever comes back is a reply to us, never a new
  // inquiry to answer automatically.
  //
  // WC #30265 (2026-10-12): Raimey emailed the Orlando licensee "are you
  // available?" and stacked the Artist Available macro on top of the Standard
  // ORL quote macro, which stamped private_event_quote_sent. PV #81725: a
  // re-engagement blast to a past customer drew "I did not initiate any
  // correspondence." PV #81443: the Tucson mailbox's payment reminder came
  // back as an inquiry and was auto-quoted "Hi Painting,".
  //
  // The newest-comment guard above does not cover this: on an outbound ticket
  // the recipient IS the requester, so their reply passes it.
  const firstCommentOnTicket = ctx.comments[0];
  if (firstCommentOnTicket && firstCommentOnTicket.author_id !== ctx.ticket.requester_id) {
    // Flag it once for a human, then stay quiet on every later update.
    if (!ctx.ticket.tags.includes(OUTBOUND_THREAD_TAG)) {
      await deps.zendesk.postComment(
        ticketId,
        [
          `[OUTBOUND THREAD - we sent the first message on this ticket]`,
          `Matched rule: ${ruleDecision.matchedRule}`,
          ``,
          `The first comment here is ours, not the requester's, so this ticket is an outbound message we sent rather than an inbound inquiry - nothing automated should answer it. Leaving it for a human.`,
        ].join("\n"),
        { isPublic: false, addTags: ["needs_human", OUTBOUND_THREAD_TAG] }
      );
    }
    return {
      ticketId,
      ruleDecision,
      matchedLocation: null,
      finalAction: "no_op",
      mode: deps.mode,
    };
  }

  if (ruleDecision.action === "private_event_quote") {
    // Idempotency guard: send the automated quote once per ticket, never
    // again. Without this, ANY later webhook call for this ticket -
    // including the customer's own reply, since this branch re-runs on
    // every ticket update, not just the first message - can re-match
    // event_booking_question's broad keyword list (people keep saying
    // "party"/"event"/"birthday" while confirming details) and re-send the
    // exact same quote email. Reported by Bonnie 2026-09-22 (ticket
    // #29199): "the same email is sending out over and over." Once
    // PRIVATE_EVENT_QUOTE_SENT_TAG is already on the ticket, any further
    // message is a real reply that needs a human, not another copy of the
    // template.
    if (ctx.ticket.tags.includes(PRIVATE_EVENT_QUOTE_SENT_TAG)) {

      const note = [
        `[PRIVATE EVENT - customer replied after the quote was already sent]`,
        `Matched rule: ${ruleDecision.matchedRule}`,
        `A private-event quote was already sent on this ticket, so this looks like the customer's reply rather than a fresh inquiry - needs a human, not another copy of the same quote.`,
      ].join(String.fromCharCode(10));
      await deps.zendesk.postComment(ticketId, note, {
        isPublic: false,
        addTags: ["needs_human", PRIVATE_EVENT_REPLY_AFTER_QUOTE_TAG],
        fields: [{ id: ORDER_CONFIRMATION_FIELD_ID, value: PRIVATE_EVENT_FIELD_VALUE }],
      });
      return {
        ticketId,
        ruleDecision,
        matchedLocation: null,
        finalAction: "posted_internal_note",
        mode: deps.mode,
      };
    }

    // Internal-sender guard: skip the automatic quote when the requester
    // is one of Painting and Vino's own internal/staff mailboxes, not a
    // real customer - see PRIVATE_EVENT_INTERNAL_SENDER_PREFIX in
    // src/config.ts for the real ticket (#81236, Morgan Palla) that
    // motivated this: an Event Coordinator proactively following up with
    // a past customer on a closed ticket becomes the REQUESTER on the new
    // ticket, so her own outreach message was read as the "latest
    // customer message" and auto-quoted. Checked before location
    // resolution since there's no point resolving a location for a
    // message that was never a real inquiry in the first place.
    if (isInternalBrandSender(ctx.requester?.email, PRIVATE_EVENT_INTERNAL_SENDER_PREFIX, PRIVATE_EVENT_INTERNAL_SENDER_DOMAINS, PRIVATE_EVENT_INTERNAL_SENDER_ADDRESSES)) {
      const note = [
        `[PRIVATE EVENT - sender looks internal, not a customer]`,
        `Matched rule: ${ruleDecision.matchedRule}`,
        `Requester email (${ctx.requester?.email ?? "unknown"}) matches this brand's own internal/staff mailbox pattern, not a real customer's address - skipping the automatic quote so a human can check who this is actually from and reply appropriately.`,
      ].join(String.fromCharCode(10));
      await deps.zendesk.postComment(ticketId, note, {
        isPublic: false,
        addTags: ["needs_human", "private_event_internal_sender"],
      });
      return {
        ticketId,
        ruleDecision,
        matchedLocation: null,
        finalAction: "posted_internal_note",
        mode: deps.mode,
      };
    }

    // Once we have asked a clarifying question, judge the focus and the
    // location against everything the customer has told us, not just their
    // newest sentence - see withFullCustomerHistory above (#29509).
    // Correct the requester's name BEFORE anything is sent. getFirstName
    // already prefers the form name for the message we are about to write,
    // but the three follow-up emails read the Zendesk USER RECORD, as does
    // the agent view - so the record is what has to change for "Hi
    // Bnieto1," (#81249) to stop recurring on emails 1-3.
    await correctRequesterName(deps, ctx);

    const privateEventCtx = ctx.ticket.tags.includes(PRIVATE_EVENT_CLARIFICATION_SENT_TAG)
      ? withFullCustomerHistory(ctx)
      : ctx;
    const location = deps.locations.resolve(privateEventCtx);
    const locationKey = location ? resolvePrivateEventLocationKey(location.slug) : null;
    const category = classifyPrivateEvent(privateEventCtx);

    // A location we matched but have no private-event pricing for (Phoenix,
    // Chattanooga) is NOT something the customer can clear up - asking them
    // where their event is would be pointless when they already told us.
    // That still goes straight to a human.
    if (location && !locationKey) {
      const note = [
        `[PRIVATE EVENT QUOTE - needs human]`,
        `Matched rule: ${ruleDecision.matchedRule}`,
        `Location matched (${location.displayName}) but this brand's private-event pricing isn't set up for it yet - please confirm the location and send a quote by hand.`,
      ].join(String.fromCharCode(10));
      await deps.zendesk.postComment(ticketId, note, {
        isPublic: false,
        addTags: [...(ruleDecision.addTags ?? []), "private_event_needs_location"],
        fields: [{ id: ORDER_CONFIRMATION_FIELD_ID, value: PRIVATE_EVENT_FIELD_VALUE }],
      });
      return {
        ticketId,
        ruleDecision,
        matchedLocation: location.displayName,
        finalAction: "private_event_needs_location",
        mode: deps.mode,
      };
    }

    // Locations that quote their own private events (Christopher,
    // 2026-09-29: "Tucson likes to handle their own Private Event quotes.
    // Can we not answer theirs?"). Checked BEFORE the clarifier below, so
    // we don't ask a Tucson customer what their occasion is and then
    // refuse to quote them - that would be worse than saying nothing.
    //
    // No quote, no clarifying question, and deliberately no
    // PRIVATE_EVENT_QUOTE_SENT_TAG either, so the 24h/72h/120h sequence
    // never starts on a ticket we are not handling.
    if (locationKey && PRIVATE_EVENT_SELF_MANAGED_LOCATIONS.includes(locationKey)) {
      const note = [
        `[PRIVATE EVENT - location handles its own quotes]`,
        `Matched rule: ${ruleDecision.matchedRule}`,
        `This inquiry is for ${location?.displayName ?? locationKey}, which quotes its own private events, so nothing has been sent. Please pass it to that location's team.`,
      ].join(String.fromCharCode(10));
      await deps.zendesk.postComment(ticketId, note, {
        isPublic: false,
        addTags: [...(ruleDecision.addTags ?? []), "needs_human", "private_event_self_managed_location", `${PRIVATE_EVENT_LOCATION_TAG_PREFIX}${locationKey}`],
        fields: [{ id: ORDER_CONFIRMATION_FIELD_ID, value: PRIVATE_EVENT_FIELD_VALUE }],
      });
      return {
        ticketId,
        ruleDecision,
        matchedLocation: location?.displayName ?? null,
        finalAction: "private_event_self_managed_location",
        mode: deps.mode,
      };
    }

    // THE GATE. Nothing goes out to a customer from this branch unless the
    // ticket began as a real private-event form submission.
    //
    // Christopher, 2026-09-30: "Only auto-quote what came through the
    // private-event form. If not a private event form it should be made a
    // draft if it isn't 100% sure."
    //
    // This is the safeguard the narrower fixes could not be. Keyword
    // matching on free-form email is open-ended - our own marketing copy
    // quoted back to us was enough to trigger a send (#81500) - so instead
    // of trying to enumerate what must not match, this enumerates the one
    // thing that may: a structured submission from the form itself.
    // Everything else becomes a draft for a human.
    //
    // Every misfire this month came in as free-form email: #81443 (staff
    // mailbox), #81500 (a booked customer's quoted confirmation), #81301
    // and #81302 (agent threads). None would pass this gate.
    if (!looksLikePrivateEventFormSubmission(ctx, PRIVATE_EVENT_FORM_MARKERS)) {
      const detail =
        locationKey && category
          ? `A quote for ${location?.displayName ?? locationKey} (${category}) would be the obvious reply - please review it and send by hand if it fits.`
          : `We could not confidently tell the focus${locationKey ? "" : " or the location"} of this event either.`;
      const note = [
        `[PRIVATE EVENT - not a form submission, held for review]`,
        `Matched rule: ${ruleDecision.matchedRule}`,
        `This did not arrive through the private-event form, so nothing has been sent automatically. ${detail}`,
      ].join(String.fromCharCode(10));
      await deps.zendesk.postComment(ticketId, note, {
        isPublic: false,
        addTags: [...(ruleDecision.addTags ?? []), "needs_human", "private_event_not_form_submission"],
        fields: [{ id: ORDER_CONFIRMATION_FIELD_ID, value: PRIVATE_EVENT_FIELD_VALUE }],
      });
      return {
        ticketId,
        ruleDecision,
        matchedLocation: location?.displayName ?? null,
        finalAction: "private_event_held_not_form",
        mode: deps.mode,
      };
    }

    // Locations we cannot staff right now (config.ts's
    // PRIVATE_EVENT_ON_HOLD_LOCATIONS; San Francisco Bay as of 2026-12-17).
    // The customer gets a straight answer instead of a quote.
    //
    // Placed AFTER the form-submission gate, because this branch replies to
    // the customer in public and must never fire on free-form email that
    // merely mentions the area - and BEFORE the clarifier below, for the
    // same reason the self-managed branch is: asking someone what their
    // occasion is and THEN telling them we cannot host it would be worse
    // than either answer on its own.
    //
    // No PRIVATE_EVENT_QUOTE_SENT_TAG, so the 24h/72h/120h "dates go fast"
    // sequence never starts on an event we are not quoting. Status pending
    // because the reply invites one - and note that the reply promises
    // someone will reach out when the area reopens, which is a promise a
    // HUMAN has to keep: the PRIVATE_EVENT_ON_HOLD_TAG is what makes those
    // tickets findable when it does.
    if (locationKey && PRIVATE_EVENT_ON_HOLD_LOCATIONS.includes(locationKey)) {
      const onHold = renderLocationOnHoldReply(getFirstName(ctx), location?.displayName ?? null);
      await deps.zendesk.postComment(ticketId, onHold.plainBody, {
        isPublic: true,
        status: "pending",
        htmlBody: onHold.htmlBody,
        addTags: [
          ...(ruleDecision.addTags ?? []),
          PRIVATE_EVENT_ON_HOLD_TAG,
          `${PRIVATE_EVENT_LOCATION_TAG_PREFIX}${locationKey}`,
        ],
        fields: [{ id: ORDER_CONFIRMATION_FIELD_ID, value: PRIVATE_EVENT_FIELD_VALUE }],
      });
      return {
        ticketId,
        ruleDecision,
        matchedLocation: location?.displayName ?? null,
        finalAction: "private_event_location_on_hold",
        mode: deps.mode,
      };
    }

    // Christopher, 2026-09-25: when we can't tell the event's FOCUS or its
    // LOCATION, ask instead of guessing. Before this, an inquiry that said
    // nothing about its occasion got the general quote (#81236, #81211),
    // and one with no location match sat waiting on a human.
    const needsFocus = category === null;
    const needsLocation = !locationKey;

    if (needsFocus || needsLocation) {
      // Ask once and only once. If they answered and it's STILL not clear,
      // a second round of questions would read as badgering - hand it to a
      // human instead.
      if (ctx.ticket.tags.includes(PRIVATE_EVENT_CLARIFICATION_SENT_TAG)) {

        const missing = [needsFocus ? "focus" : null, needsLocation ? "location" : null].filter(Boolean).join(" and ");
        const note = [
          `[PRIVATE EVENT - still unclear after asking]`,
          `Matched rule: ${ruleDecision.matchedRule}`,
          `We already asked this customer to confirm the ${missing} of their event and their reply still doesn't make it clear, so no quote has been sent. Please read the thread and reply by hand rather than sending another round of questions.`,
        ].join(String.fromCharCode(10));
        await deps.zendesk.postComment(ticketId, note, {
          isPublic: false,
          addTags: ["needs_human", "private_event_still_unclear"],
        fields: [{ id: ORDER_CONFIRMATION_FIELD_ID, value: PRIVATE_EVENT_FIELD_VALUE }],
        });
        return {
          ticketId,
          ruleDecision,
          matchedLocation: location?.displayName ?? null,
          finalAction: "posted_internal_note",
          mode: deps.mode,
        };
      }

      const kind: ClarifierKind = needsFocus && needsLocation ? "both" : needsFocus ? "focus" : "location";
      const clarifier = renderClarifier(ctx, kind);
      await deps.zendesk.postComment(ticketId, clarifier.plainBody, {
        isPublic: true,
        // Pending, not solved - we're waiting on the customer's answer.
        // Note this ticket deliberately does NOT get
        // PRIVATE_EVENT_QUOTE_SENT_TAG: no quote has gone out, so the
        // 24h/72h/120h follow-up sequence must not start yet.
        status: "pending",
        htmlBody: clarifier.htmlBody,
        addTags: [...(ruleDecision.addTags ?? []), PRIVATE_EVENT_CLARIFICATION_SENT_TAG],
        fields: [{ id: ORDER_CONFIRMATION_FIELD_ID, value: PRIVATE_EVENT_FIELD_VALUE }],
      });
      return {
        ticketId,
        ruleDecision,
        matchedLocation: location?.displayName ?? null,
        finalAction: "private_event_clarification_sent",
        mode: deps.mode,
      };
    }

    // Below the group minimum: point them at public classes instead of
    // quoting a private party they cannot book. Wine and Canvas #30268
    // (2026-10-12): a form saying "Guests: 2" / "Romantic Date" was sent the
    // full private-event quote anyway - two minutes after a human had already
    // told her privates start at 8 - then chased twice by the follow-up sweep.
    // Nothing in this branch read the guest count; digest.ts parsed it for
    // display only.
    //
    // Deliberately does NOT set PRIVATE_EVENT_QUOTE_SENT_TAG: no quote went
    // out, so there is nothing for the follow-up sequence to follow up on.
    // Only fires on a definite number from the ORIGINAL form - no number, or
    // a count at or above the minimum, behaves exactly as before.
    const guestCount = extractGuestCount(ctx.ticket.description);
    const groupMinimum = minimumGroupSizeFor(getLocationInfo(locationKey), category, isLeadBrosInquiry(ctx));
    if (guestCount !== null && guestCount < groupMinimum) {
      const snippet = deps.loadLocationSnippet(location!.file);
      const belowMin = renderBelowMinimumReply(
        getFirstName(ctx),
        location!.displayName,
        snippet ? extractCalendarLink(snippet) : null,
        groupMinimum,
        guestCount
      );
      await deps.zendesk.postComment(ticketId, belowMin.plainBody, {
        isPublic: true,
        status: "pending",
        htmlBody: belowMin.htmlBody,
        addTags: [
          ...(ruleDecision.addTags ?? []),
          PRIVATE_EVENT_BELOW_MINIMUM_TAG,
          `${PRIVATE_EVENT_LOCATION_TAG_PREFIX}${locationKey}`,
        ],
        fields: [{ id: ORDER_CONFIRMATION_FIELD_ID, value: PRIVATE_EVENT_FIELD_VALUE }],
      });
      return {
        ticketId,
        ruleDecision,
        matchedLocation: location!.displayName,
        finalAction: "private_event_below_minimum",
        mode: deps.mode,
      };
    }

    const quote = renderPrivateEventQuote(ctx, category, locationKey);

    await deps.zendesk.postComment(ticketId, quote.plainBody, {
      isPublic: true,
      status: "pending", // waiting on the customer, not "solved" - lets the follow-up sequence pick it up
      htmlBody: quote.htmlBody,
      addTags: [
        ...(ruleDecision.addTags ?? []),
        PRIVATE_EVENT_QUOTE_SENT_TAG,
        `${PRIVATE_EVENT_QUOTE_SENT_TAG}_${category}`,
        `${PRIVATE_EVENT_LOCATION_TAG_PREFIX}${locationKey}`,
        // A nonprofit customer gets the right quote for their event type -
        // being a nonprofit no longer drags them into the fundraiser
        // template (see mentionsNonprofitStatus and #82266) - but they
        // almost always ask something no template answers: "do you have
        // non-profit rates?" (#82266), "we have a tax-exempt certificate"
        // (#77541). So the quote still sends, and a human still gets pulled
        // in to answer that part.
        ...(mentionsNonprofitStatus(ctx) ? ["needs_human", "private_event_nonprofit_customer"] : []),
      ],
      fields: [{ id: ORDER_CONFIRMATION_FIELD_ID, value: PRIVATE_EVENT_FIELD_VALUE }],
    });
    return {
      ticketId,
      ruleDecision,
      matchedLocation: location!.displayName,
      finalAction: "posted_public_reply",
      mode: deps.mode,
    };
  }

  const { text: knowledgeBase, locationDisplayName, locationSlug } = buildKnowledgeBase(deps, ctx);
  const draft = await deps.ai.draftReply(ctx, knowledgeBase, ruleDecision);

  // The rules engine can force human review (e.g. refunds, angry customers)
  // regardless of MODE - that always wins. Otherwise MODE=draft normally
  // holds everything for review too, EXCEPT a rule explicitly marked
  // bypassDraftModeForAutoSend (currently only event_booking_question, per
  // Christopher 2026-09-18: private event quotes should send automatically
  // without waiting for a human, so the follow-up sequence below has a real
  // "quote sent" moment to count from) - and even then, only when the AI's
  // own confidence is "high". A medium/low-confidence quote still gets held
  // for review like everything else, since this sends real priced quotes
  // straight to a customer with no human in the loop.
  const autoSendEligible = ruleDecision.bypassDraftModeForAutoSend && draft.confidence === "high";
  const mustHoldForHuman = ruleDecision.forceHumanReview || (deps.mode === "draft" && !autoSendEligible);

  let finalAction: PipelineResult["finalAction"] = "no_op";

  if (mustHoldForHuman) {
    const note = formatInternalNote(ruleDecision, draft);
    await deps.zendesk.postComment(ticketId, note, {
      isPublic: false,
      addTags: [...(ruleDecision.addTags ?? []), "ai_draft_pending_review"],
    });
    finalAction = "posted_internal_note";
  } else {
    // If this was a private event quote (see ai.ts's eventCategory field),
    // tag it for the follow-up poller (src/followups.ts) to find later:
    // one shared "quote sent, no follow-up sent yet" tag plus a
    // category-specific tag so the poller can pick the right email 2
    // variant (Corporate vs Standard) without re-deriving it from the
    // ticket text. The poller adds its own followup_1_sent/2_sent/3_sent
    // tags as each stage fires - see that file for the full state machine.
    const followUpTags = draft.eventCategory
      ? [
          PRIVATE_EVENT_QUOTE_SENT_TAG,
          `${PRIVATE_EVENT_QUOTE_SENT_TAG}_${draft.eventCategory}`,
          ...(locationSlug ? [`${PRIVATE_EVENT_LOCATION_TAG_PREFIX}${locationSlug}`] : []),
        ]
      : [];
    await deps.zendesk.postComment(ticketId, draft.replyBody, {
      isPublic: true,
      status: draft.suggestedAction,
      addTags: [...(ruleDecision.addTags ?? []), ...followUpTags],
    });
    finalAction = "posted_public_reply";
  }

  return { ticketId, ruleDecision, matchedLocation: locationDisplayName, draft, finalAction, mode: deps.mode };
}

function formatInternalNote(rule: RuleDecision, draft: DraftResult): string {
  return [
    `[AI DRAFT - awaiting human review]`,
    `Matched rule: ${rule.matchedRule} | Suggested action: ${draft.suggestedAction} | Confidence: ${draft.confidence}`,
    ``,
    `Suggested reply:`,
    draft.replyBody,
    ``,
    `Reasoning: ${draft.reasoning}`,
  ].join(String.fromCharCode(10));
}

/**
 * Replaces a Zendesk-invented requester name with the one the customer
 * typed on the private-event form. No-op unless there IS a form name, it
 * differs, and the stored one looks machine-derived - see
 * looksMachineDerivedName in src/util.ts for why that last test matters.
 *
 * Never throws: a cosmetic name fix must not be able to stop a quote.
 */
async function correctRequesterName(deps: PipelineDeps, ctx: TicketContext): Promise<void> {
  const requester = ctx.requester;
  if (!requester) return;
  const formName = extractFormContactName(ctx);
  if (!formName) return;
  if (formName.toLowerCase() === (requester.name ?? "").trim().toLowerCase()) return;
  if (!looksMachineDerivedName(requester.name, requester.email)) return;
  try {
    await deps.zendesk.updateUserName(requester.id, formName);
    console.log(
      `[pipeline] ticket ${ctx.ticket.id}: corrected requester name "${requester.name}" -> "${formName}" (from the form body)`
    );
  } catch (err) {
    console.error(
      `[pipeline] ticket ${ctx.ticket.id}: could not correct requester name to "${formName}" - sending anyway:`,
      err
    );
  }
}
