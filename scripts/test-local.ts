// Runs a handful of mock tickets through the real rules engine, location
// resolver, and knowledge base (and the real AI if ANTHROPIC_API_KEY is
// set) WITHOUT touching a real Zendesk account. Use this to sanity-check
// config/rules.yaml, config/locations.yaml, and config/knowledge-base/**
// before pointing the webhook at production.
//
// Usage:
//   npm run test:mock                 (rules engine only, fake canned drafts)
//   ANTHROPIC_API_KEY=sk-... npm run test:mock   (also exercises the real AI)

import "dotenv/config";
import path from "node:path";
import fs from "node:fs";
import yaml from "js-yaml";
import { RulesEngine } from "../src/rules.js";
import { LocationResolver } from "../src/locations.js";
import { AiDrafter, type IAiDrafter } from "../src/ai.js";
import type { IZendeskClient } from "../src/zendesk.js";
import { processTicket } from "../src/pipeline.js";
import { ORDER_CONFIRMATION_FIELD_ID } from "../src/config.js";
import type { ActionType, DraftResult, RuleDecision, TicketContext, ZendeskComment, PrivateEventCategory } from "../src/types.js";
import { extractFormContactName, firstNameFromFullName, looksMachineDerivedName } from "../src/util.js";
import { getLocationInfo, minimumGroupSizeFor, classifyPrivateEvent, mentionsNonprofitStatus, travelFeeLineFor, type PrivateEventLocationKey } from "../src/private-event-quotes.js";

const CONFIG_DIR = path.resolve(process.cwd(), "config");
const sharedKnowledgeBase = fs.readFileSync(path.join(CONFIG_DIR, "knowledge-base", "shared.md"), "utf-8");
const LOCATION_KB_DIR = path.join(CONFIG_DIR, "knowledge-base", "locations");
function loadLocationSnippet(file: string): string | null {
  const p = path.join(LOCATION_KB_DIR, file);
  return fs.existsSync(p) ? fs.readFileSync(p, "utf-8") : null;
}
const rules = new RulesEngine(path.join(CONFIG_DIR, "rules.yaml"));
const locations = new LocationResolver(path.join(CONFIG_DIR, "locations.yaml"));

// --- Mock Zendesk: records what would have been posted instead of calling the API ---
// Records every requester-name correction the pipeline makes, so a
// scenario can assert on it rather than trusting the log.
const nameCorrections: Array<{ userId: number; name: string }> = [];
/** Every updateTicket call the pipeline makes, in order, so a test can assert
 * on the status sequence and the tagger-field value - not just the
 * finalAction string. Keyed by ticketId; scenarios use distinct ids. */
const ticketUpdates: Array<{
  ticketId: number;
  status?: string;
  addTags?: string[];
  fields?: Array<{ id: number; value: string | null }>;
}> = [];
/** Every postComment call, so a test can assert that a mechanical rule
 * posted NOTHING - the thing that actually reaches a customer. */
const postedComments: Array<{
  ticketId: number;
  isPublic: boolean;
  body: string;
  status?: string;
  addTags?: string[];
}> = [];

class MockZendeskClient implements IZendeskClient {
  constructor(private ctx: TicketContext) {}
  async getTicketContext(): Promise<TicketContext> {
    return this.ctx;
  }
  async postComment(
    ticketId: number,
    body: string,
    opts: {
      isPublic: boolean;
      status?: ActionType;
      addTags?: string[];
      fields?: Array<{ id: number; value: string | null }>;
      htmlBody?: string;
    }
  ): Promise<void> {
    const nl = String.fromCharCode(10);
    const shown = opts.htmlBody ? `[htmlBody] ${opts.htmlBody}` : body;
    postedComments.push({ ticketId, isPublic: opts.isPublic, body, status: opts.status, addTags: opts.addTags });
    console.log(nl + `  -> would post comment (public=${opts.isPublic}, status=${opts.status ?? "unchanged"}, tags=${opts.addTags?.join(",") ?? "-"}, fields=${JSON.stringify(opts.fields ?? [])}):`);
    console.log(`     "${shown.split(nl).join(nl + "     ")}"`);
  }
  async updateTicket(ticketId: number, opts: { status?: string; addTags?: string[]; fields?: Array<{ id: number; value: string | null }> }): Promise<void> {
    ticketUpdates.push({ ticketId, status: opts.status, addTags: opts.addTags, fields: opts.fields });
    console.log(String.fromCharCode(10) + `  -> would set status=${opts.status ?? "unchanged"}, tags+=${opts.addTags?.join(",") ?? "-"}, fields=${JSON.stringify(opts.fields ?? [])}, no reply (out of scope)`);
  }
  async searchTicketIds(): Promise<number[]> {
    // Not exercised by this per-scenario harness (see src/followups.ts for
    // the follow-up poller this backs) - no real Zendesk to search here.
    return [];
  }
  async updateUserName(userId: number, name: string): Promise<void> {
    nameCorrections.push({ userId, name });
    console.log(`\n  -> would rename Zendesk user ${userId} to "${name}"`);
  }

  // The digest never runs in these scenario tests; stubs keep the mock
  // satisfying IZendeskClient.
  async searchTickets(): Promise<never[]> {
    return [];
  }
  async createTicket(): Promise<number> {
    throw new Error("createTicket is not expected in this test");
  }
}

// --- Mock AI: used when no ANTHROPIC_API_KEY is set, so the rules engine can be
// tested offline. Produces an obviously-fake reply that echoes the rule decision. ---
class MockAiDrafter implements IAiDrafter {
  async draftReply(ctx: TicketContext, _kb: string, rule: RuleDecision): Promise<DraftResult> {
    // Test-only hook: a ticket tagged "test_force_high_confidence" simulates
    // a confident real AI quote, so the auto-send path (pipeline.ts's
    // autoSendEligible - bypassDraftModeForAutoSend + confidence "high") can
    // be exercised offline without a real Anthropic API key. A second tag,
    // "test_event_category_corporate", picks which eventCategory to
    // simulate (defaults to "standard" if absent). Every other scenario is
    // unaffected - still "medium" confidence, still held for review, same
    // as before this follow-up feature existed.
    const forceHighConfidence = ctx.ticket.tags.includes("test_force_high_confidence");
    return {
      replyBody: `[MOCK DRAFT - no ANTHROPIC_API_KEY set] Hi ${ctx.requester?.name ?? "there"}, thanks for reaching out about "${ctx.ticket.subject}". (rule=${rule.matchedRule})`,
      suggestedAction: rule.action,
      confidence: forceHighConfidence ? "high" : "medium",
      reasoning: "Mock drafter - set ANTHROPIC_API_KEY to test real AI output.",
      eventCategory: forceHighConfidence
        ? ctx.ticket.tags.includes("test_event_category_corporate")
          ? "corporate"
          : "standard"
        : null,
    };
  }
}

function makeComment(body: string, authorId: number, isPublic = true): ZendeskComment {
  return {
    id: Math.floor(Math.random() * 1e6),
    author_id: authorId,
    body,
    public: isPublic,
    created_at: new Date().toISOString(),
  };
}

const CUSTOMER_ID = 1001;
/** Any id that is not the requester's - used for comments WE authored. */
const AGENT_ID = 2002;

