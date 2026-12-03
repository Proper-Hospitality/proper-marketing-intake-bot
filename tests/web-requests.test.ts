import { describe, expect, it } from "vitest";
import { runIntakeTurn } from "../src/agent/run.js";
import { applyAnswers } from "../src/intake/flow.js";
import { buildWebTaskCreateBody, createWebRequestTask } from "../src/intake/asana.js";
import {
  PRIORITY_FIELD_GID,
  PRIORITY_OPTION,
  WEB_REQUESTS_PROJECT_GID,
  WEB_REQUESTS_SECTION,
} from "../src/intake/catalog.js";
import {
  conflictingPercents,
  handoffNote,
  ignoreWebAside,
  isWebChangeRequest,
  planFiledWebReply,
  planWorkSteps,
  priorityFor,
  recordWebAnswer,
  webApproverNote,
  webConfirmAllowed,
  webDescription,
  webTriageText,
} from "../src/intake/web-requests.js";
import { handleConfirmAction, handleIncomingMessage } from "../src/slack/handle.js";
import { submitConfirmedBrief } from "../src/slack/submit.js";
import { MemoryStore } from "../src/store/memory.js";
import { emptyConversation, type ConversationState } from "../src/store/types.js";
import type { BriefDraft } from "../src/intake/types.js";

const MONDAY = new Date("2026-11-23T16:00:00Z");

function simplified(key: string): ConversationState {
  const state = emptyConversation(key);
  state.intakeFlow = "simplified";
  return state;
}

function pageDraft(extra: Partial<BriefDraft> = {}): BriefDraft {
  return {
    intakeFlow: "simplified",
    webLane: true,
    requestType: "Web",
    taskType: "Page Edit",
    requestName: "Group rate",
    properties: ["SMP"],
    requesterName: "Elena Ruiz",
    requesterEmail: "elena@example.com",
    notes: "Update the group rate on the existing groups page for guests.",
    requestedCompletionDate: "2026-12-15",
    followUps: {
      URL: "https://example.com/groups",
      "Exact copy": "Headline Stay. Subhead Winter rates. Body Groups start at $199.",
      "What's changing": "The group rate changes to $199.",
      "Also notify": "none",
      "Promo or rate code": "none",
      "Banner or photo": "none",
      "Rules and restrictions": "none",
      "Go-live hold": "none",
      "Where it appears": "Groups page",
      "Public or private": "public",
    },
    ...extra,
  };
}

