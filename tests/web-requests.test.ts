import { describe, expect, it } from "vitest";
import { applyAnswers } from "../src/intake/flow.js";
import { buildWebTaskCreateBody, createWebRequestTask } from "../src/intake/asana.js";
import {
  COMPLETION_DATE_GID,
  PRIORITY_FIELD_GID,
  PRIORITY_OPTION,
  PROJECT_GID,
  REQUESTER_NAME_GID,
  SECTION_GID,
  WEB_REQUESTS_PROJECT_GID,
  WEB_REQUESTS_SECTION,
} from "../src/intake/catalog.js";
import {
  handoffNote,
  isWebChangeRequest,
  planFiledWebReply,
  planWorkSteps,
  priorityFor,
  recordWebAnswer,
  webConfirmAllowed,
  webDescription,
  webLaneBoard,
  webTriageText,
} from "../src/intake/web-requests.js";
import { handleConfirmAction } from "../src/slack/handle.js";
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

describe("web requests", () => {
  it("routes simplified Web onto the web lane and leaves Marketing on the existing path", () => {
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

    const marketingTypes = [
      "Marketing Plan",
      "Reporting",
      "Offers",
      "Programming & Activations",
      "Copy Writing",
      "Listing Health",
      "Admin / Set Up",
      "Check Brief",
    ];
    for (const taskType of marketingTypes) {
      const state = simplified(`C:${taskType}`);
      const outcome = applyAnswers(state, {
        requestType: "Marketing",
        taskType,
        requestName: "Holiday offer",
        properties: ["SMP"],
        notes: "Swap the holiday offer on the site for guests this winter.",
      }, MONDAY);
      expect(state.draft.webLane).toBeUndefined();
      expect(state.draft.approver).not.toBe("Elizabeth Van Bergen");
      expect(isWebChangeRequest(state.draft)).toBe(false);
      if (taskType === "Offers") {
        expect(outcome.kind).toBe("hard_question");
        if (outcome.kind === "hard_question") {
          expect(outcome.notice).toBe("This is a new request, so it needs approval from <@U0B6N3RE23T>.");
        }
      }
    }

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
      taskType: "SEO",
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

  it("files on New Intake Board until the Web Requests project is configured", () => {
    const intake = webLaneBoard({});
    expect(intake.projectGid).toBe(PROJECT_GID);
    expect(intake.separateBoard).toBe(false);
    expect(intake.sectionGid("new")).toBe(SECTION_GID);
    expect(intake.sectionGid("needs_info")).toBe(SECTION_GID);
    expect(intake.moveToNewGid()).toBeUndefined();
    expect(intake.heldSections).toEqual({});

    const separate = webLaneBoard({ WEB_REQUESTS_PROJECT_GID: WEB_REQUESTS_PROJECT_GID });
    expect(separate.projectGid).toBe(WEB_REQUESTS_PROJECT_GID);
    expect(separate.sectionGid("needs_info")).toBe(WEB_REQUESTS_SECTION.needsInfo);
    expect(separate.sectionGid("new")).toBe(WEB_REQUESTS_SECTION.new);
    expect(separate.moveToNewGid()).toBe(WEB_REQUESTS_SECTION.new);
    expect(separate.heldSections.done).toBe(WEB_REQUESTS_SECTION.done);
    expect(separate.heldSections.inProgress).toBe(WEB_REQUESTS_SECTION.inProgress);
    expect(separate.heldSections.review).toBe(WEB_REQUESTS_SECTION.review);
  });

  it("builds an unassigned task and only lets Elizabeth confirm it", async () => {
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

  it("files a confirmed brief on New Intake Board with the needed-by date and no owner", async () => {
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
    const calls: Array<{ method: string; url: string; body?: { data?: Record<string, unknown> } }> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const parsed = init?.body && typeof init.body === "string"
        ? JSON.parse(init.body) as { data?: Record<string, unknown> }
        : undefined;
      calls.push({ method: init?.method ?? "GET", url, body: parsed });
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
    expect(filed.text).toContain("New Intake Board");
    expect(filed.text).not.toContain("Web Requests");
    expect(filed.text).toContain("https://app.asana.com/0/1/555");
    expect(filed.text).toMatch(/No owner is assigned/);
    expect(state.phase).toBe("submitted");
    const create = calls.find((call) => call.method === "POST" && call.url.endsWith("/tasks"));
    expect(create?.body?.data?.projects).toEqual([PROJECT_GID]);
    expect(create?.body?.data?.memberships).toEqual([{ project: PROJECT_GID, section: SECTION_GID }]);
    expect(create?.body?.data?.due_on).toBe("2026-12-15");
    const createdFields = create?.body?.data?.custom_fields as Record<string, unknown>;
    expect(createdFields[REQUESTER_NAME_GID]).toBe("Elena Ruiz");
    expect(createdFields[COMPLETION_DATE_GID]).toEqual({ date: "2026-12-15" });
    expect(createdFields).not.toHaveProperty("1217171671548482");
    expect(JSON.stringify(create?.body)).not.toMatch(/1220687406141031|assignee/);
    expect(webTriageText(state.draft, MONDAY)).toContain("I didn't set Priority");
  });
});