const scenarios: { label: string; ctx: TicketContext }[] = [
  {
    label: "Simple FAQ (should solve)",
    ctx: {
      ticket: {
        id: 1,
        subject: "What is Painting & Vino?",
        description: "What is Painting & Vino? How does it work?",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Jamie Customer", email: "jamie@example.com" },
      comments: [makeComment("What is Painting & Vino? How does it work?", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Refund request (should escalate to human)",
    ctx: {
      ticket: {
        id: 2,
        subject: "Need a refund",
        description: "I need a refund for my ticket, I can't make it anymore.",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Alex Customer", email: "alex@example.com" },
      comments: [makeComment("I need a refund for my ticket, I can't make it anymore.", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Licensee recruitment lead (should go pending, not escalate)",
    ctx: {
      ticket: {
        id: 3,
        subject: "Interested in opening a location",
        description: "How do I become a licensee in Austin, TX?",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Sam Prospect", email: "sam@example.com" },
      comments: [makeComment("How do I become a licensee in Austin, TX?", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Random unclassified message (should fall back to human review)",
    ctx: {
      ticket: {
        id: 4,
        subject: "Question",
        description: "Hey, quick question about last week's event.",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Morgan Customer", email: "morgan@example.com" },
      comments: [makeComment("Hey, quick question about last week's event.", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Chattanooga - coming soon, not open yet (should not invent pricing/dates)",
    ctx: {
      ticket: {
        id: 5,
        subject: "New message from Chattanooga, TN Contact Form",
        description: "When are you opening in Chattanooga? I want to book a class.",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Taylor Customer", email: "taylor@example.com" },
      comments: [makeComment("When are you opening in Chattanooga? I want to book a class.", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Managed location - Sacramento pricing question (should resolve location + solve)",
    ctx: {
      ticket: {
        id: 6,
        subject: "New message from Sacramento, CA Contact Form",
        description: "How much does a paint and sip event cost in Sacramento?",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Jordan Customer", email: "jordan@example.com" },
      comments: [makeComment("How much does a paint and sip event cost in Sacramento?", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Licensee application submission (should send fixed RECEIVED reply, no AI)",
    ctx: {
      ticket: {
        id: 8,
        subject: "New submission from Licensee Application",
        description: `Name
Jordan Applicant
Email
jordan@example.com
How did you hear about this opportunity?
Google`,
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Jordan Applicant", email: "jordan@example.com" },
      comments: [
        makeComment(
          `Name
Jordan Applicant
Email
jordan@example.com
How did you hear about this opportunity?
Google`,
          CUSTOMER_ID
        ),
      ],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Licensee application - RE-TRIGGERED webhook after already handled (ticket #81117 regression: must skip, not re-send)",
    ctx: {
      ticket: {
        id: 9,
        subject: "New submission from Licensee Application",
        description: `Name
Jordan Applicant
Email
jordan@example.com
How did you hear about this opportunity?
Google`,
        status: "solved",
        requester_id: CUSTOMER_ID,
        // Already tagged from the first run - simulates the Zendesk "Support
        // AI" trigger re-firing on the public reply the pipeline itself just
        // posted (ticket #81117 sent ~30 duplicate replies this way).
        tags: ["artist__licensee_or_venue"],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Jordan Applicant", email: "jordan@example.com" },
      comments: [
        makeComment(
          `Name
Jordan Applicant
Email
jordan@example.com
How did you hear about this opportunity?
Google`,
          CUSTOMER_ID
        ),
      ],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Christopher's test: licensee applicant replies RECEIVED - should auto-resolve, no human needed",
    ctx: {
      ticket: {
        id: 22,
        subject: "New submission from Licensee Application",
        description: `Name
Jordan Applicant
Email
jordan@example.com
How did you hear about this opportunity?
Google`,
        // Zendesk auto-reopens a solved ticket when the requester replies -
        // this simulates that reopened state at the moment our webhook
        // re-fires on the "RECEIVED" reply.
        status: "open",
        requester_id: CUSTOMER_ID,
        tags: ["artist__licensee_or_venue"],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Jordan Applicant", email: "jordan@example.com" },
      comments: [
        makeComment(
          `Name
Jordan Applicant
Email
jordan@example.com
How did you hear about this opportunity?
Google`,
          CUSTOMER_ID
        ),
        makeComment('Please respond with "RECEIVED" so we know you are receiving our responses.', 999), // the agent/bot's own initial reply
        makeComment("RECEIVED", CUSTOMER_ID),
      ],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Christopher's test: licensee applicant replies with a real question (mentions 'received' in passing) - should NOT auto-resolve, still needs a human",
    ctx: {
      ticket: {
        id: 23,
        subject: "New submission from Licensee Application",
        description: `Name
Alex Hopeful
Email
alex@example.com
How did you hear about this opportunity?
Instagram`,
        status: "open",
        requester_id: CUSTOMER_ID,
        tags: ["artist__licensee_or_venue"],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Alex Hopeful", email: "alex@example.com" },
      comments: [
        makeComment(
          `Name
Alex Hopeful
Email
alex@example.com
How did you hear about this opportunity?
Instagram`,
          CUSTOMER_ID
        ),
        makeComment('Please respond with "RECEIVED" so we know you are receiving our responses.', 999),
        makeComment(
          "I received your email but I actually have a question about territory availability before I confirm anything.",
          CUSTOMER_ID
        ),
      ],
      brand: "painting_and_vino",
    },
  },
  {
    label: "No location identified - pricing question with no city mentioned (should ask, not guess)",
    ctx: {
      ticket: {
        id: 7,
        subject: "Pricing question",
        description: "How much does it cost to book an event?\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Casey Customer", email: "casey@example.com" },
      comments: [makeComment("How much does it cost to book an event?\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Christopher's test: Jean, Tucson corporate team building, party of 10 (should be event_booking_question -> pending, Step 1/2b Corporate)",
    ctx: {
      ticket: {
        id: 10,
        subject: "New message from Tucson, AZ Contact Form",
        description: "Hi, my name is Jean. I'd like to book a corporate team building event in Tucson for a party of 10 people.\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Jean", email: "jean@example.com" },
      comments: [makeComment("Hi, my name is Jean. I'd like to book a corporate team building event in Tucson for a party of 10 people.\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Regression: Painting & Kiddos - kid's birthday party, should also be event_booking_question -> pending",
    ctx: {
      ticket: {
        id: 11,
        subject: "New message from Sacramento, CA Contact Form",
        description: "Hi, I want to book a kid's birthday party for my daughter who is turning 8, in Sacramento, 12 guests.\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Riley Parent", email: "riley@example.com" },
      comments: [makeComment("Hi, I want to book a kid's birthday party for my daughter who is turning 8, in Sacramento, 12 guests.\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Regression: Fundraiser - charity event in San Francisco, should also be event_booking_question -> pending",
    ctx: {
      ticket: {
        id: 12,
        subject: "New message from San Francisco Bay Area, CA Contact Form",
        description: "Hi, I'm organizing a fundraiser painting party for our nonprofit's cause in San Francisco, about 20 guests.\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Morgan Nonprofit", email: "morgan.nonprofit@example.com" },
      comments: [makeComment("Hi, I'm organizing a fundraiser painting party for our nonprofit's cause in San Francisco, about 20 guests.\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Christopher's test: Jessica, group of 6, private party in LA, no stated purpose (should be event_booking_question -> pending, Step 1/2a Standard; below the 8-person minimum)",
    ctx: {
      ticket: {
        id: 13,
        subject: "New message from Los Angeles, CA Contact Form",
        description: "Hi, my name is Jessica and I have a group of 6 people for a private party in Los Angeles.\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Jessica", email: "jessica@example.com" },
      comments: [makeComment("Hi, my name is Jessica and I have a group of 6 people for a private party in Los Angeles.\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Regression: ticket #81129 - San Francisco Corporate event, 50 employees (should be event_booking_question -> pending, Step 1/2b Corporate, quoting SF's own 55/50/45 table, not the generic 50/45/40 one)",
    ctx: {
      ticket: {
        id: 14,
        subject: "New message from San Francisco Bay Area, CA Contact Form",
        description: "Hi, I'd like to book a private event for 50 of our employees in San Francisco - it's a corporate team building event.\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Devon Manager", email: "devon.manager@example.com" },
      comments: [makeComment("Hi, I'd like to book a private event for 50 of our employees in San Francisco - it's a corporate team building event.\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Christopher's test: birthday bash, 25 people, Sacramento - no 'party' or 'book an event' wording (should be event_booking_question -> pending, Step 1/2a Standard)",
    ctx: {
      ticket: {
        id: 15,
        subject: "New message from Sacramento, CA Contact Form",
        description: "Hi, I'm planning a birthday bash for 25 people in Sacramento next month. Can you send me pricing?\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Taylor Host", email: "taylor.host@example.com" },
      comments: [makeComment("Hi, I'm planning a birthday bash for 25 people in Sacramento next month. Can you send me pricing?\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Christopher's test: bachelorette party, 15 people, San Diego (Standard category per shared.md's own Step 1, but not covered by any keyword - should be event_booking_question -> pending, Step 1/2a Standard)",
    ctx: {
      ticket: {
        id: 16,
        subject: "New message from San Diego, CA Contact Form",
        description: "Hi, can you host a bachelorette party for 15 of us in San Diego? Looking at a Saturday in October.\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Brianna Bride", email: "brianna.bride@example.com" },
      comments: [makeComment("Hi, can you host a bachelorette party for 15 of us in San Diego? Looking at a Saturday in October.\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Christopher's test: generic office event, 40 people, Riverside County - no 'corporate'/'team building'/'private event' wording (should be event_booking_question -> pending, Step 1/2b Corporate)",
    ctx: {
      ticket: {
        id: 17,
        subject: "New message from Riverside County, CA Contact Form",
        description: "Hi, I'm looking to set up a painting event for our office of 40 people in Riverside. What would that run us?\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Priya Office Manager", email: "priya.office@example.com" },
      comments: [makeComment("Hi, I'm looking to set up a painting event for our office of 40 people in Riverside. What would that run us?\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Christopher's test: daughter's Sweet 16, 12 people, Phoenix - Kiddos/Standard age-boundary case, no explicit 'kid's birthday' wording (should be event_booking_question -> pending)",
    ctx: {
      ticket: {
        id: 18,
        subject: "New message from Phoenix, AZ Contact Form",
        description: "Hi, I'd like pricing for a 12-person paint night for my daughter's Sweet 16 birthday in Phoenix.\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Monica Parent", email: "monica.parent@example.com" },
      comments: [makeComment("Hi, I'd like pricing for a 12-person paint night for my daughter's Sweet 16 birthday in Phoenix.\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Christopher's test: HOA community event for residents, 35 people, Orange County - should be event_booking_question -> pending, Step 1/2a STANDARD (not Corporate, despite 'association' wording)",
    ctx: {
      ticket: {
        id: 19,
        subject: "New message from Orange County, CA Contact Form",
        description: "Hi, I'm on the board of our HOA and we'd like to host a private painting event for our residents. We're expecting around 35 people. Can you send pricing?\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Gary Board Member", email: "gary.board@example.com" },
      comments: [makeComment("Hi, I'm on the board of our HOA and we'd like to host a private painting event for our residents. We're expecting around 35 people. Can you send pricing?\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Christopher's test: condo association event, 20 residents, Tucson, no 'private event'/'painting event' wording (should be event_booking_question -> pending, Step 1/2a STANDARD)",
    ctx: {
      ticket: {
        id: 20,
        subject: "New message from Tucson, AZ Contact Form",
        description: "Hello, my condo association wants to plan something fun for our residents - about 20 people. Do you do this kind of thing?\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Linda Association Manager", email: "linda.assoc@example.com" },
      comments: [makeComment("Hello, my condo association wants to plan something fun for our residents - about 20 people. Do you do this kind of thing?\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "Christopher's test: 'my daughter's birthday party' (no explicit 'kids'/'children's' wording) should still classify Kiddos and AUTO-SEND, tagged for follow-up tracking",
    ctx: {
      ticket: {
        id: 21,
        subject: "Birthday party quote request",
        description: "I'd like a quote for my daughter's birthday party in Tucson, about 15 people.",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Priya Birthday Mom", email: "priya@example.com" },
      comments: [makeComment("I'd like a quote for my daughter's birthday party in Tucson, about 15 people.", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "PRIVATE EVENT QUOTE - Kansas City kids party (should auto-send Kiddos quote at KC's own lower price point, not the default $35)",
    ctx: {
      ticket: {
        id: 22,
        subject: "New message from Kansas City, MO Contact Form",
        description: "Party request from Dana Parent. My son is turning 7 and we want to book a kids party in Kansas City. Guests: about 12 kids.\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Dana Parent", email: "dana@example.com" },
      comments: [
        makeComment(
          "Party request from Dana Parent. My son is turning 7 and we want to book a kids party in Kansas City. Guests: about 12 kids.\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/",
          CUSTOMER_ID
        ),
      ],
      brand: "painting_and_vino",
    },
  },
  {
    // Regression test for the bug Bonnie reported 2026-09-22 (ticket #29199):
    // "the same email is sending out over and over." Root cause: the
    // webhook re-runs processTicket on EVERY ticket update, and
    // event_booking_question's broad keyword list can still match the
    // customer's own reply after a quote already went out (people keep
    // saying "party"/"event" while confirming details) - with no guard,
    // pipeline.ts re-sent the identical quote email each time. This
    // scenario simulates exactly that: a ticket already tagged
    // private_event_quote_sent (quote already sent + tagged, matching what
    // the real pipeline does), where the customer's LATEST message still
    // contains a matching keyword ("party"). Expected: no second quote -
    // falls back to an internal note for a human instead.
    label: "REGRESSION (ticket #29199): customer reply after quote already sent should NOT re-send the quote",
    ctx: {
      ticket: {
        id: 29199,
        subject: "Re: Party request from Rachael Nesbit",
        description: "Party request from Rachael Nesbit. Guests: about 20. Preferred date: flexible.",
        status: "pending",
        requester_id: CUSTOMER_ID,
        tags: ["booking_question", "private_event_quote_sent", "private_event_quote_sent_standard", "private_event_location_tucson"],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Rachael Nesbit", email: "rachael@example.com" },
      comments: [
        makeComment("Party request from Rachael Nesbit. Guests: about 20. Preferred date: flexible.", CUSTOMER_ID),
        makeComment("[Bonnie's original private event quote already sent here]", 999), // the agent's own quote reply - the anchor a real ticket would have
        makeComment("Thanks so much! Quick question about our party - can we bring our own cake?", CUSTOMER_ID), // the reply that should NOT re-trigger a quote
      ],
      brand: "painting_and_vino",
    },
  },
  {
    // REGRESSION (ticket #81236): Morgan Palla, an Event Coordinator/
    // Artist (OC & LA), proactively followed up with a past customer
    // (Nubia Ingham, ticket #74553) about booking a holiday private event.
    // Because that follow-up was sent "via closed ticket," Zendesk set the
    // REQUESTER on the new ticket to Morgan herself (requester email
    // paintingandvino.noc@gmail.com), not to Nubia - so her own outreach
    // message was read as the "latest customer message" and got the full
    // auto-quote + auto-send treatment, plus a wrongful 24h follow-up nag,
    // as if a real customer had just asked for pricing. Expected: the
    // rule still matches event_booking_question (the message legitimately
    // contains private-event language), but the internal-sender guard in
    // pipeline.ts stops it from actually sending - posts an internal note
    // for a human instead.
    label: "REGRESSION (ticket #81236): staff follow-up to a past customer should NOT be auto-quoted",
    ctx: {
      ticket: {
        id: 81236,
        subject: "Private paint and sip event",
        description:
          "Hi, I hope you've been doing well! I wanted to check in and see if you're thinking about hosting a private Paint & Sip event for the holidays this year. Whether it's a company holiday party, team celebration, or just a get-together with friends and family, we can customize the painting and event to fit your group.",
        status: "solved",
        requester_id: 6001,
        tags: ["booking_question", "private_event_inquiry"],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: 6001, name: "Morgan Palla", email: "paintingandvino.noc@gmail.com" },
      comments: [
        makeComment(
          "Hi, I hope you've been doing well! I wanted to check in and see if you're thinking about hosting a private Paint & Sip event for the holidays this year. Whether it's a company holiday party, team celebration, or just a get-together with friends and family, we can customize the painting and event to fit your group.",
          6001
        ),
      ],
      brand: "painting_and_vino",
    },
  },
  {
    // Real shape of ticket #81322, the sample Christopher filed by hand
    // 2026-09-24. Note the body contains "Unit price" - that "price" is
    // what used to drag these into general_faq, leaving 100 PayPal
    // receipts tagged faq_auto_answered instead of filed. Expected:
    // Reason = PayPal Receipt, solved and closed, no reply of any kind.
    label: "PayPal 'Notification of payment received' should be filed as PayPal Receipt, solved and closed",
    ctx: {
      ticket: {
        id: 81322,
        subject: "Notification of payment received",
        description: "Muylle Investments LLC, here are the details.\n\nHello, Muylle Investments LLC\n\nYou received a payment of $45.00 USD from masha polan (masha@example.com)\n\nThanks for using PayPal. To see all the transaction details, log in to your PayPal account.\n\nTransaction ID 68747260FK574532M\nTransaction date Sep 24, 2026\n\nInvoice ID PNV-218843\n\nDescription Unit price Qty Amount\nGhostly Woods - General Admission $45.00 USD 1 $45.00 USD\n\nSubtotal $45.00 USD\nTotal $45.00 USD\nPayment sent to info@paintingandvino.com",
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "masha polan", email: "masha@example.com" },
      comments: [makeComment("Muylle Investments LLC, here are the details.\n\nHello, Muylle Investments LLC\n\nYou received a payment of $45.00 USD from masha polan (masha@example.com)\n\nThanks for using PayPal. To see all the transaction details, log in to your PayPal account.\n\nTransaction ID 68747260FK574532M\nTransaction date Sep 24, 2026\n\nInvoice ID PNV-218843\n\nDescription Unit price Qty Amount\nGhostly Woods - General Admission $45.00 USD 1 $45.00 USD\n\nSubtotal $45.00 USD\nTotal $45.00 USD\nPayment sent to info@paintingandvino.com", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    // We already asked this customer what their event is, and their reply
    // still says nothing useful. Asking a second time would read as
    // badgering, so it goes to a human. Christopher, 2026-09-25.
    label: "Clarifier already sent and the reply is still unclear - should go to a human, not ask again",
    ctx: {
      ticket: {
        id: 90100,
        subject: "New Private Event Inquiry",
        description: "Hi, I'd like to book something for a group. Can you send pricing?\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/",
        status: "pending",
        requester_id: CUSTOMER_ID,
        tags: ["booking_question", "private_event_clarification_sent"],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Vague Vera", email: "vera@example.com" },
      comments: [
        makeComment("Hi, I'd like to book something for a group. Can you send pricing?\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID),
        makeComment("[clarifying question already sent here]\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", 999),
        makeComment("Sounds good, let me know!\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID),
      ],
      brand: "painting_and_vino",
    },
  },
  {
    // REGRESSION (ticket #29490, 2026-09-28): an AGENT replying on an
    // already-quoted ticket used to land in the reply-after-quote branch
    // and get an internal note saying the CUSTOMER had replied, plus a
    // needs_human tag - about the agent's own message. Expected: nothing
    // at all, since the newest comment is ours.
    label: "Agent's own reply on an already-quoted ticket should produce nothing",
    ctx: {
      ticket: {
        id: 90300,
        subject: "Party Request from Quoted Customer",
        description: "Party Request from Wine & Canvas\n\nName: Quoted Customer\nGuests: 20\nLocation: Indianapolis, IN\nAdditional Info: birthday party",
        status: "pending",
        requester_id: CUSTOMER_ID,
        tags: ["booking_question", "private_event_quote_sent", "private_event_quote_sent_standard", "private_event_location_indianapolis"],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Quoted Customer", email: "quoted@example.com" },
      comments: [
        makeComment("Party Request from Wine & Canvas\n\nName: Quoted Customer\nGuests: 20\nLocation: Indianapolis, IN\nAdditional Info: birthday party", CUSTOMER_ID),
        makeComment("[the quote we already sent]", 999),
        makeComment("Hi again, just following up on the quote I sent you!", 999), // AGENT, newest
      ],
      brand: "painting_and_vino",
    },
  },
  {
    // REGRESSION (ticket #81443, 2026-09-29): a staff member's payment
    // reminder, sent as a follow-up to a closed ticket, became its own
    // ticket with the BRAND'S OWN MAILBOX as the requester - and got
    // auto-quoted, addressed "Hi Painting,". The customer on the thread
    // replied "could this auto-reply be turned off?".
    //
    // isInternalBrandSender only checked the LOCAL PART for the brand
    // name, so "tucson@paintingandvino.com" sailed past it: the brand
    // name is on the right of the @. Expected: no quote.
    label: "REGRESSION (#81443): a message from the brand's own domain must never be auto-quoted",
    ctx: {
      ticket: {
        id: 81443,
        subject: "Re: Paint N Sip - Confirmation for FirstService Residential Event on October 6",
        description: "This is a follow-up to your previous request #81053 about your private event\n\nHi all, as noted in my email above on September 14, we require full payment for this event by tomorrow, September 29. Additionally, would you be able to confirm that the 2-4PM time works for you?\n\nHere is a link to pay. Just click the '+' sign to add the # of painters you're expecting to your cart and check out.",
        status: "new", requester_id: 7777, tags: [],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
      requester: { id: 7777, name: "Painting & Vino Tucson", email: "tucson@paintingandvino.com" },
      comments: [makeComment("This is a follow-up to your previous request #81053 about your private event\n\nHi all, as noted in my email above on September 14, we require full payment for this event by tomorrow, September 29. Additionally, would you be able to confirm that the 2-4PM time works for you?\n\nHere is a link to pay. Just click the '+' sign to add the # of painters you're expecting to your cart and check out.", 7777)],
      brand: "painting_and_vino",
    },
  },
  {
    // REGRESSION (ticket #29509, Taylor Rosand, 2026-09-29): the form gave
    // us her location, we asked what the occasion was, and she answered
    // "team building". Matching on that reply ALONE, the focus was clear
    // but her location had vanished - so she was told her event was still
    // unclear. Expected: both details in view, so a proper corporate quote.
    label: "REGRESSION (#29509): an answer to the clarifying question must not lose the location from the original form",
    ctx: {
      ticket: {
        id: 29509, subject: "Party Request from Taylor Rosand",
        description: "Private event inquiry\n\nName: Taylor Rosand\nEmail: taylor@example.com\nPhone: 7273653585\nPreferred Date: 2026-10-23\nPreferred Time: 5:30 PM\nGuests: 9\nLocation: San Diego, CA\n\n-- This e-mail was sent from a contact form on Wine & Canvas (https://wineandcanvas.com)\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/",
        status: "pending", requester_id: CUSTOMER_ID,
        tags: ["booking_question", "private_event_clarification_sent"],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Taylor Rosand", email: "taylor@example.com" },
      comments: [
        makeComment("Private event inquiry\n\nName: Taylor Rosand\nEmail: taylor@example.com\nPhone: 7273653585\nPreferred Date: 2026-10-23\nPreferred Time: 5:30 PM\nGuests: 9\nLocation: San Diego, CA\n\n-- This e-mail was sent from a contact form on Wine & Canvas (https://wineandcanvas.com)\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID),
        makeComment("[the clarifying question we sent]\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", 999),
        makeComment("It's a team building, self care evening for my team of therapists in our group practice.\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID),
      ],
      brand: "painting_and_vino",
    },
  },
  {
    // REGRESSION (#29509, second bug): the clarifying question we post
    // wakes the webhook, and this branch used to declare the ticket "still
    // unclear after asking" two seconds later - about our own message.
    // Expected: nothing, because the customer has not spoken since.
    label: "REGRESSION (#29509): our own clarifying question must not trigger 'still unclear'",
    ctx: {
      ticket: {
        id: 90500, subject: "Party Request from Quiet Customer",
        description: "Private event inquiry\n\nName: Taylor Rosand\nEmail: taylor@example.com\nPhone: 7273653585\nPreferred Date: 2026-10-23\nPreferred Time: 5:30 PM\nGuests: 9\nLocation: San Diego, CA\n\n-- This e-mail was sent from a contact form on Wine & Canvas (https://wineandcanvas.com)\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/",
        status: "pending", requester_id: CUSTOMER_ID,
        tags: ["booking_question", "private_event_clarification_sent"],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Quiet Customer", email: "quiet@example.com" },
      comments: [
        makeComment("Private event inquiry\n\nName: Taylor Rosand\nEmail: taylor@example.com\nPhone: 7273653585\nPreferred Date: 2026-10-23\nPreferred Time: 5:30 PM\nGuests: 9\nLocation: San Diego, CA\n\n-- This e-mail was sent from a contact form on Wine & Canvas (https://wineandcanvas.com)\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID),
        makeComment("[the clarifying question we just sent]\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", 999),
      ],
      brand: "painting_and_vino",
    },
  },
  {
    // REGRESSION (ticket #29107, Avyana Carrasco): the quote was sent BY
    // HAND, so the ticket carried no quote-sent tag. Days later the agent
    // replied again, that update woke the webhook, and with no tag to stop
    // it the pipeline read her own message as a fresh inquiry and sent the
    // customer a SECOND copy of the quote. The tag was missing and could
    // not save us; what saves us is that the newest message is not the
    // customer's. Expected: nothing at all.
    label: "REGRESSION (#29107): an agent reply on an untagged, already-hand-quoted ticket must not re-quote",
    ctx: {
      ticket: {
        id: 90600, subject: "Party Request from Avyana Carrasco",
        description: "Party Request from Wine & Canvas\n\nName: Avyana Carrasco\nEmail: avyana@example.com\nGuests: 12\nPreferred Date: 2026-11-01\nLocation: Orlando, FL\nAdditional Info: birthday party\n\n-- This e-mail was sent from a contact form on Wine & Canvas (https://wineandcanvas.com)",
        status: "pending", requester_id: CUSTOMER_ID,
        tags: ["booking_question"],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Avyana Carrasco", email: "avyana@example.com" },
      comments: [
        makeComment("Party Request from Wine & Canvas\n\nName: Avyana Carrasco\nEmail: avyana@example.com\nGuests: 12\nPreferred Date: 2026-11-01\nLocation: Orlando, FL\nAdditional Info: birthday party\n\n-- This e-mail was sent from a contact form on Wine & Canvas (https://wineandcanvas.com)", CUSTOMER_ID),
        makeComment("[the quote Bonnie sent by hand - no tags applied]", 999),
        makeComment("Hi Avyana, I sent you a text about your party quote. Did you get it?", 999),
      ],
      brand: "painting_and_vino",
    },
  },
  {
    // REGRESSION (ticket #81500, Maribeth Grandpre, 2026-09-30): an
    // already-booked, already-paid customer replied to her own ticket
    // confirmation asking to move the start time by half an hour. Quoted
    // underneath was OUR confirmation email, containing "Private painting
    // event with Erin" - and "painting event" is one of this rule's
    // keywords. Our own words, quoted back to us, were read as a fresh
    // private-event inquiry and she was asked what the occasion was.
    // Expected: her one-line question is all that gets matched, so this
    // never reaches the private-event branch.
    label: "REGRESSION (#81500): quoted email history must not be matched as the customer's message",
    ctx: {
      ticket: {
        id: 81500, subject: "RE: Your tickets from Painting and Vino",
        description: "Hi Erin,\n\nIs it possible to change the time to 3:00- 4:30 pm?\n\nPlease let me know.\n\nThanks!\nMaribeth\n\nFrom: Painting and Vino <support@paintingandvino.com>\nSent: Wednesday, September 23, 2026 6:10 PM\nTo: Maribeth\nSubject: Your tickets\n\nPrivate painting event with Erin\nCSN Private Paint event activity",
        status: "new", requester_id: CUSTOMER_ID, tags: [],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Maribeth Grandpre", email: "maribeth@example.com" },
      comments: [makeComment("Hi Erin,\n\nIs it possible to change the time to 3:00- 4:30 pm?\n\nPlease let me know.\n\nThanks!\nMaribeth\n\nFrom: Painting and Vino <support@paintingandvino.com>\nSent: Wednesday, September 23, 2026 6:10 PM\nTo: Maribeth\nSubject: Your tickets\n\nPrivate painting event with Erin\nCSN Private Paint event activity", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    // THE GATE (Christopher, 2026-09-30): a perfectly reasonable private
    // event request that did NOT come through the form. It reads like a
    // real inquiry and would classify cleanly - and that is exactly the
    // problem, because so did our own marketing copy quoted back to us on
    // #81500. Free-form email is held for a human instead.
    label: "GATE: a convincing private-event request that did not come through the form must be held, not sent",
    ctx: {
      ticket: {
        id: 90700, subject: "Private event pricing",
        description: "Hi there, we'd like to book a private event for about 20 people in November. It's a corporate team building day. Can you send pricing?",
        status: "new", requester_id: CUSTOMER_ID, tags: [],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Free Form", email: "freeform@example.com" },
      comments: [makeComment("Hi there, we'd like to book a private event for about 20 people in November. It's a corporate team building day. Can you send pricing?", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    // Bonnie coordinates private events for BOTH brands from
    // wineandcanvas.events@gmail.com. On Wine and Canvas the
    // "wineandcanvas" prefix catches her; on this brand nothing would have
    // - not the "paintingandvino" prefix, not the paintingandvino.com
    // domain. Same shape as #81443, one brand over. Christopher supplied
    // the address 2026-09-30. Note this scenario DOES carry the form
    // marker, so only the sender check can stop it.
    label: "Bonnie's own address must be treated as staff on this brand too",
    ctx: {
      ticket: {
        id: 90800, subject: "New Private Event Inquiry",
        description: "Private event inquiry\n\nName: Bonnie\nGuests: 20\nLocation: San Diego, CA\nAdditional Info: corporate team building\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/",
        status: "new", requester_id: 7900, tags: [],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
      requester: { id: 7900, name: "Bonnie", email: "wineandcanvas.events@gmail.com" },
      comments: [makeComment("Private event inquiry\n\nName: Bonnie\nGuests: 20\nLocation: San Diego, CA\nAdditional Info: corporate team building\n\nSource Page\nhttps://paintingandvino.com/private-events-paint-party/", 7900)],
      brand: "painting_and_vino",
    },
  },
  {
    // REGRESSION (ticket #81249, 2026-09-30): Painting and Vino's form
    // emails us from the customer's own address but Zendesk still derives
    // the display name from it - "Bnieto1" for Brenda Nieto, "Crichardson"
    // for Chanel Richardson (#81445). Note the shape: unlike Wine and
    // Canvas, the label sits alone on its line and the value follows a run
    // of tab-only lines, so a "Name:" parser finds nothing here.
    // Expected: the greeting and the user record both say Brenda.
    label: "REGRESSION (#81249): the form name beats the name Zendesk invented, on PV's label-per-line form",
    ctx: {
      ticket: {
        id: 81249, subject: "Private Event Inquiry",
        description: "Name\n\t\t\n\t\t\n\t\tBrenda Nieto\n\t\t\n\t\tCompany Name\n\t\t\n\t\tAllstate Insurance\n\t\t\n\t\tEmail\n\t\t\n\t\tbnieto1@allstate.com\n\t\t\n\t\tPhone\n\t\t\n\t\t(951) 662-2298\n\t\t\n\t\tDate of Event\n\t\t\n\t\t10/30/2026\n\t\t\n\t\tTime of Event\n\t\t\n\t\t07:00 pm\n\t\t\n\t\tWhat location do you want to host the event in (choose one from dropdown choices listed below)?\n\t\t\n\t\tRiverside, CA\n\t\t\n\t\tNumber of Expected Guests\n\t\t\n\t\t8\n\t\t\n\t\tTell us about your Event (Special Occasion?)\n\t\t\n\t\tCorporate team building\n\t\t\n\t\tSource Page\n\t\t\n\t\thttps://paintingandvino.com/private-events-paint-party/",
        status: "new", requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Bnieto1", email: "bnieto1@allstate.com" },
      comments: [makeComment("Name\n\t\t\n\t\t\n\t\tBrenda Nieto\n\t\t\n\t\tCompany Name\n\t\t\n\t\tAllstate Insurance\n\t\t\n\t\tEmail\n\t\t\n\t\tbnieto1@allstate.com\n\t\t\n\t\tPhone\n\t\t\n\t\t(951) 662-2298\n\t\t\n\t\tDate of Event\n\t\t\n\t\t10/30/2026\n\t\t\n\t\tTime of Event\n\t\t\n\t\t07:00 pm\n\t\t\n\t\tWhat location do you want to host the event in (choose one from dropdown choices listed below)?\n\t\t\n\t\tRiverside, CA\n\t\t\n\t\tNumber of Expected Guests\n\t\t\n\t\t8\n\t\t\n\t\tTell us about your Event (Special Occasion?)\n\t\t\n\t\tCorporate team building\n\t\t\n\t\tSource Page\n\t\t\n\t\thttps://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    // WC #30265 (2026-10-12): Raimey emailed the Orlando licensee "are you
    // available?" with a new lead, stacking the Artist Available macro on top
    // of the Standard ORL quote macro. The first comment on this ticket is
    // OURS; the licensee is the requester. Her reply is a reply to us, not an
    // inquiry. Same shape as PV #81725 (re-engagement blast) and #81443 (a
    // payment reminder that came back as a ticket).
    label: "REGRESSION (#30265): a thread WE started must never be auto-answered",
    ctx: {
      ticket: {
        id: 30265, subject: "New Private event inquiry - are you available?",
        description: "We have a new party booking! Date/time: Sometime in November. Location: School in Portage, MI. Estimated headcount: Undecided. Let me know if you are available.",
        status: "pending", requester_id: CUSTOMER_ID, tags: [],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Licensee Tucson", email: "licensee.tucson@example.com" },
      comments: [
        makeComment("We have a new party booking! Date/time: Sometime in November. Location: School in Portage, MI. Estimated headcount: Undecided. Let me know if you are available.", AGENT_ID),
        makeComment("Yes, I am available that week and can cover the party. Let me know the final headcount and I will plan the paint party.", CUSTOMER_ID),
      ],
      brand: "painting_and_vino",
    },
  },
  {
    label: "REGRESSION (#30268): a party under the group minimum gets public classes, not a quote",
    ctx: {
      ticket: {
        id: 30268, subject: "Party Request from Iris Figurora",
        description: "## New Private Event Inquiry\n\n**Name:** Iris Figurora\n\n**Email:** iris@example.com\n\n**Preferred Date:** 2026-12-05\n\n**Guests:** 2\n\n**Location:** Scottsdale, AZ\n\n**Additional Info:** Birthday celebration for my wife\n\n**Source Page**\nhttps://paintingandvino.com/private-events-paint-party/",
        status: "new", requester_id: CUSTOMER_ID, tags: [],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Iris Figurora", email: "iris@example.com" },
      comments: [makeComment("## New Private Event Inquiry\n\n**Name:** Iris Figurora\n\n**Email:** iris@example.com\n\n**Preferred Date:** 2026-12-05\n\n**Guests:** 2\n\n**Location:** Scottsdale, AZ\n\n**Additional Info:** Birthday celebration for my wife\n\n**Source Page**\nhttps://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "CONTROL (#30268): a party at or above the minimum still gets the normal quote",
    ctx: {
      ticket: {
        id: 30269, subject: "Party Request from Iris Figurora",
        description: "## New Private Event Inquiry\n\n**Name:** Iris Figurora\n\n**Email:** iris@example.com\n\n**Preferred Date:** 2026-12-05\n\n**Guests:** 20\n\n**Location:** Scottsdale, AZ\n\n**Additional Info:** Birthday celebration for my wife\n\n**Source Page**\nhttps://paintingandvino.com/private-events-paint-party/",
        status: "new", requester_id: CUSTOMER_ID, tags: [],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Iris Figurora", email: "iris@example.com" },
      comments: [makeComment("## New Private Event Inquiry\n\n**Name:** Iris Figurora\n\n**Email:** iris@example.com\n\n**Preferred Date:** 2026-12-05\n\n**Guests:** 20\n\n**Location:** Scottsdale, AZ\n\n**Additional Info:** Birthday celebration for my wife\n\n**Source Page**\nhttps://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: "REGRESSION (#30357/#30413): a generic contact-form inquiry must be flagged for a human",
    ctx: {
      ticket: {
        id: 30413, subject: "New submission from Contact Us",
        description: "Name Judy Jiang\nEmail judy@example.com\nPhone (270) 227-4648\nHow may we help you? (Please include; event name, date, etc...)\nHi there! I know this is short notice but what is the cost for a group and do you have availability?",
        status: "new", requester_id: CUSTOMER_ID, tags: [],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Contact Former", email: "cf@example.com" },
      comments: [makeComment("Name Judy Jiang\nEmail judy@example.com\nPhone (270) 227-4648\nHow may we help you? (Please include; event name, date, etc...)\nHi there! I know this is short notice but what is the cost for a group and do you have availability?", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: 'REGRESSION (2026-10-22): "New submission from Newsletter Signup" is filed, Solved and Closed',
    ctx: {
      ticket: {
        id: 7742,
        subject: "New submission from Newsletter Signup",
        description: `Name
Dana Rivera
Email
dana@example.com
Location
Indianapolis`,
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Dana Rivera", email: "dana@example.com" },
      comments: [
        makeComment(
          `Name
Dana Rivera
Email
dana@example.com
Location
Indianapolis`,
          CUSTOMER_ID
        ),
      ],
      brand: "painting_and_vino",
    },
  },
  {
    label: 'REGRESSION (#81740, 2026-10-22): a guest-only "Paint Party Guest" order goes Pending as a party guest order',
    ctx: {
      ticket: {
        id: 7751,
        subject: "[Painting and Vino]: You've got a new order: #219757",
        description: `New order: #219757

You\u2019ve received a new order from Alex Guest:

Order summary
Order #219757 (2026-10-09)

Product Quantity Price

Paint Party Guest - 10/9/2026 (#219740-21488-PAINT-PARTY-GUEST---10/9/2026) Sandy\u2019s Birthday Paint Party
Fri, Oct 9th, 2026 @ 6:00 pm - 8:00 pm PST
Private Event \u2013 Los Angeles Area
\u00d71 $35.00

Subtotal: $35.00
Total: $35.00
Payment method: Visa ending in 4242`,
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Order Notification", email: "store@example.com" },
      comments: [makeComment(`New order: #219757

You\u2019ve received a new order from Alex Guest:

Order summary
Order #219757 (2026-10-09)

Product Quantity Price

Paint Party Guest - 10/9/2026 (#219740-21488-PAINT-PARTY-GUEST---10/9/2026) Sandy\u2019s Birthday Paint Party
Fri, Oct 9th, 2026 @ 6:00 pm - 8:00 pm PST
Private Event \u2013 Los Angeles Area
\u00d71 $35.00

Subtotal: $35.00
Total: $35.00
Payment method: Visa ending in 4242`, CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: 'REGRESSION (#82724 / order #222238, 2026-11-16): a deposit-only order goes Pending as a Private Event Deposit',
    ctx: {
      ticket: {
        id: 7756,
        subject: "[Painting and Vino]: You've got a new order: #222238",
        description: `New order: #222238

You\u2019ve received a new order from David Hartman:

Order summary
Order #222238 (2026-11-16)

Product Quantity Price

Deposit - 2 Seats (#222117-4-DEPOSIT---2-SEATS) HD Supply Holiday Party
Tue, Dec 15th, 2026 @ 2:00 pm - 5:00 pm PST
Painting and Vino Private Event \u2013 Sacramento Area
\u00d71 $100.00

Subtotal: $100.00
Total: $100.00
Payment method: Visa ending in 8052`,
        status: "new", requester_id: CUSTOMER_ID, tags: [],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "David Hartman", email: "david.hartman@example.com" },
      comments: [makeComment("deposit order notification", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: 'CONTROL (2026-11-16): an ordinary seat order whose BODY mentions a deposit is still Order Confirmation + Solved',
    ctx: {
      ticket: {
        id: 7757,
        subject: "[Painting and Vino]: You've got a new order: #222999",
        description: `New order: #222999

You\u2019ve received a new order from Dana Trapp:

Order summary
Order #222999 (2026-11-16)

Product Quantity Price

Sunflower Sunset - Midtown 12/2 (#222800-9-SUNFLOWER-SUNSET---MIDTOWN-12/2) Sunflower Sunset
Wed, Dec 2nd, 2026 @ 6:00 pm - 9:00 pm PST
\u00d72 $90.00

Customer note: paid the deposit for my sister's party separately, this is just our two seats

Subtotal: $90.00
Total: $90.00
Payment method: Visa ending in 1111`,
        status: "new", requester_id: CUSTOMER_ID, tags: [],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Dana Trapp", email: "dana@example.com" },
      comments: [makeComment("ordinary order notification", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: 'REGRESSION (#82022, 2026-10-22): an order with both a Deposit and a Paint Party Guest line is still a party guest order on this brand',
    ctx: {
      ticket: {
        id: 7752,
        subject: "[Painting and Vino]: You've got a new order: #220672",
        description: `New order: #220672

You\u2019ve received a new order from Tessa Morales:

Order summary
Order #220672 (2026-10-19)

Product Quantity Price

Deposit - 2 Seats (#220654-21637-DEPOSIT---2-SEATS-) 8th Birthday Painting and Kiddos Party
Wed, Nov 11th, 2026 @ 12:00 pm - 2:00 pm PST
Private Event \u2013 San Diego County Area
\u00d71 $70.00

Paint Party Guest - 11/11/26 (#220656-21637-PAINT-PARTY-GUEST---11/11/26) 8th Birthday Painting and Kiddos Party
Wed, Nov 11th, 2026 @ 12:00 pm - 2:00 pm PST
Private Event \u2013 San Diego County Area
\u00d71 $35.00

Subtotal: $105.00
Total: $105.00
Payment method: Visa ending in 0206`,
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Order Notification", email: "store@example.com" },
      comments: [makeComment(`New order: #220672

You\u2019ve received a new order from Tessa Morales:

Order summary
Order #220672 (2026-10-19)

Product Quantity Price

Deposit - 2 Seats (#220654-21637-DEPOSIT---2-SEATS-) 8th Birthday Painting and Kiddos Party
Wed, Nov 11th, 2026 @ 12:00 pm - 2:00 pm PST
Private Event \u2013 San Diego County Area
\u00d71 $70.00

Paint Party Guest - 11/11/26 (#220656-21637-PAINT-PARTY-GUEST---11/11/26) 8th Birthday Painting and Kiddos Party
Wed, Nov 11th, 2026 @ 12:00 pm - 2:00 pm PST
Private Event \u2013 San Diego County Area
\u00d71 $35.00

Subtotal: $105.00
Total: $105.00
Payment method: Visa ending in 0206`, CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: 'REGRESSION (#82446, 2026-11-18): an order with a redeemed Gift Voucher is held Open for a human',
    ctx: {
      ticket: {
        id: 7760,
        subject: "[Painting and Vino]: You've got a new order: #221584",
        description: `New order: #221584

You\u2019ve received a new order from Julie Shepherd:

Order summary
Order #221584 (2026-11-18)

Product Quantity Price

Fall Sunset Paint and Cyder (#221500-7-FALL-SUNSET-PAINT-AND-CYDER) Fall Sunset\nSat, Nov 21st, 2026 @ 6:00 pm PST\n\u00d71 $40.00

Subtotal:\t\n\t$40.00\nGift Voucher Used:\t\n\t-$20.00\nTotal:\t\n\t$20.00\nPayment method: Visa ending in 5007`,
        status: "new", requester_id: CUSTOMER_ID, tags: [],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Julie Shepherd", email: "buyer@example.com" },
      comments: [makeComment("order notification", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: 'REGRESSION (2026-11-18): an order with a Discount line in the totals is held Open for a human',
    ctx: {
      ticket: {
        id: 7761,
        subject: "[Painting and Vino]: You've got a new order: #222440",
        description: `New order: #222440

You\u2019ve received a new order from Tiffany Buyer:

Order summary
Order #222440 (2026-11-18)

Product Quantity Price

Autumn Moon - Midtown (#222400-9-AUTUMN-MOON---MIDTOWN) Autumn Moon\nTue, Dec 1st, 2026 @ 6:00 pm PST\n\u00d72 $80.00

Subtotal: $80.00\nDiscount: -$5.00\nTotal: $75.00\nPayment method: MasterCard ending in 6853`,
        status: "new", requester_id: CUSTOMER_ID, tags: [],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Tiffany Buyer", email: "buyer@example.com" },
      comments: [makeComment("order notification", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: 'CONTROL (2026-11-18): a two-seat bundle PRODUCT named "2 Ticket Discount" with no Discount totals line is still solved',
    ctx: {
      ticket: {
        id: 7762,
        subject: "[Painting and Vino]: You've got a new order: #222441",
        description: `New order: #222441

You\u2019ve received a new order from Dana Bundle:

Order summary
Order #222441 (2026-11-18)

Product Quantity Price

2 Ticket Discount - Bigfoot Brews (#222401-9-2-TICKET-DISCOUNT---BIGFOOT-BREWS) Bigfoot Brews\nWed, Dec 2nd, 2026 @ 6:00 pm PST\n\u00d71 $80.00\n\nDuo Discount - Sunset Sail (#222402-9-DUO-DISCOUNT---SUNSET-SAIL) Sunset Sail\nWed, Dec 2nd, 2026 @ 6:00 pm PST\n\u00d71 $80.00

Subtotal: $160.00\nTotal: $160.00\nPayment method: Visa ending in 2222`,
        status: "new", requester_id: CUSTOMER_ID, tags: [],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Dana Bundle", email: "buyer@example.com" },
      comments: [makeComment("order notification", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: 'CONTROL (2026-11-18): BUYING a "Gift Vouchers (30% Off)" product is an ordinary sale and is still solved',
    ctx: {
      ticket: {
        id: 7763,
        subject: "[Painting and Vino]: You've got a new order: #222442",
        description: `New order: #222442

You\u2019ve received a new order from Elizabeth Buyer:

Order summary
Order #222442 (2026-11-18)

Product Quantity Price

Gift Vouchers (30% Off) (#222403-9-GIFT-VOUCHERS-30-OFF)\n\u00d72 $63.00

Subtotal: $63.00\nTotal: $63.00\nPayment method: Visa ending in 0789`,
        status: "new", requester_id: CUSTOMER_ID, tags: [],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Elizabeth Buyer", email: "buyer@example.com" },
      comments: [makeComment("order notification", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    label: 'CONTROL (2026-10-22): ordinary admissions whose product names contain "Paint Party" are still Order Confirmation + Solved',
    ctx: {
      ticket: {
        id: 7753,
        subject: "[Painting and Vino]: You've got a new order: #219422",
        description: `New order: #219422

You\u2019ve received a new order from Casey Buyer:

Order summary
Order #219422 (2026-10-05)

Product Quantity Price

Blacklight Paint Party Admission (#219400-21488-BLACKLIGHT-PAINT-PARTY-ADMISSION) Blacklight Paint Party
Sat, Oct 4th, 2026 @ 7:00 pm PST
\u00d72 $78.00

Private 8 Kids Parrot Paint Party (#219401-21488-PRIVATE-8-KIDS-PARROT-PAINT-PARTY) Parrot Party
Sat, Oct 4th, 2026 @ 7:00 pm PST
\u00d71 $39.00

Subtotal: $117.00
Total: $117.00
Payment method: Visa ending in 1111`,
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Order Notification", email: "store@example.com" },
      comments: [makeComment(`New order: #219422

You\u2019ve received a new order from Casey Buyer:

Order summary
Order #219422 (2026-10-05)

Product Quantity Price

Blacklight Paint Party Admission (#219400-21488-BLACKLIGHT-PAINT-PARTY-ADMISSION) Blacklight Paint Party
Sat, Oct 4th, 2026 @ 7:00 pm PST
\u00d72 $78.00

Private 8 Kids Parrot Paint Party (#219401-21488-PRIVATE-8-KIDS-PARROT-PAINT-PARTY) Parrot Party
Sat, Oct 4th, 2026 @ 7:00 pm PST
\u00d71 $39.00

Subtotal: $117.00
Total: $117.00
Payment method: Visa ending in 1111`, CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    // Live wording variant (2026-10-22): the storefront has produced
    // "Paint Party Guest -9/12/2026" with no space after the dash, alongside
    // the usual "Paint Party Guest - 10/9/2026". Matching the phrase rather
    // than a date format is what makes both land; pinned so it stays that way.
    label: 'REGRESSION (2026-10-22): the no-space "Paint Party Guest -<date>" wording variant still lands',
    ctx: {
      ticket: {
        id: 7754,
        subject: "[Painting and Vino]: You've got a new order: #218900",
        description: `New order: #218900

Order summary
Order #218900 (2026-09-12)

Product Quantity Price

Paint Party Guest -9/12/2026 (#218880-21488-PAINT-PARTY-GUEST--9/12/2026) Girls Night Paint Party
Fri, Sep 12th, 2026 @ 6:00 pm PST
\u00d71 $35.00

Subtotal: $35.00
Total: $35.00`,
        status: "new",
        requester_id: CUSTOMER_ID,
        tags: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Order Notification", email: "store@example.com" },
      comments: [makeComment("New order: #218900", CUSTOMER_ID)],
      brand: "painting_and_vino",
    },
  },
  {
    // PV #82383 (Toni Hoyt / AMP30). Raimey was working this booking by hand
    // and the automation kept answering over her. Her workaround was clearing
    // the guard tags, which caused exactly the canned emails she was trying
    // to stop. This tag is the replacement: one thing to add, nothing to
    // clear, and the pipeline stays out.
    label: "REGRESSION (#82383): a ticket tagged private_event_agent_working gets no automated reply",
    ctx: {
      ticket: {
        id: 8238, subject: "New Private Event Inquiry (Lead Bros)",
        description: "Party Request from Painting and Vino\n\nName: Toni Hoyt\nCompany Name: AMP30\nEmail: thoyt@hgfenton.com\nDate of Event: 11/13/2026\nGuests: 20\nLocation: San Diego County, CA\nSource Page https://paintingandvino.com/private-events-paint-party/",
        status: "open", requester_id: CUSTOMER_ID,
        tags: ["private_event_inquiry", "private_event_agent_working"],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
      requester: { id: CUSTOMER_ID, name: "Toni Hoyt", email: "thoyt@hgfenton.com" },
      comments: [
        makeComment("Party Request from Painting and Vino\n\nName: Toni Hoyt\nCompany Name: AMP30\nEmail: thoyt@hgfenton.com\nDate of Event: 11/13/2026\nGuests: 20\nLocation: San Diego County, CA\nSource Page https://paintingandvino.com/private-events-paint-party/", CUSTOMER_ID),
        makeComment("Hi Toni, I'm checking artist availability for Friday, 11/13.", 999),
        makeComment("Just checking in to see if you would be able to Friday, 11/13 at 6:00 PM?", CUSTOMER_ID),
      ],
      brand: "painting_and_vino",
    },
  },
];

async function main() {
  const useRealAi = Boolean(process.env.ANTHROPIC_API_KEY) && process.env.ANTHROPIC_API_KEY !== "mock-key-for-local-testing-only";
  const ai: IAiDrafter = useRealAi
    ? new AiDrafter({ apiKey: process.env.ANTHROPIC_API_KEY!, model: process.env.ANTHROPIC_MODEL ?? "claude-sonnet-4-5" })
    : new MockAiDrafter();

  console.log(`Running ${scenarios.length} mock tickets through the pipeline (AI: ${useRealAi ? "real Claude API" : "mock, offline"})` + String.fromCharCode(10));
  console.log("Loaded rules:", (yaml.load(fs.readFileSync(path.join(CONFIG_DIR, "rules.yaml"), "utf-8")) as { rules: { name: string }[] }).rules.map((r) => r.name).join(", "));

  const resultsByLabel = new Map<string, Awaited<ReturnType<typeof processTicket>>>();
  for (const scenario of scenarios) {
    console.log(String.fromCharCode(10) + `=== ${scenario.label} ===`);
    const zendesk = new MockZendeskClient(scenario.ctx);
    const result = await processTicket(
      { zendesk, rules, locations, ai, sharedKnowledgeBase, loadLocationSnippet, mode: "draft" },
      scenario.ctx.ticket.id
    );
    resultsByLabel.set(scenario.label, result);
    console.log(`  matched rule: ${result.ruleDecision.matchedRule}`);
    console.log(`  matched location: ${result.matchedLocation ?? "(none)"}`);
    if (result.draft) {
      console.log(`  suggested action: ${result.draft.suggestedAction} (confidence: ${result.draft.confidence})`);
    } else {
      console.log(`  no draft (AI was never called)`);
    }
    console.log(`  final: ${result.finalAction}`);
  }

  // --- Regression check for ticket #29199 (see the scenario above) ---
  const regressionLabel = "REGRESSION (ticket #29199): customer reply after quote already sent should NOT re-send the quote";
  const regressionResult = resultsByLabel.get(regressionLabel);
  if (!regressionResult) throw new Error(`ASSERTION FAILED: regression scenario "${regressionLabel}" did not run`);
  if (regressionResult.finalAction !== "posted_internal_note") {
    throw new Error(
      `ASSERTION FAILED: ticket #29199 regression - expected finalAction "posted_internal_note" (no re-send), got "${regressionResult.finalAction}". ` +
        `This means a customer reply after the quote was already sent would trigger ANOTHER copy of the quote email - the exact bug Bonnie reported.`
    );
  }
  console.log(String.fromCharCode(10) + "Regression check passed: reply-after-quote does not re-send the quote email.");

  // --- Location keyword boundaries (2026-10-01) ---
  // Location matching was a plain substring test until the comma-less state
  // variants exposed it: "lakeside ca" matched "lakeside cabin", and
  // "orange ca" would have matched "orange canvas". Each of those sends a
  // real inquiry to the wrong market, and for two-key markets that is the
  // wrong PRICE. keywordMatches() now requires whole-token matches.
  {
    const kwResolver = new LocationResolver(path.join(CONFIG_DIR, "locations.yaml"));
    const slugFor = (text: string): string | null => {
      const c: TicketContext = {
        ticket: { ...scenarios[0].ctx.ticket, id: 91000, description: text, requester_id: CUSTOMER_ID },
        requester: { id: CUSTOMER_ID, name: "T", email: "t@example.com" },
        comments: [makeComment(text, CUSTOMER_ID)],
        brand: "painting_and_vino",
      };
      const l = kwResolver.resolve(c);
      return l ? l.slug : null;
    };
    const mustNotMatch = ["a lakeside cabin at dusk", "an alpine cabin scene", "an orange canvas", "the Westfield Inn"];
    for (const text of mustNotMatch) {
      const got = slugFor(text);
      if (got !== null) {
        throw new Error(`ASSERTION FAILED: "${text}" matched location "${got}". A city keyword must not match inside a longer word - that is how a quote goes out at another market's price.`);
      }
    }
    const mustMatch: Array<[string, string]> = [
      ["Location: Lakeside, CA", "san-diego"],
      ["Location: Alpine, CA", "san-diego"],
      ["Location: Orange, CA", "orange-county"],
      ["Location: Chula Vista", "san-diego"],
      ["Location: La Habra", "orange-county"],
      ["Location: La Habra Heights", "los-angeles"],
      ["Location: Chino Hills", "los-angeles"],
      ["Location: Rolling Hills Estates", "los-angeles"],
    ];
    for (const [text, want] of mustMatch) {
      const got = slugFor(text);
      if (got !== want) throw new Error(`ASSERTION FAILED: "${text}" resolved to "${got}", expected "${want}".`);
    }
    console.log(`\nRegression check passed: location keywords match whole tokens only (${mustNotMatch.length} false positives blocked, ${mustMatch.length} real matches kept).`);
  }

  // --- Category keywords must match whole tokens (2026-10-05) ---
  // Audit prompted by Wine and Canvas's kids-template bug (#29784), which was
  // a keyword matching more than it looked like it did. This brand had the
  // same failure three times over, and "cause" matching "because" is the
  // worst: ordinary writing like "I'm asking because..." was classified
  // FUNDRAISER and sent donation mechanics to someone planning a birthday.
  {
    const classify = (text: string): PrivateEventCategory | null => {
      const c: TicketContext = {
        ticket: { ...scenarios[0].ctx.ticket, id: 91300, description: text, requester_id: CUSTOMER_ID },
        requester: { id: CUSTOMER_ID, name: "T", email: "t@example.com" },
        comments: [makeComment(text, CUSTOMER_ID)],
        brand: "painting_and_vino",
      };
      return classifyPrivateEvent(c);
    };
    // Corporate spellings the space-separated "team building" keyword missed.
    // Ported from Wine and Canvas, where #32756 (Eli Lilly, 13 guests) wrote
    // "Work End of Year teambuilding" and got a what's-the-occasion
    // clarifier instead of the corporate quote. keywordMatches is a literal
    // whole-token match, so each spelling needs its own entry.
    const corporateSpellings: Array<[string, PrivateEventCategory]> = [
      ["Tell us about your Event: Work End of Year teambuilding", "corporate"],
      ["Tell us about your Event: team-building afternoon for the department", "corporate"],
      ["Tell us about your Event: scheduling a team event for our department", "corporate"],
      ["Tell us about your Event: team building day", "corporate"],
      ["Tell us about your Event: team bonding for the office", "corporate"],
    ];
    for (const [text, want] of corporateSpellings) {
      const got = classify(text);
      if (got !== want) {
        throw new Error(
          `ASSERTION FAILED: "${text}" classified as "${got}", expected "${want}". Each spelling of team ` +
            `building needs its own CORPORATE_KEYWORDS entry or a corporate booking gets asked what the ` +
            `occasion is (WC #32756).`
        );
      }
    }
    // A youth sports team is not a corporate booking.
    {
      const text = "Tell us about your Event: party for my daughter's volleyball team, ages 12-14";
      const got = classify(text);
      if (got === "corporate") {
        throw new Error(
          `ASSERTION FAILED: "${text}" classified as corporate. A youth sports team must not be priced as a ` +
            `corporate booking - "team event" was added only after checking that none of its 26 live matches ` +
            `were sports-related.`
        );
      }
    }
    const misfires: Array<[string, string]> = [
      ["I'm asking because we have 12 people", "cause/because"],
      ["My husband will accompany me", "company/accompany"],
      ["We are staffing it ourselves", "staff/staffing"],
    ];
    for (const [text, why] of misfires) {
      const got = classify(text);
      if (got !== null) throw new Error(`ASSERTION FAILED (${why}): "${text}" classified as "${got}", expected no category. A keyword matched inside a longer word.`);
    }
    // --- "non-profit" is not an event type (#82266, 2026-10-28) ---
    // Rose at PBS KVIE: "I'm hosting an employee party ... Can you share
    // pricing and if you have non-profit rates?" She said "employee party"
    // outright, and "employee" is a CORPORATE keyword - but fundraiser is
    // checked first, so "non-profit" won and she got donation mechanics for
    // a staff Christmas party. Raimey retracted it by hand an hour later.
    //
    // The real wording from #82266 and from #77541 (a nonprofit booking a
    // staff retreat, the same bug a month earlier), so these fail if the
    // ordering or the keyword lists regress.
    const nonprofitNotFundraiser: Array<[string, PrivateEventCategory, string]> = [
      [
        "Tell us about your Event: I'm hosting an employee party. We have several activities and I'd like to add a simple paint event. Can you share pricing and if you have non-profit rates?",
        "corporate",
        "#82266 - an employee party at a nonprofit is a CORPORATE event",
      ],
      [
        "Tell us about your Event: We are a non-profit family services organization wanting to book a painting activity for a staff retreat. We have a tax-exempt certificate.",
        "corporate",
        "#77541 - a staff retreat at a nonprofit is a CORPORATE event",
      ],
    ];
    for (const [text, want, why] of nonprofitNotFundraiser) {
      const got = classify(text);
      if (got !== want) {
        throw new Error(
          `ASSERTION FAILED (${why}): classified as "${got}", expected "${want}". Being a nonprofit is who the ` +
            `customer IS, not what the event is - it must not decide the category.`
        );
      }
    }
    // A nonprofit describing itself with no event-type words at all must not
    // land on fundraiser either. #80826 was a nonprofit association booking
    // its ANNUAL CONFERENCE.
    {
      const text =
        "Tell us about your Event: RETA-RSES is a non-profit association and we are hosting our annual conference. We are looking for a group paint instructor to teach a class of about 60 people.";
      const got = classify(text);
      if (got === "fundraiser") {
        throw new Error(
          `ASSERTION FAILED (#80826): a nonprofit booking its annual conference was classified as a fundraiser.`
        );
      }
    }
    // ...but a nonprofit actually running a fundraiser still classifies as
    // one, including the two-word spelling that #70000 used and nothing else.
    const stillFundraiser: Array<[string, string]> = [
      [
        "Tell us about your Event: We are a non-profit religious organization and as part of a fund raising project we wanted to explore bringing this experience to our membership.",
        "#70000 - 'fund raising' as two words was the ONLY fundraiser signal in this ticket",
      ],
      [
        "Tell us about your Event: we are a nonprofit hosting a fundraiser for the shelter",
        "a nonprofit that says 'fundraiser' is still a fundraiser",
      ],
      [
        "Tell us about your Event: our non-profit is holding a charity auction night",
        "'charity' still decides on its own",
      ],
    ];
    for (const [text, why] of stillFundraiser) {
      const got = classify(text);
      if (got !== "fundraiser") {
        throw new Error(
          `ASSERTION FAILED (${why}): classified as "${got}", expected "fundraiser". Demoting "non-profit" must ` +
            `not stop genuine fundraisers being caught.`
        );
      }
    }
    // The nonprofit signal still gets recognised - it just routes to a human
    // instead of to the fundraiser template.
    for (const text of [
      "Tell us about your Event: employee party, do you have non-profit rates?",
      "Tell us about your Event: staff retreat, we have a tax-exempt certificate",
      "Tell us about your Event: we are a 501c3",
    ]) {
      const c: TicketContext = {
        ticket: { ...scenarios[0].ctx.ticket, id: 91301, description: text, requester_id: CUSTOMER_ID },
        requester: { id: CUSTOMER_ID, name: "T", email: "t@example.com" },
        comments: [makeComment(text, CUSTOMER_ID)],
        brand: "painting_and_vino",
      };
      if (!mentionsNonprofitStatus(c)) {
        throw new Error(
          `ASSERTION FAILED: mentionsNonprofitStatus missed ${JSON.stringify(text)}. These customers ask about ` +
            `nonprofit rates and tax exemption, which no quote template answers - they need a human.`
        );
      }
    }
    {
      const text = "Tell us about your Event: a birthday party for my wife";
      const c: TicketContext = {
        ticket: { ...scenarios[0].ctx.ticket, id: 91302, description: text, requester_id: CUSTOMER_ID },
        requester: { id: CUSTOMER_ID, name: "T", email: "t@example.com" },
        comments: [makeComment(text, CUSTOMER_ID)],
        brand: "painting_and_vino",
      };
      if (mentionsNonprofitStatus(c)) {
        throw new Error(`ASSERTION FAILED: mentionsNonprofitStatus fired on an ordinary birthday inquiry.`);
      }
    }

    const stillWorks: Array<[string, PrivateEventCategory]> = [
      ["Tell us about your Event: we are fundraising for the team", "fundraiser"],
      ["Tell us about your Event: raising donations for the shelter", "fundraiser"],
      ["Tell us about your Event: to support our cause", "fundraiser"],
      ["Tell us about your Event: our company event", "corporate"],
      ["Tell us about your Event: a night out with coworkers", "corporate"],
      ["Tell us about your Event: Small team building acitivity for the holiday season.", "corporate"],
      ["Tell us about your Event: Company Holiday Party", "corporate"], // #31241 on Wine and Canvas - kept here too so both brands stay in sync
      ["Tell us about your Event: my kid's birthday", "kiddos"],
      ["Tell us about your Event: Family birthday party. Attendee ages 9, 16, 21, 25, 52, 54, 69", "standard"],
      // Age RANGES and plurals - how people describe a GROUP of children
      // rather than one birthday child (mirrors Wine and Canvas #30423).
      // PV caps the kids range at 12, so a teen range stays out.
      ["Tell us about your Event: Girls and boys ages 7-9 with a few adults", "kiddos"],
      ["Tell us about your Event: ages 7-9", "kiddos"],
      ["Tell us about your Event: a bunch of 8 year olds", "kiddos"],
      ["Tell us about your Event: 7-9 year olds", "kiddos"],
      ["Tell us about your Event: ages 21-30 bachelorette", "standard"],
      ["Tell us about your Event: ages 14-17 high school group", null as unknown as PrivateEventCategory],
      ["Tell us about your Event: a few families getting together", "standard"],
    ];
    for (const [text, want] of stillWorks) {
      const got = classify(text);
      if (got !== want) throw new Error(`ASSERTION FAILED: "${text}" classified as "${got}", expected "${want}". Whole-token matching needs each inflected form spelled out in the keyword lists.`);
    }
    console.log(`\nRegression check passed: ${misfires.length} substring misfires blocked, ${stillWorks.length} real wordings still classify.`);
  }

  // --- Locations on hold (2026-12-17) ---
  // Christopher: "San Francisco is currently on hold for any private events
  // until we find a new artist... Tell them we are actively looking." These
  // two scenarios used to assert SF quotes; they now have to assert the
  // on-hold reply instead, and that no quote tag is applied - because the
  // quote tag is what starts the 24/72/120-hour follow-up chase, and chasing
  // someone we just turned away would be the worst version of this.
  //
  // SF's pricing tables are still asserted directly below (#81129's guard),
  // so taking SF off the quote path here does not weaken that check.
  {
    const onHoldScenarios: Array<[string, number]> = [
      ["Regression: Fundraiser - charity event in San Francisco, should also be event_booking_question -> pending", 12],
      ["Regression: ticket #81129 - San Francisco Corporate event, 50 employees (should be event_booking_question -> pending, Step 1/2b Corporate, quoting SF's own 55/50/45 table, not the generic 50/45/40 one)", 14],
    ];
    for (const [label, ticketId] of onHoldScenarios) {
      const res = resultsByLabel.get(label);
      if (!res) throw new Error(`ASSERTION FAILED: scenario "${label}" did not run`);
      if (res.finalAction !== "private_event_location_on_hold") {
        throw new Error(
          `ASSERTION FAILED: a San Francisco Bay private event produced "${res.finalAction}" instead of ` +
            `private_event_location_on_hold. SF is on the PRIVATE_EVENT_ON_HOLD_LOCATIONS list, so it must not be quoted.`
        );
      }
      const reply = postedComments.find((c) => c.ticketId === ticketId);
      if (!reply) throw new Error(`ASSERTION FAILED: nothing was posted on the on-hold ticket ${ticketId}.`);
      if (!reply.isPublic) {
        throw new Error(`ASSERTION FAILED: the on-hold reply on ${ticketId} was internal. The customer is the one who needs this answer.`);
      }
      if (!/on hold/i.test(reply.body) || !/actively looking/i.test(reply.body)) {
        throw new Error(
          `ASSERTION FAILED: the on-hold reply on ${ticketId} does not both say the location is on hold and that we are ` +
            `actively looking - the two things Christopher asked customers to be told.`
        );
      }
      const tags = reply.addTags ?? [];
      if (!tags.includes("private_event_location_on_hold")) {
        throw new Error(`ASSERTION FAILED: ticket ${ticketId} is missing private_event_location_on_hold, the tag that makes these findable when the area reopens.`);
      }
      if (tags.some((t) => t.startsWith("private_event_quote_sent"))) {
        throw new Error(
          `ASSERTION FAILED: ticket ${ticketId} carries ${JSON.stringify(tags.filter((t) => t.startsWith("private_event_quote_sent")))}. ` +
            `That tag starts the 24/72/120-hour follow-up sequence, which must never run on an event we declined to quote.`
        );
      }
    }
    // Control: a location that is NOT on hold still quotes normally, so the
    // hold is scoped to SF and has not broken the quote path for everyone.
    // A sent quote is finalAction "posted_public_reply" (the quote branch is
    // the last one in the private-event chain), paired with a quote tag.
    const stillQuotes = [...resultsByLabel.values()].filter(
      (r) => r.finalAction === "posted_public_reply" && r.matchedLocation !== "San Francisco Bay Area, CA"
    );
    if (stillQuotes.length === 0) {
      throw new Error(`ASSERTION FAILED: no scenario produced a quote at all - the on-hold branch is catching more than San Francisco.`);
    }
    console.log(`\nRegression check passed: San Francisco Bay private events get the on-hold reply with no quote tag, and ${stillQuotes.length} other locations still quote (2026-12-17).`);
  }

  // --- East-side Bay Area routes to Sacramento (2026-12-17) ---
  // Christopher: "Anything on the east side - closer to Sacramento can still
  // happen with a travel fee." With San Francisco Bay on hold, these towns
  // must reach Sacramento AND carry the certain-travel-fee line, not the soft
  // "may apply" one - the two lists that make that happen live in different
  // files (locations.yaml and CERTAIN_TRAVEL_FEE_AREAS) and this is what
  // catches them drifting apart.
  {
    const mkCtx = (body: string) => ({
      ticket: { subject: "New Private Event Inquiry", description: body, requester_id: CUSTOMER_ID },
      comments: [makeComment(body, CUSTOMER_ID)],
      requester: { id: CUSTOMER_ID, name: "Test Person", email: "test@example.com" },
    }) as unknown as TicketContext;

    // The module-level resolver this file already builds from the same yaml.
    const eastResolver = locations;
    const eastSide = [
      "Walnut Creek, CA", "Concord, CA", "Pleasant Hill, CA", "Martinez, CA", "Clayton, CA",
      "Antioch, CA", "Pittsburg, CA", "Oakley, CA", "Danville, CA", "San Ramon",
      "Lafayette, CA", "Orinda", "Moraga", "Pleasanton", "Livermore", "Dublin, CA",
      "Castro Valley", "Vacaville", "Benicia", "Suisun City", "Fairfield, CA",
      "Vallejo, CA", "Dixon, CA", "Tracy, CA",
    ];
    for (const town of eastSide) {
      const ctx = mkCtx(`Private event in ${town} for 20 guests.`);
      const match = eastResolver.resolve(ctx);
      if (match?.slug !== "sacramento") {
        throw new Error(
          `ASSERTION FAILED: ${town} resolved to ${match?.slug ?? "nothing"} instead of sacramento. ` +
            `San Francisco Bay is on hold, so an east-side town that misses Sacramento is either turned away or sent to a human.`
        );
      }
      const line = travelFeeLineFor("sacramento", ctx);
      if (!/will be required/.test(line)) {
        throw new Error(
          `ASSERTION FAILED: ${town} routes to Sacramento but got the soft travel-fee line ("may apply"). ` +
            `Add it to CERTAIN_TRAVEL_FEE_AREAS in private-event-quotes.ts - it is a separate list from locations.yaml.`
        );
      }
    }

    // The west/water side of the East Bay stays on the SF Bay hold, and so
    // does the peninsula and South Bay.
    for (const town of ["San Francisco", "San Jose", "Redwood City", "Menlo Park"]) {
      const match = eastResolver.resolve(mkCtx(`Private event in ${town} for 20 guests.`));
      if (match?.slug !== "san-francisco-bay") {
        throw new Error(`ASSERTION FAILED: ${town} resolved to ${match?.slug ?? "nothing"} instead of san-francisco-bay.`);
      }
    }

    // The state-qualified keywords exist so our OWN other markets are not
    // hijacked: Pleasant Hill MO and Clayton MO are Kansas City suburbs,
    // Antioch TN is a Chattanooga one.
    for (const town of ["Pleasant Hill, MO", "Clayton, MO", "Antioch, TN"]) {
      const match = eastResolver.resolve(mkCtx(`Private event in ${town} for 20 guests.`));
      if (match?.slug === "sacramento") {
        throw new Error(
          `ASSERTION FAILED: ${town} resolved to sacramento. That is a different state - the keyword needs its ", ca" qualifier.`
        );
      }
    }
    console.log(`\nRegression check passed: all ${eastSide.length} east-side Bay Area towns quote from Sacramento with a certain travel fee, the peninsula and South Bay stay on the SF hold, and out-of-state namesakes are not hijacked (2026-12-17).`);
  }

  // --- Per-location pricing table (2026-10-01) ---
  // San Francisco Bay Area had been using the DEFAULT tables, so every SF
  // quote went out $5/person light in both categories: #81445, #81426,
  // #81244 and #81272 all got 50/45/40 where shared.md's confirmed SF
  // Corporate table is 55/50/45. shared.md documents the human version of
  // the same error (ticket #81129) - the code then repeated it four times.
  // Asserting every location's whole table, not just SF, so the next
  // location that gets its own rates cannot quietly inherit the defaults.
  {
    const expected: Record<string, { std: number[]; corp: number[]; min: number }> = {
      "san-francisco-bay": { std: [50, 45, 40], corp: [55, 50, 45], min: 8 },
      "los-angeles":       { std: [45, 40, 35], corp: [50, 45, 40], min: 8 },
      "orange-county":     { std: [45, 40, 35], corp: [50, 45, 40], min: 8 },
      "riverside-county":  { std: [45, 40, 35], corp: [50, 45, 40], min: 8 },
      "san-diego":         { std: [45, 40, 35], corp: [50, 45, 40], min: 8 },
      tucson:              { std: [45, 40, 35], corp: [50, 45, 40], min: 8 },
      sacramento:          { std: [45, 40, 35], corp: [50, 45, 40], min: 10 },
      "kansas-city":       { std: [39, 35, 30], corp: [44, 40, 35], min: 8 },
      // Launched 2026-10-02. shared.md already had Phoenix on the default
      // tables before it had a pricing key.
      phoenix:             { std: [45, 40, 35], corp: [50, 45, 40], min: 8 },
      // Launched 2026-10-03. Minimum 8 is the default and is ASSUMED, not
      // confirmed - see the note on this entry in private-event-quotes.ts.
      chattanooga:         { std: [45, 40, 35], corp: [50, 45, 40], min: 8 },
    };
    for (const [key, want] of Object.entries(expected)) {
      const info = getLocationInfo(key as PrivateEventLocationKey);
      const std = info.pricing.standardTiers.map((t) => t.pricePerPerson);
      const corp = info.pricing.corporateTiers.map((t) => t.pricePerPerson);
      const min = minimumGroupSizeFor(info, "standard");
      if (JSON.stringify(std) !== JSON.stringify(want.std)) {
        throw new Error(`ASSERTION FAILED: ${key} standard tiers are ${std.join("/")}, expected ${want.std.join("/")} per shared.md.`);
      }
      if (JSON.stringify(corp) !== JSON.stringify(want.corp)) {
        throw new Error(`ASSERTION FAILED: ${key} corporate tiers are ${corp.join("/")}, expected ${want.corp.join("/")} per shared.md.`);
      }
      if (min !== want.min) {
        throw new Error(`ASSERTION FAILED: ${key} minimum group size is ${min}, expected ${want.min} per shared.md.`);
      }
    }
    const sfRetail = getLocationInfo("san-francisco-bay" as PrivateEventLocationKey).pricing.fundraiserRetail;
    if (sfRetail !== 50) {
      throw new Error(`ASSERTION FAILED: San Francisco fundraiser retail is $${sfRetail}, expected $50 (its own standard 8-29 rate).`);
    }
    console.log(`\nRegression check passed: all ${Object.keys(expected).length} locations' pricing tables and minimums match shared.md.`);
  }

  // --- Regression checks for the requester-name fix (2026-09-30, #81249) ---
  const nameLabel = "REGRESSION (#81249): the form name beats the name Zendesk invented, on PV's label-per-line form";
  if (!resultsByLabel.get(nameLabel)) throw new Error(`ASSERTION FAILED: scenario "${nameLabel}" did not run`);
  const rename = nameCorrections.find((c) => c.userId === CUSTOMER_ID);
  if (!rename) {
    throw new Error(
      `ASSERTION FAILED: requester-name fix - the pipeline never corrected the Zendesk user record. ` +
        `Follow-up emails 1-3 read the record, not the reply, so without this they all go out as "Hi Bnieto1,".`
    );
  }
  if (rename.name !== "Brenda Nieto") {
    throw new Error(`ASSERTION FAILED: requester-name fix - expected the record set to "Brenda Nieto", got "${rename.name}".`);
  }
  console.log(`Regression check passed: requester name corrected to "${rename.name}" from PV's label-per-line form.`);

  // The label-per-line shape is the fragile part: an EMPTY Name field must
  // not hand us the next label ("Company Name" -> "Allstate Insurance").
  const emptyNameCtx: TicketContext = {
    ticket: { ...scenarios[0].ctx.ticket, id: 99998, description: "Name\n\t\t\n\t\tCompany Name\n\t\t\n\t\tAllstate Insurance", requester_id: CUSTOMER_ID },
    requester: { id: CUSTOMER_ID, name: "Someone Real", email: "someone@example.com" },
    comments: [],
    brand: "painting_and_vino",
  };
  if (extractFormContactName(emptyNameCtx) !== null) {
    throw new Error(
      `ASSERTION FAILED: an empty Name field must yield null, got "${extractFormContactName(emptyNameCtx)}" - ` +
        `that is how a customer ends up greeted "Hi Allstate,".`
    );
  }
  if (extractFormContactName({ ...emptyNameCtx, ticket: { ...emptyNameCtx.ticket, description: "Name\n\t\t\n\t\t[name]" } }) !== null) {
    throw new Error(`ASSERTION FAILED: an unrendered "[name]" placeholder must be rejected.`);
  }
  if (firstNameFromFullName("Halpin, Elisa") !== "Elisa") {
    throw new Error(`ASSERTION FAILED: firstNameFromFullName("Halpin, Elisa") should be "Elisa".`);
  }
  // A real full name on file must survive a form nickname.
  if (looksMachineDerivedName("Hanadya Ale", "hanadya@example.com")) {
    throw new Error(`ASSERTION FAILED: "Hanadya Ale" is a real name and must not be overwritten by a form nickname.`);
  }
  console.log("Regression check passed: name parsing rejects empty fields and placeholders, and leaves real names alone.");

  // --- Regression check for ticket #81236 (see the scenario above) ---
  const staffLabel = "REGRESSION (ticket #81236): staff follow-up to a past customer should NOT be auto-quoted";
  const staffResult = resultsByLabel.get(staffLabel);
  if (!staffResult) throw new Error(`ASSERTION FAILED: regression scenario "${staffLabel}" did not run`);
  if (staffResult.ruleDecision.matchedRule !== "event_booking_question") {
    throw new Error(
      `ASSERTION FAILED: ticket #81236 regression - expected matched rule "event_booking_question", got "${staffResult.ruleDecision.matchedRule}". ` +
        `The scenario is supposed to exercise the internal-sender guard specifically, so the rule should still match normally.`
    );
  }
  if (staffResult.finalAction === "posted_public_reply") {
    throw new Error(
      `ASSERTION FAILED: ticket #81236 regression - expected the auto-quote to be BLOCKED (finalAction other than "posted_public_reply"), got "${staffResult.finalAction}". ` +
        `This means Morgan Palla's own follow-up to a past customer would get auto-quoted and auto-sent again, exactly like the real ticket.`
    );
  }
  if (staffResult.finalAction !== "posted_internal_note") {
    throw new Error(
      `ASSERTION FAILED: ticket #81236 regression - expected finalAction "posted_internal_note" (internal-sender guard), got "${staffResult.finalAction}".`
    );
  }
  // --- PayPal receipt check (ticket #81322, 2026-09-24) ---
  const paypalLabel = "PayPal 'Notification of payment received' should be filed as PayPal Receipt, solved and closed";
  const paypalResult = resultsByLabel.get(paypalLabel);
  if (!paypalResult) throw new Error(`ASSERTION FAILED: scenario "${paypalLabel}" did not run`);
  if (paypalResult.ruleDecision.matchedRule !== "paypal_receipt_notification") {
    throw new Error(
      `ASSERTION FAILED: PayPal receipt - expected matched rule "paypal_receipt_notification", got "${paypalResult.ruleDecision.matchedRule}". ` +
        `If this is general_faq, the "Unit price" line in the receipt body is winning again - check the rule order in config/rules.yaml.`
    );
  }
  if (paypalResult.finalAction !== "paypal_receipt_solved_and_closed") {
    throw new Error(
      `ASSERTION FAILED: PayPal receipt - expected finalAction "paypal_receipt_solved_and_closed", got "${paypalResult.finalAction}".`
    );
  }
  console.log("Regression check passed: PayPal payment notifications are filed as PayPal Receipt, solved and closed.");

  // --- Clarifier checks (Christopher, 2026-09-25) ---
  const clarifierExpectations: Array<[string, string]> = [
    [
      "Christopher's test: Jessica, group of 6, private party in LA, no stated purpose (should be event_booking_question -> pending, Step 1/2a Standard; below the 8-person minimum)",
      "private_event_clarification_sent",
    ],
    [
      "No location identified - pricing question with no city mentioned (should ask, not guess)",
      "private_event_clarification_sent",
    ],
    [
      "Clarifier already sent and the reply is still unclear - should go to a human, not ask again",
      "posted_internal_note",
    ],
    // Community wording must still quote immediately - these are
    // Christopher's own scenarios and they must NOT start asking questions.
    [
      "Christopher's test: HOA community event for residents, 35 people, Orange County - should be event_booking_question -> pending, Step 1/2a STANDARD (not Corporate, despite 'association' wording)",
      "posted_public_reply",
    ],
    // Tucson quotes normally again (Christopher, 2026-10-01: "I was just
    // informed that Tucson should not be handling their own Private Event
    // inquiries anymore"). These two briefly expected a hand-off instead -
    // they are Christopher's own scenarios and their original expectation
    // was a quote.
    [
      "Christopher's test: condo association event, 20 residents, Tucson, no 'private event'/'painting event' wording (should be event_booking_question -> pending, Step 1/2a STANDARD)",
      "posted_public_reply",
    ],
    [
      "Christopher's test: Jean, Tucson corporate team building, party of 10 (should be event_booking_question -> pending, Step 1/2b Corporate)",
      "posted_public_reply",
    ],
    [
      "Christopher's test: bachelorette party, 15 people, San Diego (Standard category per shared.md's own Step 1, but not covered by any keyword - should be event_booking_question -> pending, Step 1/2a Standard)",
      "posted_public_reply",
    ],
  ];
  for (const [label, expected] of clarifierExpectations) {
    const r = resultsByLabel.get(label);
    if (!r) throw new Error(`ASSERTION FAILED: scenario "${label}" did not run`);
    if (r.finalAction !== expected) {
      throw new Error(`ASSERTION FAILED: ${label.slice(0, 70)}... - expected finalAction "${expected}", got "${r.finalAction}".`);
    }
  }
  console.log(
    "Regression check passed: self-managed-location hand-off is configurable and currently empty, so Tucson quotes normally again."
  );

  console.log(
    "Regression check passed: unclear inquiries get a clarifying question, community/celebration wording still quotes immediately, and we never ask twice."
  );


  // --- Agent replies must not be read as customer replies (#29490) ---
  const agentReplyLabel = "Agent's own reply on an already-quoted ticket should produce nothing";
  const agentReply = resultsByLabel.get(agentReplyLabel);
  if (!agentReply) throw new Error(`ASSERTION FAILED: scenario "${agentReplyLabel}" did not run`);
  if (agentReply.finalAction !== "no_op") {
    throw new Error(
      `ASSERTION FAILED: #29490 regression - expected finalAction "no_op" when the newest comment is the agent's own, got "${agentReply.finalAction}". ` +
        `An agent answering a quoted ticket must not be reported as "the customer replied after the quote".`
    );
  }
  console.log("Regression check passed: an agent's own reply on a quoted ticket produces nothing (#29490).");

  // --- Brand-domain senders must never be auto-quoted (#81443) ---
  const domainLabel = "REGRESSION (#81443): a message from the brand's own domain must never be auto-quoted";
  const domainResult = resultsByLabel.get(domainLabel);
  if (!domainResult) throw new Error(`ASSERTION FAILED: scenario "${domainLabel}" did not run`);
  if (domainResult.ruleDecision.matchedRule !== "event_booking_question") {
    throw new Error(
      `ASSERTION FAILED: #81443 regression - scenario did not reach the private-event branch (matched "${domainResult.ruleDecision.matchedRule}"), so the internal-sender guard was never exercised.`
    );
  }
  if (domainResult.finalAction === "posted_public_reply") {
    throw new Error(
      `ASSERTION FAILED: #81443 regression - a message from the brand's own mail domain was auto-quoted. ` +
        `Staff writing to a customer must never be read as a customer inquiry.`
    );
  }

  // --- Clarifier answers keep earlier details; our own question is not an answer (#29509) ---
  const answeredLabel = "REGRESSION (#29509): an answer to the clarifying question must not lose the location from the original form";
  const answered = resultsByLabel.get(answeredLabel);
  if (!answered) throw new Error(`ASSERTION FAILED: scenario "${answeredLabel}" did not run`);
  // matchedLocation is the tell. Before the fix her reply was judged on its
  // own, the location vanished and the ticket was declared still unclear
  // with matchedLocation null. With the fix her form's location is still in
  // view. (finalAction can't be the check here: with
  // PRIVATE_EVENT_QUOTES_LIVE off in this test environment a successful
  // classification is held as an internal note, the same finalAction the
  // still-unclear path produces.)
  if (!answered.matchedLocation) {
    throw new Error(
      `ASSERTION FAILED: #29509 regression - the location from the original form was lost once the customer replied to the clarifying question.`
    );
  }
  if (answered.finalAction === "private_event_clarification_sent") {
    throw new Error(`ASSERTION FAILED: #29509 regression - the customer answered, but we asked again.`);
  }

  const quietLabel = "REGRESSION (#29509): our own clarifying question must not trigger 'still unclear'";
  const quiet = resultsByLabel.get(quietLabel);
  if (!quiet) throw new Error(`ASSERTION FAILED: scenario "${quietLabel}" did not run`);
  if (quiet.finalAction !== "no_op") {
    throw new Error(
      `ASSERTION FAILED: #29509 regression - expected "no_op" when the newest comment is our own clarifying question, got "${quiet.finalAction}".`
    );
  }
  console.log("Regression check passed: a clarifier answer keeps the details already given, and our own question never counts as an answer (#29509).");

  // --- The one guard for the whole conversational half (#29107) ---
  const avyanaLabel = "REGRESSION (#29107): an agent reply on an untagged, already-hand-quoted ticket must not re-quote";
  const avyana = resultsByLabel.get(avyanaLabel);
  if (!avyana) throw new Error(`ASSERTION FAILED: scenario "${avyanaLabel}" did not run`);
  if (avyana.finalAction !== "no_op") {
    throw new Error(
      `ASSERTION FAILED: #29107 regression - expected "no_op" when the newest message is ours, got "${avyana.finalAction}". ` +
        `This is the guard that stops a customer receiving a second copy of a quote when the first was sent by hand.`
    );
  }
  console.log("Regression check passed: nothing conversational acts on a ticket whose newest message is our own (#29107).");

  // --- Quoted email history is not the customer's message (#81500) ---
  const quotedLabel = "REGRESSION (#81500): quoted email history must not be matched as the customer's message";
  const quoted = resultsByLabel.get(quotedLabel);
  if (!quoted) throw new Error(`ASSERTION FAILED: scenario "${quotedLabel}" did not run`);
  if (quoted.ruleDecision.matchedRule === "event_booking_question") {
    throw new Error(
      `ASSERTION FAILED: #81500 regression - a booked customer asking to move her start time matched event_booking_question. ` +
        `The only private-event wording is in the quoted copy of our own email, which is not something she said.`
    );
  }
  if (quoted.finalAction === "private_event_clarification_sent" || quoted.finalAction === "posted_public_reply") {
    throw new Error(
      `ASSERTION FAILED: #81500 regression - expected no private-event reply, got "${quoted.finalAction}".`
    );
  }
  console.log("Regression check passed: quoted email history is not treated as the customer's own message (#81500).");

  // --- The form gate (Christopher, 2026-09-30) ---
  const gateLabel = "GATE: a convincing private-event request that did not come through the form must be held, not sent";
  const gate = resultsByLabel.get(gateLabel);
  if (!gate) throw new Error(`ASSERTION FAILED: scenario "${gateLabel}" did not run`);
  if (gate.finalAction !== "private_event_held_not_form") {
    throw new Error(
      `ASSERTION FAILED: form gate - expected "private_event_held_not_form" for a non-form request, got "${gate.finalAction}". ` +
        `Nothing reaches a customer from this branch unless the ticket began as a form submission.`
    );
  }
  console.log("Regression check passed: only form submissions are answered automatically; free-form email is held for a human.");

  // --- Generic contact-form inquiries (#30357 / #30413, 2026-10-16) ---
  const cfLabel = "REGRESSION (#30357/#30413): a generic contact-form inquiry must be flagged for a human";
  const cf = resultsByLabel.get(cfLabel);
  if (!cf) throw new Error(`ASSERTION FAILED: scenario "${cfLabel}" did not run`);
  if (cf.ruleDecision.matchedRule !== "contact_form_inquiry") {
    throw new Error(
      `ASSERTION FAILED: a contact-form inquiry matched "${cf.ruleDecision.matchedRule}" instead of ` +
        `contact_form_inquiry. general_faq matches the bare word "location", which is a field label on ` +
        `every one of these forms, and swallows them with no reply and no needs_human.`
    );
  }
  if (!(cf.ruleDecision.addTags ?? []).includes("needs_human")) {
    throw new Error(`ASSERTION FAILED: a contact-form inquiry must be tagged needs_human.`);
  }
  console.log("Regression check passed: generic contact-form inquiries are flagged for a human, not silently FAQ-tagged (#30357, #30413).");


  // --- Below the group minimum (#30268, 2026-10-12) ---
  const smallLabel = "REGRESSION (#30268): a party under the group minimum gets public classes, not a quote";
  const small = resultsByLabel.get(smallLabel);
  if (!small) throw new Error(`ASSERTION FAILED: scenario "${smallLabel}" did not run`);
  if (small.finalAction !== "private_event_below_minimum") {
    throw new Error(
      `ASSERTION FAILED: #30268 regression - a 2-guest request produced "${small.finalAction}". ` +
        `A party under the minimum is pointed at public classes, never quoted.`
    );
  }
  const bigLabel = "CONTROL (#30268): a party at or above the minimum still gets the normal quote";
  const big = resultsByLabel.get(bigLabel);
  if (!big) throw new Error(`ASSERTION FAILED: scenario "${bigLabel}" did not run`);
  if (big.finalAction === "private_event_below_minimum") {
    throw new Error(
      `ASSERTION FAILED: #30268 control - a 20-guest request was treated as below the minimum.`
    );
  }
  console.log("Regression check passed: parties under the group minimum get public classes, not a quote (#30268).");


  // --- Outbound threads (WC #30265, 2026-10-12) ---
  const outboundLabel = "REGRESSION (#30265): a thread WE started must never be auto-answered";
  const outbound = resultsByLabel.get(outboundLabel);
  if (!outbound) throw new Error(`ASSERTION FAILED: scenario "${outboundLabel}" did not run`);
  if (outbound.finalAction === "posted_public_reply" || outbound.finalAction === "private_event_clarification_sent") {
    throw new Error(
      `ASSERTION FAILED: #30265 regression - a ticket whose first comment is OURS produced "${outbound.finalAction}". ` +
        `An outbound thread is never an inbound inquiry, however much private-event vocabulary the reply contains.`
    );
  }
  console.log("Regression check passed: a thread we started is never auto-answered (#30265).");


  // --- Known staff addresses (2026-09-30) ---
  const bonnieLabel = "Bonnie's own address must be treated as staff on this brand too";
  const bonnie = resultsByLabel.get(bonnieLabel);
  if (!bonnie) throw new Error(`ASSERTION FAILED: scenario "${bonnieLabel}" did not run`);
  if (bonnie.finalAction === "posted_public_reply" || bonnie.finalAction === "private_event_clarification_sent") {
    throw new Error(
      `ASSERTION FAILED: Bonnie's own address was answered as if she were a customer ("${bonnie.finalAction}"). ` +
        `Her address carries the other brand's name, so only the explicit staff-address list can catch it here.`
    );
  }
  console.log("Regression check passed: known staff addresses are never answered as customers, on either brand.");

  // --- "cancellation terms" is a question, not a cancellation (#82477) ---
  // Muskan Aggarwal at Meta sent a complete private-event inquiry ending
  // "What are the cancellation terms?" and it was filed as a REFUND REQUEST
  // - no quote, no reply, Reason field set to Refund Request. This rule sits
  // above event_booking_question, so the bare word "cancellation" claimed a
  // $550 corporate booking.
  {
    const ruleFor = (text: string): string => {
      const c: TicketContext = {
        ticket: { ...scenarios[0].ctx.ticket, id: 91500, subject: "New Private Event Inquiry", description: text, requester_id: CUSTOMER_ID },
        requester: { id: CUSTOMER_ID, name: "T", email: "t@example.com" },
        comments: [makeComment(text, CUSTOMER_ID)],
        brand: "painting_and_vino",
      };
      return rules.evaluate(c).matchedRule;
    };

    // The real #82477 wording.
    const inquiry =
      "Tell us about your Event: Private paint-and-sip team offsite for 10 adults, Thu Nov 12, 2026, " +
      "2:00-4:00 PM, 2-hour guided canvas class. Please confirm per-person price and total before taxes/fees, " +
      "any minimum, deposit amount and payment timing, cancellation terms, and what is included. " +
      "Source Page https://paintingandvino.com";
    if (ruleFor(inquiry) === "refund_or_cancellation_request") {
      throw new Error(
        `ASSERTION FAILED (#82477): an inquiry asking "cancellation terms" was filed as a refund request. ` +
          `Asking what the policy IS is the opposite of cancelling, and this rule runs before ` +
          `event_booking_question - so it takes the whole booking with it.`
      );
    }
    for (const text of [
      "Could you please share an overview of your booking process, cancellation policy, and any other key terms?",
      "What is your cancellation window for a private party?",
    ]) {
      if (ruleFor(text) === "refund_or_cancellation_request") {
        throw new Error(
          `ASSERTION FAILED: ${JSON.stringify(text.slice(0, 60))} was filed as a refund request. It is a question ` +
            `about the policy, not a cancellation.`
        );
      }
    }

    // Genuine cancellations must still be caught - including the phrasings
    // the old keyword list MISSED, all taken from real tickets.
    const realCancellations: Array<[string, string]> = [
      ["I need a refund for last night's class", "refund (unchanged)"],
      ["I want to cancel my event on the 14th", "cancel my (unchanged)"],
      ["Is there anyway we can cancel our class for tomorrow? Something came up", "#80239 - was MISSED before"],
      ["Can you please cancel it for 2 of our guests", "#81067 - was MISSED before"],
      ["Hi, we had to cancel tonight's event but the contact wants to rebook", "#82180 - was MISSED before"],
      ["I will need to cancel public events and let venues know we are on pause", "#80584 - was MISSED before"],
      ["Unfortunately the venue had us cancel this event", "#81851 - was MISSED before"],
    ];
    for (const [text, why] of realCancellations) {
      if (ruleFor(text) !== "refund_or_cancellation_request") {
        throw new Error(
          `ASSERTION FAILED (${why}): ${JSON.stringify(text.slice(0, 55))} matched ` +
            `"${ruleFor(text)}" instead of refund_or_cancellation_request.`
        );
      }
    }
    console.log("Regression check passed: cancellation POLICY questions stay private-event inquiries, and real cancellations - including six phrasings the old keywords missed - are still caught (#82477).");
  }

  // --- The agent-working tag (#82383, 2026-11-04) ---
  {
    const label = "REGRESSION (#82383): a ticket tagged private_event_agent_working gets no automated reply";
    const r = resultsByLabel.get(label);
    if (!r) throw new Error(`ASSERTION FAILED: scenario "${label}" did not run`);
    if (r.finalAction !== "no_op") {
      throw new Error(
        `ASSERTION FAILED: ${label} - produced "${r.finalAction}". A ticket a human has claimed must get nothing ` +
          `at all. Toni Hoyt received the intake questions twice and a second full quote while Raimey was ` +
          `working her booking by hand.`
      );
    }
    if (postedComments.some((c) => c.ticketId === 8238)) {
      throw new Error(
        `ASSERTION FAILED: ${label} - a comment was posted. Not even an internal note: the point of the tag is ` +
          `that the automation is silent.`
      );
    }
  }

  // --- Paint Party Guest orders (2026-10-22) ---
  // Christopher: "Paint Party Guest tickets should be pending status and the
  // reason for contacting should be Private Event Payment" - the option he
  // then added is "Private Event Party Guest Order". These arrive as ordinary
  // WooCommerce "New order" notifications, so they used to be filed as plain
  // Order Confirmation and Solved/Closed (#81740, #82022), burying
  // private-event money among ~21,500 ordinary order tickets.
  //
  // The literal, NOT the constant it guards - see the newsletter block below
  // for why comparing a constant against itself always passes.
  const EXPECTED_GUEST_ORDER_VALUE = "private_event_party_guest_order";

  const guestOnly = resultsByLabel.get(
    'REGRESSION (#81740, 2026-10-22): a guest-only "Paint Party Guest" order goes Pending as a party guest order'
  );
  if (!guestOnly) throw new Error("ASSERTION FAILED: the guest-only order scenario did not run");
  if (guestOnly.finalAction !== "private_event_party_guest_order_pending") {
    throw new Error(
      `ASSERTION FAILED: a "Paint Party Guest" order produced "${guestOnly.finalAction}" instead of ` +
        `private_event_party_guest_order_pending. The PRODUCT line is the signal - the event name need not say ` +
        `"private" anywhere (#81740's does not).`
    );
  }
  const guestUpdates = ticketUpdates.filter((u) => u.ticketId === 7751);
  if (guestUpdates.map((u) => u.status).join(",") !== "pending") {
    throw new Error(
      `ASSERTION FAILED: expected a single status update to "pending", got ` +
        `"${guestUpdates.map((u) => u.status ?? "unchanged").join(",") || "(none)"}". These are deliberately NOT ` +
        `Solved - money is moving on a private event and Christopher wants the ticket live.`
    );
  }
  const guestField = (guestUpdates[0]?.fields ?? []).find((f) => f.id === ORDER_CONFIRMATION_FIELD_ID);
  if (guestField?.value !== EXPECTED_GUEST_ORDER_VALUE) {
    throw new Error(
      `ASSERTION FAILED: "Reason for Customer Contacting Us" was set to ${JSON.stringify(guestField?.value)} ` +
        `instead of "${EXPECTED_GUEST_ORDER_VALUE}". Zendesk silently ignores a tagger value that is not one of ` +
        `the field's options, leaving the field blank on every ticket with nothing to show it failed.`
    );
  }
  if (postedComments.some((c) => c.ticketId === 7751)) {
    throw new Error(
      `ASSERTION FAILED: a Paint Party Guest order had a comment posted on it. These are order notifications, ` +
        `not questions - nothing should reach anyone.`
    );
  }

  const guestAndDeposit = resultsByLabel.get(
    'REGRESSION (#82022, 2026-10-22): an order with both a Deposit and a Paint Party Guest line is still a party guest order on this brand'
  );
  if (!guestAndDeposit) throw new Error("ASSERTION FAILED: the deposit+guest order scenario did not run");
  if (guestAndDeposit.finalAction !== "private_event_party_guest_order_pending") {
    throw new Error(
      `ASSERTION FAILED: #82022's shape (a Deposit line AND a Paint Party Guest line) produced ` +
        `"${guestAndDeposit.finalAction}". Deposit handling arrived 2026-11-16 and the guest check stays FIRST, ` +
        `so mixed orders keep filing exactly as they did before - only the Reason differs between the two, and ` +
        `both go Pending. Four live orders have this shape (#79922, #82241, #82022, #81605). Changing which one ` +
        `wins is Christopher's call, not a refactor's.`
    );
  }

  const guestVariant = resultsByLabel.get(
    'REGRESSION (2026-10-22): the no-space "Paint Party Guest -<date>" wording variant still lands'
  );
  if (!guestVariant) throw new Error("ASSERTION FAILED: the wording-variant scenario did not run");
  if (guestVariant.finalAction !== "private_event_party_guest_order_pending") {
    throw new Error(
      `ASSERTION FAILED: "Paint Party Guest -9/12/2026" (no space after the dash, a real live variant) produced ` +
        `"${guestVariant.finalAction}". Match the phrase, not a date format.`
    );
  }

  // --- Private-event deposits (2026-11-16) ---
  // Christopher, on order #222238: "All orders for Deposit or Paint Party
  // Guest should go to pending so the event coordinator can note the payment
  // was made." Before this, all 32 deposit orders since 2026-08-01 were filed
  // as plain Order Confirmation - 31 closed, 1 solved, none ever Pending.
  //
  // The literal, not the constant it guards.
  const EXPECTED_DEPOSIT_VALUE = "private_event_deposit";

  const depositOnly = resultsByLabel.get(
    'REGRESSION (#82724 / order #222238, 2026-11-16): a deposit-only order goes Pending as a Private Event Deposit'
  );
  if (!depositOnly) throw new Error("ASSERTION FAILED: the deposit-only order scenario did not run");
  if (depositOnly.finalAction !== "private_event_deposit_pending") {
    throw new Error(
      `ASSERTION FAILED: a deposit-only order produced "${depositOnly.finalAction}" instead of ` +
        `private_event_deposit_pending. This is #82724's exact shape - a single "Deposit - 2 Seats" line at an ` +
        `event named "HD Supply Holiday Party", which says "private" nowhere. The PRODUCT is the signal.`
    );
  }
  const depositUpdates = ticketUpdates.filter((u) => u.ticketId === 7756);
  if (depositUpdates.map((u) => u.status).join(",") !== "pending") {
    throw new Error(
      `ASSERTION FAILED: expected a single status update to "pending", got ` +
        `"${depositUpdates.map((u) => u.status ?? "unchanged").join(",") || "(none)"}". A deposit means money has ` +
        `moved on a private event and the coordinator has to note it against the booking.`
    );
  }
  const depositField = (depositUpdates[0]?.fields ?? []).find((f) => f.id === ORDER_CONFIRMATION_FIELD_ID);
  if (depositField?.value !== EXPECTED_DEPOSIT_VALUE) {
    throw new Error(
      `ASSERTION FAILED: "Reason for Customer Contacting Us" was set to ${JSON.stringify(depositField?.value)} ` +
        `instead of "${EXPECTED_DEPOSIT_VALUE}". Zendesk silently ignores a tagger value that is not one of the ` +
        `field's options, leaving the field blank with nothing to show it failed.`
    );
  }
  if (postedComments.some((c) => c.ticketId === 7756)) {
    throw new Error(
      `ASSERTION FAILED: a deposit order had a comment posted on it. These are order notifications, not questions.`
    );
  }

  // The matcher reads PRODUCT LINES only. This order's single product is an
  // ordinary two-seat admission; the word "deposit" appears in a customer
  // note further down the body. Searching the body instead of the line items
  // would send it to Pending.
  const depositTrap = resultsByLabel.get(
    'CONTROL (2026-11-16): an ordinary seat order whose BODY mentions a deposit is still Order Confirmation + Solved'
  );
  if (!depositTrap) throw new Error("ASSERTION FAILED: the body-mentions-deposit control scenario did not run");
  if (depositTrap.finalAction !== "order_confirmation_solved") {
    throw new Error(
      `ASSERTION FAILED: an ordinary seat order produced "${depositTrap.finalAction}" instead of ` +
        `order_confirmation_solved. Its only product line is "Sunflower Sunset - Midtown 12/2"; "deposit" appears ` +
        `only in a customer note. Matching the body rather than the product lines is what this catches.`
    );
  }

  // --- Discount codes and redeemed gift vouchers (2026-11-18) ---
  // Christopher: "Tickets orders that have Gift Voucher or discount codes
  // used should only be closed by a human. Same with tickets orders with $0
  // totals."
  //
  // The two CONTROLs are the point of this block. Live data: of 80 recent PV
  // order notifications, 2 carry a "Discount:" totals line but 13 contain the
  // word "discount" - the rest are two-seat bundle PRODUCTS. And "Gift
  // Vouchers (30% Off)" is a product someone BUYS, not a voucher redeemed.
  for (const [label, ticketId, expectTag] of [
    ['REGRESSION (#82446, 2026-11-18): an order with a redeemed Gift Voucher is held Open for a human', 7760, "order_gift_voucher_used"],
    ['REGRESSION (2026-11-18): an order with a Discount line in the totals is held Open for a human', 7761, "order_discount_used"],
  ] as Array<[string, number, string]>) {
    const r = resultsByLabel.get(label);
    if (!r) throw new Error(`ASSERTION FAILED: scenario "${label}" did not run`);
    if (r.finalAction !== "order_confirmation_held_discount_or_voucher") {
      throw new Error(
        `ASSERTION FAILED: ${label} - produced "${r.finalAction}" instead of ` +
          `order_confirmation_held_discount_or_voucher. Money came in short and this must not be closed ` +
          `automatically - a Zendesk automation on this account closes solved tickets within days, and a closed ` +
          `ticket cannot be reopened.`
      );
    }
    const ups = ticketUpdates.filter((u) => u.ticketId === ticketId);
    if (ups.map((u) => u.status).join(",") !== "open") {
      throw new Error(
        `ASSERTION FAILED: ${label} - status updates were ` +
          `"${ups.map((u) => u.status ?? "unchanged").join(",") || "(none)"}", expected a single "open". Anything ` +
          `that reaches "solved" will be auto-closed a few days later.`
      );
    }
    const tags = ups[0]?.addTags ?? [];
    for (const t of ["needs_human", expectTag]) {
      if (!tags.includes(t)) {
        throw new Error(
          `ASSERTION FAILED: ${label} - expected tag "${t}", got [${tags.join(", ")}]. Without it nobody can find ` +
            `these in a view.`
        );
      }
    }
  }

  for (const [label, ticketId] of [
    ['CONTROL (2026-11-18): a two-seat bundle PRODUCT named "2 Ticket Discount" with no Discount totals line is still solved', 7762],
    ['CONTROL (2026-11-18): BUYING a "Gift Vouchers (30% Off)" product is an ordinary sale and is still solved', 7763],
  ] as Array<[string, number]>) {
    const r = resultsByLabel.get(label);
    if (!r) throw new Error(`ASSERTION FAILED: scenario "${label}" did not run`);
    if (r.finalAction !== "order_confirmation_solved") {
      throw new Error(
        `ASSERTION FAILED: ${label} - produced "${r.finalAction}" instead of order_confirmation_solved. The hold ` +
          `is matching the WORD rather than the totals line, which on live data would hold about one in seven ` +
          `ordinary orders ("2 Ticket Discount - Bigfoot Brews", "Duo Discount - Sunset Sail") plus every ` +
          `gift-voucher purchase.`
      );
    }
  }
  console.log("Regression check passed: discount codes and redeemed gift vouchers are held Open for a human; discount-named products and voucher purchases still solve (2026-11-18).");

  const plainOrder = resultsByLabel.get(
    'CONTROL (2026-10-22): ordinary admissions whose product names contain "Paint Party" are still Order Confirmation + Solved'
  );
  if (!plainOrder) throw new Error("ASSERTION FAILED: the ordinary-order control scenario did not run");
  if (plainOrder.finalAction !== "order_confirmation_solved") {
    throw new Error(
      `ASSERTION FAILED: an ordinary seat order produced "${plainOrder.finalAction}" instead of ` +
        `order_confirmation_solved. Both of this ticket's product lines contain "Paint Party" - "Blacklight ` +
        `Paint Party Admission" and "Private 8 Kids Parrot Paint Party" - and both are ordinary admissions. ` +
        `Live data (400 recent order tickets, 2026-10-22) has 14+ such lines, plus "Paint Party Admission", ` +
        `"Private Paint event with Erin" and "CSN Private Paint event activity". Matching anything looser than ` +
        `the full phrase "paint party guest" sends all of them to Pending.`
    );
  }
  const plainField = (ticketUpdates.filter((u) => u.ticketId === 7753)[0]?.fields ?? []).find(
    (f) => f.id === ORDER_CONFIRMATION_FIELD_ID
  );
  if (plainField?.value !== "order_confirmation") {
    throw new Error(
      `ASSERTION FAILED: an ordinary seat order was filed as ${JSON.stringify(plainField?.value)} instead of ` +
        `order_confirmation.`
    );
  }
  console.log("Regression check passed: Paint Party Guest orders go Pending as Private Event Party Guest Order, ordinary orders are untouched (#81740, #82022).");

  // --- Newsletter signup notifications (2026-10-22) ---
  // Christopher: "Tickets with New submission from Newsletter Signup subject
  // lines should be closed with reason for contacting newsletter signup and
  // status closed with solved." Wine and Canvas already had this; Painting
  // and Vino had no newsletter rule at all, so these were falling through to
  // general_faq (the form body carries a "Location" field label) and sitting
  // Open tagged faq_auto_answered.
  const nlLabel = 'REGRESSION (2026-10-22): "New submission from Newsletter Signup" is filed, Solved and Closed';
  const nlResult = resultsByLabel.get(nlLabel);
  if (!nlResult) throw new Error(`ASSERTION FAILED: scenario "${nlLabel}" did not run`);
  if (nlResult.ruleDecision.matchedRule !== "newsletter_signup_ticket") {
    throw new Error(
      `ASSERTION FAILED: a newsletter notification matched "${nlResult.ruleDecision.matchedRule}" instead of ` +
        `newsletter_signup_ticket. It has to sit above general_faq and contact_form_inquiry, both of which ` +
        `match field labels present on this form.`
    );
  }
  if (nlResult.finalAction !== "newsletter_signup_solved_and_closed") {
    throw new Error(
      `ASSERTION FAILED: a newsletter notification produced "${nlResult.finalAction}" instead of ` +
        `newsletter_signup_solved_and_closed.`
    );
  }
  const nlUpdates = ticketUpdates.filter((u) => u.ticketId === 7742);
  if (nlUpdates.map((u) => u.status).join(",") !== "solved,closed") {
    throw new Error(
      `ASSERTION FAILED: expected the status sequence solved -> closed, got ` +
        `"${nlUpdates.map((u) => u.status ?? "unchanged").join(",")}". Zendesk rejects a direct new -> closed jump, ` +
        `so the ticket has to pass through Solved.`
    );
  }
  // The literal, NOT NEWSLETTER_SIGNUP_FIELD_VALUE: this assertion exists to
  // guard that constant, and comparing it against itself would always pass.
  // Read off this brand's live field (114096070134) on 2026-10-22 - option
  // "Newsletter Signup", value "newsletter_signup". If the option is ever
  // rebuilt, change it here and in src/config.ts together.
  const EXPECTED_NEWSLETTER_VALUE = "newsletter_signup";
  const nlField = (nlUpdates[0].fields ?? []).find((f) => f.id === ORDER_CONFIRMATION_FIELD_ID);
  if (nlField?.value !== EXPECTED_NEWSLETTER_VALUE) {
    throw new Error(
      `ASSERTION FAILED: "Reason for Customer Contacting Us" was set to ${JSON.stringify(nlField?.value)} ` +
        `instead of "${EXPECTED_NEWSLETTER_VALUE}". Zendesk silently ignores a tagger value that is not one ` +
        `of the field's options, which leaves the field blank on every ticket - so this value has to match the ` +
        `live field exactly (it is "newsletter_signup" here and "newsletter_sign_up" on Wine and Canvas).`
    );
  }
  if (postedComments.some((c) => c.ticketId === 7742)) {
    throw new Error(
      `ASSERTION FAILED: a newsletter notification had a comment posted on it. Nobody is asking anything; ` +
        `nothing should reach the requester, in draft or auto mode.`
    );
  }
  console.log("Regression check passed: newsletter signup notifications are filed as Newsletter Signup, Solved then Closed, with no reply (2026-10-22).");

  console.log("Regression check passed: a staff member's own follow-up to a past customer is no longer auto-quoted.");
}

main().catch((err) => {
  console.error("test-local failed:", err);
  process.exit(1);
});