describe("web and marketing change requests", () => {
  it("routes simplified Web and Marketing change requests onto the Web Requests lane", () => {
    const bug = simplified("C:bug");
    const asked = applyAnswers(bug, {
      requestType: "Web",
      taskType: "Bug Fix",
      requestName: "Booking widget",
      properties: ["SMP"],
    }, MONDAY);
    expect(asked.kind).toBe("task_question");
    expect(bug.draft.webLane).toBe(true);
    expect(bug.draft.approver).toBe("Elizabeth Van Bergen");
    expect(isWebChangeRequest(bug.draft)).toBe(true);

    const laneTypes = [
      "Marketing Plan",
      "Reporting",
      "Offers",
      "Programming & Activations",
      "Copy Writing",
      "Listing Health",
      "Admin / Set Up",
    ];
    for (const taskType of laneTypes) {
      const state = simplified(`C:${taskType}`);
      const outcome = applyAnswers(state, {
        requestType: "Marketing",
        taskType,
        requestName: "Holiday offer",
        properties: ["SMP"],
        notes: "Swap the holiday offer on the site for guests this winter.",
      }, MONDAY);
      expect(state.draft.webLane).toBe(true);
      expect(state.draft.approver).toBe("Elizabeth Van Bergen");
      expect(isWebChangeRequest(state.draft)).toBe(true);
      expect(outcome.kind).not.toBe("hard_question");
      if (taskType === "Offers" && outcome.kind === "task_question") {
        expect(outcome.prompt).toMatch(/5 working days/);
        expect(outcome.prompt).not.toMatch(/DeeDee|Koral|brand manager/i);
      }
    }

    const check = simplified("C:check");
    const checkOutcome = applyAnswers(check, {
      requestType: "Marketing",
      taskType: "Check Brief",
      requestName: "Brief check",
      properties: ["SMP"],
      notes: "Please check this brief before it is sent to the team.",
    }, MONDAY);
    expect(check.draft.webLane).toBeUndefined();
    expect(check.draft.approver).not.toBe("Elizabeth Van Bergen");
    expect(isWebChangeRequest(check.draft)).toBe(false);
    expect(checkOutcome.kind).not.toBe("task_question");

    const email = simplified("C:email");
    const hard = applyAnswers(email, {
      requestType: "Creative",
      taskType: "Email",
      requestName: "Holiday note",
      properties: ["SMP"],
    }, MONDAY);
    expect(hard.kind).toBe("ask_novelty");
    expect(email.draft.webLane).toBeUndefined();

    const classic = emptyConversation("C:classic");
    classic.intakeFlow = "classic";
    const classicAsk = applyAnswers(classic, {
      requestType: "Web",
      taskType: "Page Edit",
      requestName: "Group rate",
      properties: ["SMP"],
    }, MONDAY);
    expect(classicAsk.kind).not.toBe("task_question");
    expect(classic.draft.webLane).toBeUndefined();

    const classicOffer = emptyConversation("C:classic-offer");
    classicOffer.intakeFlow = "classic";
    applyAnswers(classicOffer, {
      requestType: "Marketing",
      taskType: "Offers",
      requestName: "Holiday offer",
      properties: ["SMP"],
      notes: "Swap the holiday offer on the site for guests this winter.",
    }, MONDAY);
    expect(classicOffer.draft.webLane).toBeUndefined();
    expect(classicOffer.draft.approver).not.toBe("Elizabeth Van Bergen");
  });

  it("sets Priority High only when a named lead time is missed", () => {
    expect(priorityFor(pageDraft({ requestedCompletionDate: "2026-11-24" }), MONDAY)).toBe("High");
    expect(priorityFor(pageDraft({ requestedCompletionDate: "2026-12-15" }), MONDAY)).toBeUndefined();
    expect(priorityFor(pageDraft({ taskType: "Bug Fix", requestedCompletionDate: "2026-11-24" }), MONDAY)).toBeUndefined();
    expect(priorityFor(pageDraft({ taskType: "New Page", requestedCompletionDate: "2026-12-01" }), MONDAY)).toBe("High");

    const tight = simplified("C:tight");
    tight.draft = pageDraft({ requestedCompletionDate: "2026-11-24" });
    const triage = applyAnswers(tight, {}, MONDAY);
    expect(triage.kind).toBe("hard_ready");
    if (triage.kind === "hard_ready") {
      expect(triage.text).toContain("Priority is High");
      expect(triage.text).toContain("<@U0CBTQ82WHW>");
      expect(triage.text).not.toMatch(/I approve|assigned to/i);
    }
    expect(tight.draft.rushBlock).toBeUndefined();
    expect(tight.draft.webPriority).toBe("High");
    expect(tight.draft.workSteps).toEqual(["Web build", "Approval", "Publish"]);
    expect(tight.phase).toBe("awaiting_confirm");
  });

  it("rejects a Figma menu, an N/A copy answer, and a photo dismissed while the brief names one", () => {
    const menu = pageDraft({ taskType: "Menu Upload", followUps: {} });
    const figma = recordWebAnswer(menu, "web:menu", "https://www.figma.com/file/abc/menu", MONDAY);
    expect(figma.ok).toBe(false);
    if (!figma.ok) expect(figma.prompt).toMatch(/Figma/);
    expect(menu.followUps?.["Menu PDF"]).toBeUndefined();

    const copy = recordWebAnswer(pageDraft({ followUps: {} }), "web:copy", "N/A", MONDAY);
    expect(copy.ok).toBe(false);

    const photo = pageDraft();
    photo.notes = "Update the hero photo and the group rate on the groups page.";
    const none = recordWebAnswer(photo, "web:banner-or-photo", "none", MONDAY);
    expect(none.ok).toBe(false);
  });

  it("puts creative first and writes a two-line handoff without marking anything done", () => {
    const landing = pageDraft({
      taskType: "New Page",
      copyReady: false,
      designNeeded: true,
      followUps: {
        "Klaviyo affected": "yes",
        "Ad affected": "no",
        "Replaces another page": "yes",
      },
    });
    expect(planWorkSteps(landing)).toEqual([
      "Copy",
      "Design",
      "Klaviyo rate-code update",
      "Web build",
      "Approval",
      "Publish",
      "Restore the previous page",
    ]);

    const email = pageDraft({
      requestType: "Marketing",
      taskType: "Offers",
      notes: "Klaviyo newsletter for the holiday offer.",
      copyReady: false,
      designNeeded: true,
      followUps: {},
    });
    expect(planWorkSteps(email)).toEqual(["Copy", "Design", "Klaviyo build", "Approval", "Publish"]);

    const draft = pageDraft({
      workSteps: ["Copy", "Design", "Web build", "Approval", "Publish"],
      followUps: {
        ...pageDraft().followUps,
        "Promo or rate code": "Q4SALE",
        "Where it appears": "first on the offers page",
      },
    });
    const tooSoon = planFiledWebReply(draft, "the web build is done", MONDAY, true, "https://app.asana.com/0/1/9");
    expect(tooSoon.reply).toMatch(/Copy is still open/);
    expect(draft.workStepsDone).toBeUndefined();

    const missing = planFiledWebReply(draft, "copy is done", MONDAY, false);
    expect(missing.reply).toMatch(/isn't done until the link/);
    expect(draft.workStepsDone).toBeUndefined();

    const copy = planFiledWebReply(draft, "copy is done https://files.example.com/copy", MONDAY, true);
    expect(copy.reply.split("\n")).toHaveLength(2);
    expect(copy.reply).toMatch(/^Copy finished\./);
    expect(copy.reply).not.toMatch(/creative complete/);
    expect(copy.comment).toBe(copy.reply);
    expect(draft.workStepsDone).toEqual(["Copy"]);

    draft.workStepsDone = ["Copy", "Design"];
    const note = handoffNote(draft, "Design");
    expect(note.split("\n")).toHaveLength(2);
    expect(note).toMatch(/Creative complete, ready for page build/);
    expect(note).toMatch(/Q4SALE/);
    expect(note).toMatch(/Needed by 2026-12-15/);

    const closed = planFiledWebReply(draft, "please mark it done", MONDAY, false);
    expect(closed.reply).toMatch(/can't approve|can't mark it Done|mark it Done/i);
    expect(closed.comment).toBeUndefined();
  });

  it("builds an unassigned Web Requests task and only lets Elizabeth confirm it", async () => {
    const body = buildWebTaskCreateBody({
      name: "SMP, Group rate",
      notes: "Brief",
      projectGid: WEB_REQUESTS_PROJECT_GID,
      sectionGid: WEB_REQUESTS_SECTION.needsInfo,
      dueOn: "2026-11-24",
    });
    expect(body.data.projects).toEqual([WEB_REQUESTS_PROJECT_GID]);
    expect(body.data.memberships).toEqual([{ project: WEB_REQUESTS_PROJECT_GID, section: WEB_REQUESTS_SECTION.needsInfo }]);
    expect(body.data.due_on).toBe("2026-11-24");
    expect(body.data).not.toHaveProperty("assignee");
    expect(JSON.stringify(body)).not.toMatch(/assignee/);

    const calls: Array<{ method: string; url: string; body?: { data?: Record<string, unknown> } }> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const parsed = init?.body && typeof init.body === "string" ? JSON.parse(init.body) as { data?: Record<string, unknown> } : undefined;
      calls.push({ method: init?.method ?? "GET", url, body: parsed });
      if ((init?.method ?? "GET") === "GET") {
        return new Response(JSON.stringify({ data: { gid: "123", permalink_url: "https://app.asana.com/0/1/123" } }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: { gid: "123" } }), { status: 200 });
    }) as typeof fetch;

    const draft = pageDraft({ requestedCompletionDate: "2026-11-24", webPriority: "High", webSection: "new" });
    draft.workSteps = planWorkSteps(draft);
    await createWebRequestTask({
      name: "SMP, Group rate",
      notes: webDescription(draft),
      projectGid: WEB_REQUESTS_PROJECT_GID,
      sectionGid: WEB_REQUESTS_SECTION.new,
      dueOn: draft.requestedCompletionDate,
      requestType: "Web",
      taskType: "Page Edit",
      properties: ["SMP"],
      priorityGid: PRIORITY_OPTION.High,
      leadTimeComment: "Lead time is short. Priority is High.",
      token: "token",
      fetchImpl,
    });
    const create = calls.find((call) => call.method === "POST" && call.url.endsWith("/tasks"));
    expect(create?.body?.data?.projects).toEqual([WEB_REQUESTS_PROJECT_GID]);
    expect(JSON.stringify(create?.body)).not.toMatch(/assignee/);
    const fields = calls.filter((call) => call.method === "PUT").map((call) => call.body?.data?.custom_fields);
    expect(fields[0]).toEqual({ "1217171671548482": "1217171671548484" });
    expect(fields[2]).toEqual({ "1217171832439860": ["1217171490189061"] });
    expect(fields[3]).toEqual({ [PRIORITY_FIELD_GID]: PRIORITY_OPTION.High });
    expect(calls.some((call) => call.url.endsWith("/stories"))).toBe(true);
    expect(webDescription(draft)).toContain("Approver: Elizabeth Van Bergen");
    expect(webDescription(draft)).not.toMatch(/Owner:/);

    expect(webConfirmAllowed("U0CBTQ82WHW")).toBe(true);
    expect(webConfirmAllowed("USomeoneElse")).toBe(false);
    expect(webConfirmAllowed(undefined)).toBe(false);

    const store = new MemoryStore();
    const state = simplified("Cweb:1");
    state.channel = "Cweb";
    state.threadTs = "1";
    state.phase = "awaiting_confirm";
    state.confirmVersion = 1;
    state.draft = pageDraft({ webTriage: "shown" });
    await store.saveConversation(state);
    const posts: string[] = [];
    await handleConfirmAction({
      store,
      asanaToken: "token",
      slack: {
        async postMessage(args) { posts.push(args.text); return {}; },
        async updateMessage() { throw new Error("should not file"); },
        async userProfile() { return {}; },
        async threadReplies() { return []; },
      },
    }, {
      version: 1,
      channel: "Cweb",
      messageTs: "confirm-1",
      threadTs: "1",
      userId: "USomeoneElse",
    });
    expect(posts.join("\n")).toMatch(/didn't file it/);
    expect(posts.join("\n")).toContain("<@U0CBTQ82WHW>");
  });

  it("files a confirmed brief on Web Requests with the needed-by date and no owner", async () => {
    const store = new MemoryStore();
    const state = simplified("Cfile:1");
    state.phase = "awaiting_confirm";
    state.confirmVersion = 2;
    state.draft = pageDraft({
      requestedCompletionDate: "2026-12-15",
      webSection: "new",
      webTriage: "shown",
      workSteps: ["Web build", "Approval", "Publish"],
    });
    const calls: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if ((init?.method ?? "GET") === "GET" && String(url).includes("/tasks/")) {
        return new Response(JSON.stringify({
          data: { gid: "555", permalink_url: "https://app.asana.com/0/1/555" },
        }), { status: 200 });
      }
      if (String(url).includes("typeahead")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      return new Response(JSON.stringify({ data: { gid: "555" } }), { status: 200 });
    }) as typeof fetch;
    const filed = await submitConfirmedBrief({
      confirmed: true,
      version: 2,
      state,
      store,
      token: "token",
      fetchImpl,
    });
    expect(filed.text).toContain("Web Requests");
    expect(filed.text).toContain("https://app.asana.com/0/1/555");
    expect(filed.text).toMatch(/No owner is assigned/);
    expect(state.phase).toBe("submitted");
    expect(calls.some((call) => call.startsWith("POST") && call.endsWith("/tasks"))).toBe(true);
    expect(webTriageText(state.draft, MONDAY)).toContain("I didn't set Priority");
  });
});

const GATHERING_COPY = [
  "*Gathering Season*",
  "SAVOR THE SEASON IN MIAMI BEACH",
  "This holiday season, enjoy up to 30% off stays through the end of next year.",
  "*Includes:*",
  "• Up to 40% off your stay",
  "• Promo Code: Q5SALE",
  "*Rules &amp; Restrictions:* Applicable on stay of 2 nights or more. Cancel or modify your reservation by 4 PM (hotel time), at least 3 days before arrival, to avoid a one-night room and tax charge. Promotion is subject to blackout dates and availability. The promotion cannot be combined with any other offer or applied to existing bookings. Offer may be terminated at any time. Resort Fee applies.",
].join("\n");

describe("Elena's page-edit thread", () => {
  it("keeps headline, promo code, and rules from an earlier reply and does not ask for them again", async () => {
    const state = simplified("C:gathering");
    state.phase = "collecting";
    state.lastAskedId = "web:details";
    state.draft = {
      intakeFlow: "simplified",
      webLane: true,
      requestType: "Web",
      taskType: "Page Edit",
      properties: ["SMB"],
      requestName: "Group promo pricing edit on website",
      notes: "i want to edit the pricing of the group promo at smb website",
    };
    const first = await runIntakeTurn({
      state,
      userText: GATHERING_COPY,
      slackUser: { id: "U0AV97G7UE8", name: "Elena Ruiz", email: "elena@example.com" },
      llm: { async complete() { throw new Error("the model must not re-ask"); } },
      today: MONDAY,
    });
    expect(first.text).toMatch(/^I already have .+ from that copy\. What's the page link\?$/);
    expect(first.text).toMatch(/Gathering Season/);
    expect(first.text).toMatch(/Q5SALE/);
    expect(first.text).toMatch(/the rules/);
    expect(first.text).not.toMatch(/headline, subhead/);
    expect(state.draft.followUps?.["Promo or rate code"]).toBe("Q5SALE");
    expect(state.draft.followUps?.["Rules and restrictions"]).toMatch(/2 nights/);
    expect(state.draft.followUps?.["Exact copy"]).toMatch(/Gathering Season/);
    expect(state.draft.requestName).toBe("Gathering Season");
    expect(conflictingPercents(state.draft.followUps?.["Exact copy"] ?? "")).toEqual(["30", "40"]);

    const second = await runIntakeTurn({
      state,
      userText: "<https://shelborne.com/offers/gathering-season/|shelborne.com/offers/gathering-season>",
      slackUser: { id: "U0AV97G7UE8", name: "Elena Ruiz" },
      llm: { async complete() { throw new Error("the model must not re-ask"); } },
      today: MONDAY,
    });
    expect(second.text).toBe("What is changing? For example, the current price and the new price or discount.");
    expect(second.text).not.toMatch(/headline|promo code|Rules/i);
    expect(state.draft.followUps?.URL).toContain("shelborne.com/offers/gathering-season");
    expect(state.draft.requestName).toBe("Gathering Season");

    const discount = await runIntakeTurn({
      state,
      userText: "The discount changes from the old rate to 30% off.",
      slackUser: { id: "U0AV97G7UE8", name: "Elena Ruiz" },
      llm: { async complete() { throw new Error("the model must not re-ask"); } },
      today: MONDAY,
    });
    expect(discount.text).toMatch(/30% and 40%/);
  });

  it("reads a copy answer and skips the page, the price, and the date it already contains", async () => {
    const state = simplified("C:covered-copy");
    state.phase = "collecting";
    state.lastAskedId = "web:details";
    state.draft = {
      intakeFlow: "simplified",
      webLane: true,
      requestType: "Web",
      taskType: "Page Edit",
      properties: ["SMB"],
      requestName: "Group promo pricing",
      notes: "Please update this offer.",
    };
    const copy = [
      "*Winter Rate*",
      "https://shelborne.com/offers/winter-rate",
      "Up to 25% off stays. Promo Code: WINTER25",
      "Needed by December 15.",
    ].join("\n");
    const reply = await runIntakeTurn({
      state,
      userText: copy,
      slackUser: { id: "U1", name: "Elena Ruiz" },
      llm: { async complete() { throw new Error("the model must not re-ask"); } },
      today: MONDAY,
    });
    expect(reply.text).toMatch(/^I already have .+ from that copy\. /);
    expect(reply.text).toMatch(/the page/);
    expect(reply.text).toMatch(/25% off/);
    expect(reply.text).toMatch(/needed by 2026-12-15/);
    expect(reply.text).not.toMatch(/What's the page link\?/);
    expect(reply.text).not.toMatch(/What is changing\?/);
    expect(reply.text).not.toMatch(/When do you need this\?/);
    expect(state.draft.requestName).toBe("Winter Rate");
    expect(state.draft.followUps?.URL).toContain("shelborne.com/offers/winter-rate");
    expect(state.draft.followUps?.["What's changing"]).toBe("25% off");
    expect(state.draft.followUps?.["Promo or rate code"]).toBe("WINTER25");
    expect(state.draft.requestedCompletionDate).toBe("2026-12-15");
  });

  it("does not ask for rules again when they are in the copy, including Slack bold and bullets", async () => {
    const copies = [
      GATHERING_COPY,
      [
        "Gathering Season is on https://shelborne.com/offers/gathering-season",
        "• Valid on stays of 2 nights or more",
        "• Excludes holiday weekends",
        "• Fine print: resort fee applies and the offer is not combinable",
      ].join("\n"),
      "Book Gathering Season at https://shelborne.com/offers/gathering-season. Up to 20% off. Blackout dates apply and this offer is not combinable with other promotions.",
    ];
    for (const copy of copies) {
      const state = simplified(`C:rules:${copy.length}`);
      state.phase = "collecting";
      state.lastAskedId = "web:details";
      state.draft = {
        intakeFlow: "simplified",
        webLane: true,
        requestType: "Web",
        taskType: "Page Edit",
        properties: ["SMB"],
        requestName: "Group promo pricing",
        notes: "i want to edit the pricing of the group promo at smb website",
      };
      const said: string[] = [];
      let text = copy;
      for (let step = 0; step < 10; step += 1) {
        const reply = await runIntakeTurn({
          state,
          userText: text,
          slackUser: { id: "U1", name: "Elena Ruiz" },
          llm: { async complete() { throw new Error("the model must not re-ask"); } },
          today: MONDAY,
        });
        said.push(reply.text);
        expect(reply.text).not.toMatch(/rules or restrictions/i);
        if (reply.confirm) break;
        text = answerFor(reply.text);
      }
      expect(state.draft.followUps?.["Rules and restrictions"]).toMatch(/blackout|valid on|not combinable|2 nights|resort fee/i);
      expect(said.join("\n")).not.toMatch(/Any rules or restrictions/i);
    }
  });

function answerFor(prompt: string): string {
  if (/page link/i.test(prompt)) return "https://shelborne.com/offers/gathering-season";
  if (/what is changing/i.test(prompt)) return "new discount";
  if (/which number/i.test(prompt)) return "40%";
  if (/when do you need/i.test(prompt)) return "december 11th";
  if (/who else/i.test(prompt)) return "none";
  if (/banner or photo/i.test(prompt)) return "none";
  if (/hold on going live/i.test(prompt)) return "no";
  if (/public or a private/i.test(prompt)) return "public";
  if (/where does this sit/i.test(prompt)) return "under offers";
  return "none";
}

  it("counts an image upload with no text as the banner", async () => {
    const state = simplified("C:image");
    state.phase = "collecting";
    state.lastAskedId = "web:banner-or-photo";
    state.draft = pageDraft({
      followUps: {
        ...pageDraft().followUps,
        "What's changing": "The discount changes to 30% off.",
        "Discount to use": "30%",
      },
    });
    delete state.draft.followUps?.["Banner or photo"];
    const reply = await runIntakeTurn({
      state,
      userText: "",
      attachments: [{
        slackFileId: "F0CP4NS58BV",
        name: "shelborne-winter-savings-1536x1025.jpeg",
        mimetype: "image/jpeg",
      }],
      slackUser: { id: "U1", name: "Elena Ruiz" },
      llm: { async complete() { throw new Error("the model must not re-ask"); } },
      today: MONDAY,
    });
    expect(reply.text).not.toMatch(/I still need an answer/);
    expect(state.draft.followUps?.["Banner or photo"]).toContain("shelborne-winter-savings");
  });

  it("ignores a note that tags other people after the summary is posted", async () => {
    const state = simplified("C:aside");
    state.phase = "awaiting_confirm";
    state.draft = pageDraft({ webLane: true, webTriage: "shown" });
    const reply = await runIntakeTurn({
      state,
      userText: "<@U0CBTQ82WHW> <@U0ANYBQHGCR> <@U0CDJTV5T9C> Hey! Please find our new website workflow here.",
      slackUser: { id: "U0AV97G7UE8", name: "Elena Ruiz" },
      botUserId: "UBOT",
      llm: { async complete() { throw new Error("the bot must stay quiet"); } },
      today: MONDAY,
    });
    expect(reply.silent).toBe(true);
    expect(reply.text).toBe("");
    expect(ignoreWebAside({
      text: "<@UBOT> can you change the title?",
      webLane: true,
      phase: "awaiting_confirm",
      botUserId: "UBOT",
      pendingQuestion: false,
    })).toBe(false);
  });

  it("shows the brief in the summary and writes Elizabeth a thread link", () => {
    const draft = pageDraft({
      requestName: "Gathering Season",
      requestedCompletionDate: "2026-12-11",
      followUps: {
        URL: "https://shelborne.com/offers/gathering-season/",
        "What's changing": "The discount changes to 30% off.",
        "Exact copy": "Gathering Season. Up to 30% off.",
        "Promo or rate code": "Q5SALE",
        "Rules and restrictions": "Stay of 2 nights or more.",
        "Go-live hold": "none",
        "Banner or photo": "shelborne-winter-savings-1536x1025.jpeg",
        "Also notify": "none",
        "Where it appears": "Offers",
        "Public or private": "public",
        "Discount to use": "30%",
      },
      attachments: [{ name: "shelborne-winter-savings-1536x1025.jpeg", ref: "shelborne-winter-savings-1536x1025.jpeg" }],
    });
    const summary = webTriageText(draft, MONDAY);
    expect(summary).toContain("Gathering Season");
    expect(summary).toContain("shelborne.com/offers/gathering-season");
    expect(summary).toContain("30% off");
    expect(summary).toContain("Q5SALE");
    expect(summary).toContain("shelborne-winter-savings");
    expect(summary).toContain("2 nights");
    expect(summary).toContain("Needed by: 2026-12-11");
    expect(summary).toContain("Go-live hold: none");
    expect(summary).toContain("<@U0CBTQ82WHW>");
    const note = webApproverNote(draft, "https://slack.com/archives/C0CLGRR3Z28/p1796332007491579");
    expect(note).toContain("https://slack.com/archives/C0CLGRR3Z28/p1796332007491579");
    expect(note).toContain("aren't in the channel");
  });

  it("DMs Elizabeth when the summary is waiting for her", async () => {
    const store = new MemoryStore();
    const state = simplified("C0CLGRR3Z28:1796332007.491579");
    state.channel = "C0CLGRR3Z28";
    state.intakeFlow = "simplified";
    state.phase = "collecting";
    state.lastAskedId = "web:public-or-private";
    state.draft = pageDraft({
      requestName: "Gathering Season",
      requestedCompletionDate: "2026-12-11",
      followUps: {
        ...pageDraft().followUps,
        URL: "https://shelborne.com/offers/gathering-season/",
        "What's changing": "The discount changes to 30% off.",
        "Exact copy": "Gathering Season. Up to 30% off.",
        "Promo or rate code": "Q5SALE",
        "Discount to use": "30%",
        "Banner or photo": "shelborne-winter-savings.jpeg",
      },
    });
    delete state.draft.followUps?.["Public or private"];
    await store.saveConversation(state);
    const dms: string[] = [];
    await handleIncomingMessage({
      store,
      slack: {
        async postMessage() { return {}; },
        async updateMessage() {},
        async userProfile() { return { name: "Elena Ruiz", email: "elena@example.com" }; },
        async threadReplies() { return []; },
        async postDm(args) { dms.push(`${args.userId}\n${args.text}`); },
      },
      llm: { async complete() { throw new Error("the model must not re-ask"); } },
    }, {
      channel: "C0CLGRR3Z28",
      userId: "U0AV97G7UE8",
      text: "public",
      ts: "1796332197.882289",
      threadTs: "1796332007.491579",
      isDm: false,
      botUserId: "UBOT",
    });
    expect(dms).toHaveLength(1);
    expect(dms[0]).toContain("U0CBTQ82WHW");
    expect(dms[0]).toContain("slack.com/archives/C0CLGRR3Z28/");
  });
});
