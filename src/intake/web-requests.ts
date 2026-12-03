import {
  PRIORITY_OPTION,
  WEB_REQUESTS_SECTION,
  canonicalizeProperty,
  daysUntil,
  inferProperties,
} from "./catalog.js";
import { workingDaysUntil } from "./lead-time.js";
import { isFilled } from "./missing.js";
import { extractDueDate } from "./relative-date.js";
import { taskName } from "./task-name.js";
import type { BriefDraft } from "./types.js";
import { captureUrls } from "./urls.js";

/** Elizabeth Van Bergen confirms triage and approves every request in this lane. */
export const WEB_REQUESTS_APPROVER = {
  name: "Elizabeth Van Bergen",
  slackId: "U0CBTQ82WHW",
} as const;

const FIGMA = /figma\.com/i;
const LATER = /\b(later|tomorrow|will send|send (it|them|the pdf|the copy|the link) later|don'?t have (it|them|the pdf|the copy|the link) yet|not yet|still waiting)\b/i;
const NONE = /^(none|no|nope|nothing|n\/a|na|not needed)$/i;
const JUST_ME = /^(none|no|nope|just me|only me|nobody|no one)$/i;

const PAGE_TASKS = new Set(["New Page", "Page Edit"]);
const COPY_DESIGN_TASKS = new Set(["New Page", "Offers", "Copy Writing"]);

const PAGE_FIELDS = [
  "Promo or rate code",
  "Banner or photo",
  "Rules and restrictions",
  "Go-live hold",
  "Where it appears",
  "Public or private",
] as const;

const OFFER_FIELDS = [
  "Old offer",
  "Ad replacement",
  "Email codes change",
  "Offer copy and photo",
] as const;

const NAMED_LEAD_DAYS: Record<string, number> = {
  Happenings: 1,
  "Page Edit": 3,
  "Menu Upload": 1,
  "New Page": 10,
  Offers: 5,
};

export function webApproverSlackId(env: NodeJS.ProcessEnv = process.env): string {
  const set = env.WEB_REQUESTS_APPROVER_SLACK_ID?.trim();
  return set || WEB_REQUESTS_APPROVER.slackId;
}

export function webConfirmAllowed(userId: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(userId) && userId === webApproverSlackId(env);
}

export function webConfirmRefusal(env: NodeJS.ProcessEnv = process.env): string {
  return `Only <@${webApproverSlackId(env)}> can confirm this triage. I didn't file it, and I didn't approve it.`;
}

/**
 * Simplified Web requests, and the Marketing change-request types from the spec.
 * Check Brief, Creative, CRM & Paid, and Social stay on the existing paths.
 */
const WEB_LANE_MARKETING = new Set([
  "Marketing Plan",
  "Reporting",
  "Offers",
  "Programming & Activations",
  "Copy Writing",
  "Listing Health",
  "Admin / Set Up",
]);

export function isWebChangeRequest(draft: BriefDraft): boolean {
  if (draft.intakeFlow !== "simplified" && !draft.webLane) return false;
  if (draft.requestType === "Web") return true;
  return draft.requestType === "Marketing" && WEB_LANE_MARKETING.has(draft.taskType ?? "");
}

const MENTION = /<@([A-Z0-9]+)(?:\|[^>]+)?>/g;

export function mentionIds(text: string): string[] {
  return [...text.matchAll(MENTION)].map((match) => match[1]);
}

/**
 * After the summary is up, stay quiet unless they mention the bot or answer the open question.
 * A message that tags other people is for them, not a new brief answer.
 */
export function ignoreWebAside(input: {
  text: string;
  webLane?: boolean;
  phase: string;
  botUserId?: string;
  pendingQuestion: boolean;
}): boolean {
  if (!input.webLane || input.phase !== "awaiting_confirm") return false;
  const ids = mentionIds(input.text);
  const mentionsBot = Boolean(input.botUserId && ids.includes(input.botUserId));
  if (mentionsBot) return false;
  if (ids.some((id) => id !== input.botUserId)) return true;
  if (input.pendingQuestion) return false;
  return true;
}

export function conflictingPercents(text: string): string[] {
  const found = [...text.matchAll(/\b(\d{1,3})\s*%/g)].map((match) => match[1]);
  return [...new Set(found)];
}

export function absorbWebAnswers(draft: BriefDraft, texts: string[], today = new Date()): string[] {
  const covered: string[] = [];
  for (const text of texts) covered.push(...absorbOneWebAnswer(draft, text, today));
  rememberImageAnswer(draft);
  const before = draft.requestName;
  const title = offerTitle(draft);
  if (title && genericRequestName(before) && before !== title) {
    draft.requestName = title;
    covered.push(title);
  }
  if (covered.length >= 2 && texts.some((text) => looksLikePageCopy(text))) {
    draft.webCoveredNote = coveredCopyLine(covered);
  }
  return covered;
}

/** One line naming follow-ups the copy already answered. */
export function coveredCopyLine(phrases: string[]): string | undefined {
  const unique = [...new Set(phrases.map((phrase) => phrase.trim()).filter(Boolean))];
  const shown = unique.slice(0, 4);
  if (shown.length < 2) return undefined;
  if (shown.length === 2) return `I already have ${shown[0]} and ${shown[1]} from that copy.`;
  const head = shown.slice(0, -1).join(", ");
  return `I already have ${head}, and ${shown[shown.length - 1]} from that copy.`;
}

export function webApproverNote(draft: BriefDraft, threadUrl: string): string {
  return [
    `Please confirm ${taskName(draft)}.`,
    `The summary is in the thread: ${threadUrl}`,
    "I also tagged you there. This note is in case you aren't in the channel.",
  ].join("\n");
}

export interface WebAsk {
  id: string;
  prompt: string;
}

export function nextWebQuestion(draft: BriefDraft, today = new Date()): WebAsk | undefined {
  if (!draft.properties?.length) {
    return { id: "web:property", prompt: "Which hotel is this for? A code like SMP is fine." };
  }
  if (!isFilled(draft.requestName)) {
    return { id: "web:title", prompt: "What should we call this?" };
  }
  if (!detailsFilled(draft)) {
    return { id: "web:details", prompt: "What should change? Paste the exact text (copy) if you have it." };
  }
  if (isPage(draft)) {
    const url = fieldFilled(draft, "URL");
    const copy = copyFilled(draft);
    if (!url && !copy) {
      return { id: "web:url+copy", prompt: "What's the page link, and the exact headline, subhead, and body?" };
    }
    if (!url) return { id: "web:url", prompt: "What's the page link?" };
    if (!copy) {
      return { id: "web:copy", prompt: "What's the exact headline, subhead, and body? N/A isn't enough if the page text is changing." };
    }
  }
  if (needsChangeQuestion(draft) && !fieldFilled(draft, "What's changing")) {
    return {
      id: "web:change",
      prompt: "What is changing? For example, the current price and the new price or discount.",
    };
  }
  const clash = conflictingPercents(`${draft.followUps?.["Exact copy"] ?? ""}\n${draft.notes ?? ""}`);
  if (clash.length > 1 && !fieldFilled(draft, "Discount to use")) {
    return {
      id: "web:discount",
      prompt: `The copy says ${clash.map((n) => `${n}%`).join(" and ")}. Which number should we use?`,
    };
  }
  if (draft.taskType === "Menu Upload" && !menuPdfReady(draft)) {
    const saw = isFigmaLink(blob(draft));
    return {
      id: "web:menu",
      prompt: saw
        ? "Dev can't open a Figma link for a menu. Send a ready-to-upload PDF."
        : "Send a ready-to-upload PDF for this menu. One menu per file.",
    };
  }
  if (!draft.requestedCompletionDate && !deferred(draft, "Needed by")) {
    return { id: "web:date", prompt: datePrompt(draft) };
  }
  if (asksCopyDesign(draft)) {
    if (draft.copyReady === undefined && !deferred(draft, "Copy ready")) {
      return {
        id: "web:copyDesign",
        prompt: asksDesign(draft)
          ? "Is the text (copy) ready? Paste it, or say who is writing it. Do you need design help?"
          : "Is the text (copy) ready? Paste it, or say who is writing it.",
      };
    }
    if (asksDesign(draft) && draft.designNeeded === undefined && !deferred(draft, "Design needed")) {
      return { id: "web:design", prompt: "Do you need design help? If not, say no." };
    }
  }
  if (!fieldFilled(draft, "Also notify")) {
    return { id: "web:notify", prompt: "Who else should I notify? Say none if it's just you." };
  }
  if (isPage(draft)) {
    for (const label of PAGE_FIELDS) {
      if (!fieldFilled(draft, label)) return pageAsk(label);
    }
  }
  if (draft.taskType === "Offers") {
    for (const label of OFFER_FIELDS) {
      if (!fieldFilled(draft, label)) return offerAsk(label);
    }
  }
  if (asksExtras(draft)) {
    if (!fieldFilled(draft, "Klaviyo affected")) {
      return { id: "web:klaviyo", prompt: "Does this change a Klaviyo or booking-email rate code? Yes or no." };
    }
    if (!fieldFilled(draft, "Ad affected")) {
      return { id: "web:ad", prompt: "Does this change an ad? Yes or no." };
    }
    if (!fieldFilled(draft, "Replaces another page")) {
      return { id: "web:replaces", prompt: "Does this page replace another page for a while? Yes or no." };
    }
  }
  return undefined;
}

export function recordWebAnswer(
  draft: BriefDraft,
  askedId: string,
  userText: string,
  today = new Date(),
): { ok: true } | { ok: false; prompt: string } {
  const text = userText.trim();
  if (text.length < 1) return { ok: false, prompt: "I still need an answer for that." };
  if (draft.taskType === "Menu Upload" && isFigmaLink(text) && !hasPdf(text) && !menuPdfReady(draft)) {
    return { ok: false, prompt: "Dev can't open a Figma link for a menu. Send a ready-to-upload PDF." };
  }
  const ids = askedId.split("+").map((id) => id.replace(/^web:/, ""));
  if (ids.includes("url")) {
    const result = storeUrl(draft, text);
    return result ?? { ok: true };
  }
  for (const id of ids) {
    const rejected = storePart(draft, id, text, today);
    if (rejected) return rejected;
  }
  return { ok: true };
}

export function webLeadDays(draft: BriefDraft): number | undefined {
  const days: number[] = [];
  const named = NAMED_LEAD_DAYS[draft.taskType ?? ""];
  if (named) days.push(named);
  if (isEmailBuild(draft)) days.push(10);
  if (days.length === 0) return undefined;
  return Math.max(...days);
}

/** High only when a named lead time is missed. Types "set at triage" stay unset. */
export function priorityFor(draft: BriefDraft, today = new Date()): "High" | undefined {
  const need = webLeadDays(draft);
  if (!need || !draft.requestedCompletionDate) return undefined;
  const left = workingDaysUntil(draft.requestedCompletionDate, today);
  if (left < need) return "High";
  return undefined;
}

export function planWorkSteps(draft: BriefDraft): string[] {
  const steps: string[] = [];
  if (needsCopyStep(draft)) steps.push("Copy");
  if (needsDesignStep(draft)) steps.push("Design");
  if (answerYes(draft, "Klaviyo affected")) steps.push("Klaviyo rate-code update");
  if (answerYes(draft, "Ad affected")) steps.push("Ad update");
  if (draft.taskType === "Copy Writing") {
    if (!steps.includes("Copy")) steps.unshift("Copy");
  } else if (isEmailBuild(draft)) {
    steps.push("Klaviyo build");
  } else {
    steps.push("Web build");
  }
  steps.push("Approval");
  steps.push("Publish");
  if (answerYes(draft, "Replaces another page")) steps.push("Restore the previous page");
  return steps;
}

export function webSectionFor(draft: BriefDraft): "needs_info" | "new" {
  return (draft.webDeferred ?? []).length > 0 ? "needs_info" : "new";
}

export function webTriageText(draft: BriefDraft, today = new Date()): string {
  const priority = priorityFor(draft, today);
  const steps = draft.workSteps ?? planWorkSteps(draft);
  const lead = webLeadDays(draft);
  const lines = [
    taskName(draft),
    `${draft.requestType} → ${draft.taskType}.`,
  ];
  const page = draft.followUps?.URL;
  if (page) lines.push(`Page: ${page}`);
  const changing = draft.followUps?.["What's changing"];
  if (changing) lines.push(`Changing: ${clip(changing, 240)}`);
  const copy = draft.followUps?.["Exact copy"];
  if (copy) lines.push(`Copy: ${clip(copy, 700)}`);
  const promo = draft.followUps?.["Promo or rate code"];
  if (promo) lines.push(`Promo code: ${promo}`);
  const files = fileNames(draft);
  if (files.length > 0) lines.push(`Files: ${files.join(", ")}`);
  const rules = draft.followUps?.["Rules and restrictions"];
  if (rules) lines.push(`Rules: ${clip(rules, 400)}`);
  if (draft.requestedCompletionDate) lines.push(`Needed by: ${draft.requestedCompletionDate}`);
  const hold = draft.followUps?.["Go-live hold"];
  if (hold) lines.push(`Go-live hold: ${hold}`);
  const chosen = draft.followUps?.["Discount to use"];
  if (chosen) lines.push(`Use this number: ${chosen}`);
  if (priority === "High" && draft.requestedCompletionDate) {
    const past = daysUntil(draft.requestedCompletionDate, today) < 0;
    lines.push(past
      ? `Needed by ${draft.requestedCompletionDate}, which is already past, so Priority is High.`
      : `Needed by ${draft.requestedCompletionDate}. That's inside the ${lead} working-day lead time, so Priority is High.`);
  } else if (lead && draft.requestedCompletionDate) {
    lines.push(`Needed by ${draft.requestedCompletionDate}. That fits the ${lead} working-day lead time. I didn't set Priority.`);
  } else {
    lines.push("This lead time is set at triage. I didn't set Priority.");
  }
  lines.push(`Steps: ${steps.join(", ")}.`);
  if ((draft.webDeferred ?? []).length > 0) {
    lines.push("Some details are still coming, so this goes in Needs info until they're in.");
  }
  lines.push(`<@${webApproverSlackId()}> please confirm this triage. I won't file it or approve it until you do.`);
  return lines.join("\n");
}

export function webDescription(draft: BriefDraft, slackThread?: string): string {
  const followUps = draft.followUps ?? {};
  const lines = [
    `Requester: ${[draft.requesterName, draft.requesterEmail].filter(Boolean).join(", ") || "not named"}`,
    `Approver: ${WEB_REQUESTS_APPROVER.name}`,
    `Needed by: ${draft.requestedCompletionDate ?? "still needed"}`,
    draft.webPriority === "High" ? "Lead time is short. Priority is High." : "",
    "",
    "Brief:",
    draft.notes?.trim() || followUps.Details || "(no details yet)",
  ];
  for (const [label, value] of Object.entries(followUps)) {
    if (!value?.trim() || label === "Details") continue;
    lines.push(`${label}: ${value.trim()}`);
  }
  if ((draft.alsoNotify ?? []).length > 0) lines.push(`Also notify: ${draft.alsoNotify?.join(", ")}`);
  if ((draft.webDeferred ?? []).length > 0) {
    lines.push("", `Still needed: ${draft.webDeferred?.join(", ")}`);
  }
  lines.push("", "Work steps:");
  (draft.workSteps ?? planWorkSteps(draft)).forEach((step, index) => {
    const done = (draft.workStepsDone ?? []).includes(step) ? " (reported finished)" : "";
    lines.push(`${index + 1}. ${step}${done}`);
  });
  if (slackThread) lines.push("", `Slack: ${slackThread}`);
  return lines.filter((line) => line !== "").join("\n").replace(/\n{3,}/g, "\n\n");
}

export function webFiledText(draft: BriefDraft, url: string): string {
  const where = draft.webSection === "needs_info" ? "Needs info" : "New";
  const priority = draft.webPriority === "High" ? " Priority is High." : "";
  const steps = (draft.workSteps ?? []).join(", ");
  return [
    `Filed *${taskName(draft)}* on Web Requests, in ${where}.${priority}`,
    url,
    steps ? `Steps: ${steps}.` : "",
    `${WEB_REQUESTS_APPROVER.name} approves it. No owner is assigned. I didn't mark it done.`,
  ].filter(Boolean).join("\n");
}

export interface FiledWebPlan {
  reply: string;
  comment?: string;
  notes?: string;
  moveToSectionGid?: string;
  nextAskId?: string;
  nextAskPrompt?: string;
}

/** Slack follow-up after the task exists. Never marks the Asana task Done. */
export function planFiledWebReply(
  draft: BriefDraft,
  userText: string,
  today: Date,
  hasLink: boolean,
  taskUrl?: string,
): FiledWebPlan {
  const text = userText.trim();
  if (wantsBotToClose(text)) {
    return {
      reply: "I can't approve this or mark it Done. Elizabeth confirms it, and the Web team publishes it after that.",
    };
  }
  if (/\breview\b/i.test(text) && !hasLink && !isFilled(draft.followUps?.["Creative link"])) {
    return { reply: "I can't move this to Review without a deliverable link or an attachment." };
  }
  if (draft.taskType === "Menu Upload" && isFigmaLink(text) && !hasPdf(text) && !menuPdfReady(draft)) {
    return { reply: "Dev can't open a Figma link for a menu. Send a ready-to-upload PDF." };
  }
  const step = matchFinishedStep(draft, text);
  if (step) return planStepHandoff(draft, step, text, hasLink);
  if (absorbDeferred(draft, text, today)) return refreshAfterAnswer(draft, today, taskUrl);
  const pendingId = guessOpenId(draft);
  if (pendingId && text.length >= 2) {
    const recorded = recordWebAnswer(draft, pendingId, text, today);
    if (!recorded.ok) return { reply: recorded.prompt, nextAskId: pendingId, nextAskPrompt: recorded.prompt };
    return refreshAfterAnswer(draft, today, taskUrl);
  }
  return {
    reply: taskUrl
      ? `This is already on Web Requests.\n${taskUrl}`
      : "This is already on Web Requests.",
  };
}

export function handoffNote(draft: BriefDraft, step: string): string {
  const next = nextOpenStep(draft);
  const due = draft.requestedCompletionDate ?? "no date yet";
  const creativeLeft = openCreative(draft);
  const creativeJustCleared = (step === "Copy" || step === "Design") && !creativeLeft;
  const line1 = creativeJustCleared
    ? `${step} finished. Creative complete, ready for page build.`
    : `${step} finished.`;
  const context = handoffContext(draft);
  const nextBit = next ? `Next: ${next}.` : "Next: tell the requester it's live. I didn't mark the task Done.";
  const line2 = [nextBit, context, `Needed by ${due}.`].filter(Boolean).join(" ");
  return `${line1}\n${line2}`;
}

export function sectionGidFor(section: "needs_info" | "new"): string {
  return section === "needs_info" ? WEB_REQUESTS_SECTION.needsInfo : WEB_REQUESTS_SECTION.new;
}

export function priorityGidFor(draft: BriefDraft): string | undefined {
  return draft.webPriority === "High" ? PRIORITY_OPTION.High : undefined;
}

function planStepHandoff(draft: BriefDraft, step: string, text: string, hasLink: boolean): FiledWebPlan {
  const waiting = openCreative(draft);
  if (waiting && step !== "Copy" && step !== "Design") {
    return { reply: `${waiting} is still open, so the page build waits. Creative goes first.` };
  }
  const creative = step === "Copy" || step === "Design";
  if (creative && !hasLink && !isFilled(draft.followUps?.["Creative link"])) {
    return { reply: `${step} isn't done until the link or the file is on the task. Send it and I'll write the handoff.` };
  }
  const link = captureUrls(text)[0];
  if (link) setField(draft, "Creative link", link);
  if (!(draft.workStepsDone ?? []).includes(step)) {
    draft.workStepsDone = [...(draft.workStepsDone ?? []), step];
  }
  const note = handoffNote(draft, step);
  return { reply: note, comment: note };
}

function refreshAfterAnswer(draft: BriefDraft, today: Date, taskUrl?: string): FiledWebPlan {
  const next = nextWebQuestion(draft, today);
  const notes = webDescription(draft);
  if (!next && draft.webSection === "needs_info" && (draft.webDeferred ?? []).length === 0) {
    draft.webSection = "new";
    draft.workSteps = planWorkSteps(draft);
    const priority = priorityFor(draft, today);
    if (priority === "High") draft.webPriority = "High";
    return {
      reply: `The brief is complete, so I moved it to New.${taskUrl ? `\n${taskUrl}` : ""}`,
      notes: webDescription(draft),
      moveToSectionGid: WEB_REQUESTS_SECTION.new,
    };
  }
  if (next) {
    return { reply: next.prompt, notes, nextAskId: next.id, nextAskPrompt: next.prompt };
  }
  return {
    reply: taskUrl ? `Updated the Web Requests task.\n${taskUrl}` : "Updated the Web Requests task.",
    notes,
  };
}

function guessOpenId(draft: BriefDraft): string | undefined {
  return nextWebQuestion(draft)?.id;
}

function absorbDeferred(draft: BriefDraft, text: string, today: Date): boolean {
  const waiting = draft.webDeferred ?? [];
  if (waiting.length === 0 || LATER.test(text)) return false;
  let stored = false;
  const url = captureUrls(text).find((item) => !isFigmaLink(item));
  if (url && waiting.includes("URL")) {
    setField(draft, "URL", url);
    if (!draft.whereItGoesLive) draft.whereItGoesLive = url;
    stored = true;
  }
  if (waiting.includes("Needed by") && !draft.requestedCompletionDate) {
    const date = extractDueDate(text, today, { expectingDate: true });
    if (date) {
      draft.requestedCompletionDate = date.iso;
      undefer(draft, "Needed by");
      stored = true;
    }
  }
  if (waiting.includes("Exact copy") && acceptableCopy(text) && !isFigmaLink(text)) {
    setField(draft, "Exact copy", text);
    stored = true;
  }
  if (waiting.includes("Menu PDF") && hasPdf(text) && !isFigmaLink(text)) {
    setField(draft, "Menu PDF", text);
    stored = true;
  }
  return stored;
}

function matchFinishedStep(draft: BriefDraft, text: string): string | undefined {
  if (!/\b(done|finished|complete|completed|ready)\b/i.test(text)) return undefined;
  const patterns: Array<{ step: string; pattern: RegExp }> = [
    { step: "Klaviyo rate-code update", pattern: /\brate[- ]code\b/i },
    { step: "Klaviyo build", pattern: /\bklaviyo\b/i },
    { step: "Ad update", pattern: /\bad (update|is|was)\b/i },
    { step: "Restore the previous page", pattern: /\brestore\b/i },
    { step: "Web build", pattern: /\b(web build|page build|built the page|page is built)\b/i },
    { step: "Copy", pattern: /\bcopy\b/i },
    { step: "Design", pattern: /\bdesign\b/i },
    { step: "Approval", pattern: /\bapprov/i },
    { step: "Publish", pattern: /\b(publish|went live|set it live)\b/i },
  ];
  const planned = new Set(draft.workSteps ?? []);
  for (const item of patterns) {
    if (!planned.has(item.step) || (draft.workStepsDone ?? []).includes(item.step)) continue;
    if (item.pattern.test(text)) return item.step;
  }
  return undefined;
}

function wantsBotToClose(text: string): boolean {
  if (/\b(copy|design|web build|page build|klaviyo|approval|publish) (is |was )?(done|finished|complete)\b/i.test(text)) {
    return false;
  }
  return /\b(mark|set) (it|this|the task|the request)\b/i.test(text)
    || /\bmark (it |this |the task )?done\b/i.test(text)
    || /\b(i approve|approve (this|it|the request)|approved the request)\b/i.test(text);
}

function openCreative(draft: BriefDraft): string | undefined {
  return (draft.workSteps ?? []).find((step) =>
    (step === "Copy" || step === "Design") && !(draft.workStepsDone ?? []).includes(step),
  );
}

function nextOpenStep(draft: BriefDraft): string | undefined {
  return (draft.workSteps ?? []).find((step) => !(draft.workStepsDone ?? []).includes(step));
}

function handoffContext(draft: BriefDraft): string {
  const bits: string[] = [];
  const code = draft.followUps?.["Promo or rate code"];
  if (code && code !== "none") bits.push(`promo or rate code ${code}`);
  const place = draft.followUps?.["Where it appears"];
  if (place && place !== "none") bits.push(place);
  const hold = draft.followUps?.["Go-live hold"];
  if (hold && hold !== "none") bits.push(`hold: ${hold}`);
  const link = draft.followUps?.["Creative link"] || draft.followUps?.URL;
  if (link && !bits.includes(link)) bits.push(link);
  return bits.join(", ");
}

function storePart(
  draft: BriefDraft,
  id: string,
  text: string,
  today: Date,
): { ok: false; prompt: string } | undefined {
  if (id === "property") {
    let found = inferProperties(text);
    if (found.length === 0) found = inferProperties(text.toUpperCase());
    if (found.length === 0) {
      const one = canonicalizeProperty(text);
      if (one) found = [one];
    }
    if (found.length === 0) return { ok: false, prompt: "Which hotel is this for? A code like SMP is fine." };
    draft.properties = found;
    return undefined;
  }
  if (id === "title") {
    if (text.length < 2) return { ok: false, prompt: "What should we call this?" };
    draft.requestName = text.replace(/[.!]+$/, "");
    return undefined;
  }
  if (id === "details") {
    if (tryDefer(draft, "Details", text)) return undefined;
    if (!isFilled(text) || text.length < 12) {
      return { ok: false, prompt: "What should change? A short description is enough, and paste the exact text if you have it." };
    }
    setField(draft, "Details", text);
    if (!draft.notes) draft.notes = text;
    return undefined;
  }
  if (id === "url") return storeUrl(draft, text);
  if (id === "copy") return storeCopy(draft, text);
  if (id === "menu") return storeMenu(draft, text);
  if (id === "date") return storeDate(draft, text, today);
  if (id === "copyDesign") return storeCopyDesign(draft, text);
  if (id === "design") return storeDesign(draft, text);
  if (id === "notify") return storeNotify(draft, text);
  if (id === "change") {
    if (text.trim().length < 2) {
      return { ok: false, prompt: "What is changing? For example, the current price and the new price or discount." };
    }
    setField(draft, "What's changing", text.trim());
    return undefined;
  }
  if (id === "discount") {
    if (text.trim().length < 1) return { ok: false, prompt: "Which number should we use?" };
    setField(draft, "Discount to use", text.trim());
    return undefined;
  }
  if (id === "klaviyo" || id === "ad" || id === "replaces") return storeYesNo(draft, yesNoLabel(id), text);
  const label = fieldLabel(id);
  if (label) return storeBriefField(draft, label, text);
  return undefined;
}

function storeUrl(draft: BriefDraft, text: string): { ok: false; prompt: string } | undefined {
  if (tryDefer(draft, "URL", text)) return undefined;
  const urls = captureUrls(text);
  const site = urls.find((item) => !isFigmaLink(item));
  const rest = text
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^(and|also)\s+/i, "")
    .trim();
  if (rest.length >= 12 && !copyFilled(draft)) storeCopy(draft, rest);
  if (!site) {
    if (urls.some((item) => isFigmaLink(item))) {
      return { ok: false, prompt: "I need the page URL on the site. A Figma link isn't the page." };
    }
    return { ok: false, prompt: "What's the page link?" };
  }
  setField(draft, "URL", site);
  if (!draft.whereItGoesLive) draft.whereItGoesLive = site;
  return undefined;
}

function storeCopy(draft: BriefDraft, text: string): { ok: false; prompt: string } | undefined {
  if (tryDefer(draft, "Exact copy", text)) {
    draft.copyReady = false;
    return undefined;
  }
  if (!acceptableCopy(text)) {
    return { ok: false, prompt: "I still need the exact headline, subhead, and body. N/A doesn't show that nothing is needed." };
  }
  setField(draft, "Exact copy", text.replace(/^(and|also)\s+/i, "").trim());
  if (draft.copyReady === undefined) draft.copyReady = true;
  return undefined;
}

function storeMenu(draft: BriefDraft, text: string): { ok: false; prompt: string } | undefined {
  if (isFigmaLink(text) && !hasPdf(text)) {
    return { ok: false, prompt: "Dev can't open a Figma link for a menu. Send a ready-to-upload PDF." };
  }
  if (tryDefer(draft, "Menu PDF", text)) return undefined;
  if (!hasPdf(text) && !menuPdfReady(draft)) {
    return { ok: false, prompt: "Send a ready-to-upload PDF. One menu per file." };
  }
  setField(draft, "Menu PDF", text);
  return undefined;
}

function storeDate(draft: BriefDraft, text: string, today: Date): { ok: false; prompt: string } | undefined {
  if (tryDefer(draft, "Needed by", text)) return undefined;
  const resolved = extractDueDate(text, today, { expectingDate: true });
  if (!resolved) return { ok: false, prompt: "I need a real date, like Dec 15." };
  draft.requestedCompletionDate = resolved.iso;
  undefer(draft, "Needed by");
  return undefined;
}

function storeCopyDesign(draft: BriefDraft, text: string): { ok: false; prompt: string } | undefined {
  if (tryDefer(draft, "Copy ready", text)) {
    draft.copyReady = false;
    return undefined;
  }
  const notReady = /\b(not ready|isn't ready|isnt ready|still writing|no copy yet)\b/i.test(text);
  const ready = /\b(copy is ready|copy's ready|already written)\b/i.test(text) || (!notReady && acceptableCopy(text));
  if (notReady) draft.copyReady = false;
  else if (ready) {
    draft.copyReady = true;
    if (acceptableCopy(text) && !copyFilled(draft)) setField(draft, "Exact copy", text);
  }
  const design = readDesign(text);
  if (design !== undefined) draft.designNeeded = design;
  if (draft.copyReady === undefined) {
    return { ok: false, prompt: "Is the text (copy) ready? Paste it, or say who is writing it." };
  }
  undefer(draft, "Copy ready");
  return undefined;
}

function storeDesign(draft: BriefDraft, text: string): { ok: false; prompt: string } | undefined {
  if (tryDefer(draft, "Design needed", text)) return undefined;
  const design = readDesign(text);
  if (design === undefined) return { ok: false, prompt: "Do you need design help? Yes or no." };
  draft.designNeeded = design;
  undefer(draft, "Design needed");
  return undefined;
}

function storeNotify(draft: BriefDraft, text: string): { ok: false; prompt: string } | undefined {
  if (JUST_ME.test(text.replace(/[.!]+$/, ""))) {
    draft.alsoNotify = [];
    setField(draft, "Also notify", "none");
    return undefined;
  }
  const names = text.split(/,|\band\b/i).map((part) => part.trim()).filter((part) => part.length > 1);
  if (names.length === 0) return { ok: false, prompt: "Who else should I notify? Say none if it's just you." };
  draft.alsoNotify = names;
  setField(draft, "Also notify", text);
  return undefined;
}

function storeYesNo(draft: BriefDraft, label: string, text: string): { ok: false; prompt: string } | undefined {
  const answer = readYesNo(text);
  if (!answer) return { ok: false, prompt: `${label}? Yes or no.` };
  setField(draft, label, answer);
  return undefined;
}

function storeBriefField(draft: BriefDraft, label: string, text: string): { ok: false; prompt: string } | undefined {
  if (tryDefer(draft, label, text)) return undefined;
  const clean = text.replace(/[.!]+$/, "").trim();
  if (label === "Public or private" && !/\b(public|private|noindex)\b/i.test(clean)) {
    return { ok: false, prompt: "Is the page public, or a private noindex page?" };
  }
  if (label === "Where it appears" && (NONE.test(clean) || clean.length < 3)) {
    return { ok: false, prompt: "Where does this sit on the site?" };
  }
  if (NONE.test(clean) && contradictsNone(draft, label)) {
    return { ok: false, prompt: noneRejected(label) };
  }
  if (!isFilled(text) && !NONE.test(text.replace(/[.!]+$/, ""))) {
    return { ok: false, prompt: promptFor(label) };
  }
  setField(draft, label, text.replace(/[.!]+$/, ""));
  return undefined;
}

function contradictsNone(draft: BriefDraft, label: string): boolean {
  const text = blob(draft);
  if (label === "Banner or photo") return /\b(banner|photo|image|hero|picture)\b/i.test(text);
  if (label === "Promo or rate code") return /\b(promo|rate code|discount code)\b/i.test(text);
  if (label === "Rules and restrictions") return /\b(rules|restrictions|terms)\b/i.test(text);
  if (label === "Offer copy and photo") return true;
  return false;
}

function noneRejected(label: string): string {
  if (label === "Banner or photo") return "The details mention a photo or banner, so none isn't enough. Which file should we use?";
  if (label === "Promo or rate code") return "The details mention a code, so I need the exact one.";
  if (label === "Rules and restrictions") return "The details mention rules, so paste those. Don't send N/A.";
  if (label === "Offer copy and photo") return "I still need the offer text, the rules, and a photo. N/A isn't enough.";
  return `I still need ${label}.`;
}

function pageAsk(label: string): WebAsk {
  const prompts: Record<string, string> = {
    "Promo or rate code": "Any promo or rate code? Say none if there isn't one.",
    "Banner or photo": "Which banner or photo should we use? Name the file, or say none.",
    "Rules and restrictions": "Any rules or restrictions? Say none if not.",
    "Go-live hold": "Any hold on going live, like cannot go live until a date? Say none if not.",
    "Where it appears": "Where does this sit on the site?",
    "Public or private": "Is the page public, or a private noindex page?",
  };
  return { id: `web:${fieldId(label)}`, prompt: prompts[label] ?? promptFor(label) };
}

function offerAsk(label: string): WebAsk {
  const prompts: Record<string, string> = {
    "Old offer": "What happens to the old offer, and on what date? Hide it, or turn it off.",
    "Ad replacement": "What replaces it in ads, and does an evergreen campaign use it?",
    "Email codes change": "Do rate or promo codes in booking emails change? Yes or no, and which codes.",
    "Offer copy and photo": "Send the offer text (copy), the rules, and a photo.",
  };
  return { id: `web:${fieldId(label)}`, prompt: prompts[label] ?? promptFor(label) };
}

function promptFor(label: string): string {
  return `What should I put for ${label}?`;
}

function fieldLabel(id: string): string | undefined {
  const labels = [...PAGE_FIELDS, ...OFFER_FIELDS];
  return labels.find((label) => fieldId(label) === id);
}

function fieldId(label: string): string {
  return label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function yesNoLabel(id: string): string {
  if (id === "klaviyo") return "Klaviyo affected";
  if (id === "ad") return "Ad affected";
  return "Replaces another page";
}

function readYesNo(text: string): "yes" | "no" | undefined {
  const clean = text.trim().replace(/[.!]+$/, "");
  if (/^(no|nope|nah|none)$/i.test(clean)) return "no";
  if (/^(yes|yep|yeah)$/i.test(clean)) return "yes";
  if (/\bno\b/i.test(clean) && !/\byes\b/i.test(clean)) return "no";
  if (/\byes\b/i.test(clean) && !/\bno\b/i.test(clean)) return "yes";
  return undefined;
}

function readDesign(text: string): boolean | undefined {
  if (/\b(no design|don't need design|do not need design|no new design|design\W{0,8}no)\b/i.test(text)) return false;
  if (/\b(need design|needs design|design help|design is needed|yes[, ]+design)\b/i.test(text)) return true;
  if (/^no[.!]?$/i.test(text.trim())) return false;
  if (/^yes[.!]?$/i.test(text.trim())) return true;
  return undefined;
}

function tryDefer(draft: BriefDraft, key: string, text: string): boolean {
  if (!LATER.test(text)) return false;
  setField(draft, key, `Still needed: ${text}`);
  if (!(draft.webDeferred ?? []).includes(key)) draft.webDeferred = [...(draft.webDeferred ?? []), key];
  return true;
}

function undefer(draft: BriefDraft, key: string): void {
  draft.webDeferred = (draft.webDeferred ?? []).filter((item) => item !== key);
}

function deferred(draft: BriefDraft, key: string): boolean {
  return (draft.webDeferred ?? []).includes(key);
}

function setField(draft: BriefDraft, key: string, value: string): void {
  draft.followUps = { ...(draft.followUps ?? {}), [key]: value };
  undefer(draft, key);
}

function fieldFilled(draft: BriefDraft, key: string): boolean {
  if (deferred(draft, key)) return true;
  return isFilled(draft.followUps?.[key]);
}

function detailsFilled(draft: BriefDraft): boolean {
  if (deferred(draft, "Details")) return true;
  const details = draft.followUps?.Details;
  if (isFilled(details) && (details?.trim().length ?? 0) >= 12) return true;
  return isFilled(draft.notes) && (draft.notes?.trim().length ?? 0) >= 12;
}

function copyFilled(draft: BriefDraft): boolean {
  if (deferred(draft, "Exact copy")) return true;
  return acceptableCopy(draft.followUps?.["Exact copy"] ?? "");
}

function acceptableCopy(text: string): boolean {
  const clean = text.trim();
  if (!clean || NONE.test(clean.replace(/[.!]+$/, ""))) return false;
  if (!isFilled(clean)) return false;
  return clean.length >= 12;
}

function isPage(draft: BriefDraft): boolean {
  return PAGE_TASKS.has(draft.taskType ?? "") || /landing page/i.test(blob(draft));
}

function asksCopyDesign(draft: BriefDraft): boolean {
  return COPY_DESIGN_TASKS.has(draft.taskType ?? "") || isEmailBuild(draft) || /landing page/i.test(blob(draft));
}

function asksDesign(draft: BriefDraft): boolean {
  return draft.taskType === "New Page" || draft.taskType === "Offers" || isEmailBuild(draft) || /landing page/i.test(blob(draft));
}

function asksExtras(draft: BriefDraft): boolean {
  return draft.taskType === "Offers" || draft.taskType === "New Page" || /landing page/i.test(blob(draft));
}

function needsCopyStep(draft: BriefDraft): boolean {
  if (draft.taskType === "Copy Writing" || draft.taskType === "Offers") return draft.copyReady !== true;
  if (draft.copyReady === false) return true;
  if ((draft.taskType === "New Page" || isEmailBuild(draft)) && draft.copyReady !== true) return true;
  return false;
}

function needsDesignStep(draft: BriefDraft): boolean {
  if (draft.designNeeded === true) return true;
  if (draft.designNeeded === false) return false;
  return draft.taskType === "New Page" || isEmailBuild(draft);
}

function answerYes(draft: BriefDraft, key: string): boolean {
  return /^yes\b/i.test(draft.followUps?.[key] ?? "");
}

function isEmailBuild(draft: BriefDraft): boolean {
  if (draft.requestType === "Web" && (draft.taskType === "Page Edit" || draft.taskType === "New Page" || draft.taskType === "Menu Upload")) {
    return false;
  }
  return /\b(klaviyo|email campaign|newsletter)\b/i.test(`${draft.requestName ?? ""} ${draft.notes ?? ""} ${draft.taskType ?? ""}`);
}

function datePrompt(draft: BriefDraft): string {
  const days = webLeadDays(draft);
  if (!days) return "When do you need this?";
  const unit = days === 1 ? "working day" : "working days";
  return `When do you need this? ${draft.taskType === "Offers" && isEmailBuild(draft) ? "Email and Klaviyo work" : draft.taskType} usually takes about ${days} ${unit}.`;
}

function menuPdfReady(draft: BriefDraft): boolean {
  if (deferred(draft, "Menu PDF")) return true;
  if (hasPdf(draft.followUps?.["Menu PDF"] ?? "") && !isFigmaLink(draft.followUps?.["Menu PDF"] ?? "")) return true;
  return (draft.attachments ?? []).some((file) => {
    const ref = `${file.ref ?? ""} ${file.name ?? ""} ${file.fileName ?? ""} ${file.permalink ?? ""}`;
    if (isFigmaLink(ref)) return false;
    return file.uploadReady === true || file.mimetype === "application/pdf" || hasPdf(ref);
  });
}

export function isFigmaLink(text: string): boolean {
  return FIGMA.test(text);
}

function hasPdf(text: string): boolean {
  return /\.pdf(\b|$|\?)/i.test(text) || /\bpdf\b/i.test(text);
}

function blob(draft: BriefDraft): string {
  return [draft.requestName, draft.notes, draft.taskType, draft.followUps?.Details, draft.followUps?.["Exact copy"]]
    .filter(Boolean)
    .join(" ");
}

function needsChangeQuestion(draft: BriefDraft): boolean {
  if (draft.taskType === "New Page") return false;
  if (draft.taskType === "Page Edit") return true;
  return draft.requestType === "Web" && /\b(edit|update|change|swap)\b/i.test(blob(draft));
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function fileNames(draft: BriefDraft): string[] {
  return (draft.attachments ?? [])
    .map((file) => file.name || file.fileName || file.ref)
    .filter((name): name is string => typeof name === "string" && !/^https?:\/\//i.test(name));
}

function absorbOneWebAnswer(draft: BriefDraft, text: string, today: Date): string[] {
  const covered: string[] = [];
  const plain = plainCopy(text);
  const urls = captureUrls(text).filter((url) => !isFigmaLink(url));
  if (urls[0] && !fieldFilled(draft, "URL")) {
    setField(draft, "URL", urls[0]);
    if (!draft.whereItGoesLive) draft.whereItGoesLive = urls[0];
    covered.push("the page");
  }
  if (urls[0] && !fieldFilled(draft, "Where it appears") && /\/offers\//i.test(urls[0])) {
    setField(draft, "Where it appears", "Offers");
  }
  const place = plain.match(/\b(?:under|on|in)\s+(?:the\s+)?(offers?|happenings|homepage|home page)(?:\s+page)?\b/i);
  if (place && !fieldFilled(draft, "Where it appears") && place[1].length > 3) {
    setField(draft, "Where it appears", place[1].replace(/\b\w/g, (letter) => letter.toUpperCase()));
  }
  const promo = plain.match(/\b(?:promo(?:tion)?|rate)\s*code\s*[:\-]?\s*([A-Za-z0-9][A-Za-z0-9-]{1,20})/i);
  if (promo && !fieldFilled(draft, "Promo or rate code")) {
    const code = promo[1].toUpperCase();
    setField(draft, "Promo or rate code", code);
    covered.push(`promo code ${code}`);
  }
  const rules = extractRules(plain);
  if (rules && !fieldFilled(draft, "Rules and restrictions")) {
    setField(draft, "Rules and restrictions", rules);
    covered.push("the rules");
  }
  if (!copyFilled(draft) && looksLikePageCopy(plain)) {
    setField(draft, "Exact copy", text.trim());
    if (draft.copyReady === undefined) draft.copyReady = true;
  }
  const percents = conflictingPercents(plain);
  if (percents.length === 1 && !fieldFilled(draft, "What's changing")) {
    setField(draft, "What's changing", `${percents[0]}% off`);
    covered.push(`${percents[0]}% off`);
  }
  const money = plain.match(/\$\s?\d+(?:,\d{3})*(?:\.\d{2})?/);
  if (money && percents.length === 0 && !fieldFilled(draft, "What's changing")) {
    const amount = money[0].replace(/\s+/g, "");
    setField(draft, "What's changing", amount);
    covered.push(amount);
  }
  const change = extractChange(plain);
  if (change && !fieldFilled(draft, "What's changing")) setField(draft, "What's changing", change);
  const priceAside = priceBesideUrl(plain, urls[0]);
  if (priceAside && !fieldFilled(draft, "What's changing")) setField(draft, "What's changing", priceAside);
  const needed = plain.match(/\b(?:needed by|need this by|due(?: date)?(?: is| on|:)?)\s+([A-Za-z0-9, ]{3,40})/i);
  if (needed && !draft.requestedCompletionDate) {
    const resolved = extractDueDate(needed[1], today, { expectingDate: true });
    if (resolved) {
      draft.requestedCompletionDate = resolved.iso;
      covered.push(`needed by ${resolved.iso}`);
    }
  }
  const hold = plain.match(/\b(?:cannot|can't|do not|don't) go live until\s+([^.]+)/i);
  if (hold && !fieldFilled(draft, "Go-live hold")) {
    setField(draft, "Go-live hold", hold[1].replace(/\s+/g, " ").trim());
    covered.push("the go-live hold");
  }
  const only = plain.trim().replace(/[.!]+$/, "");
  if (!fieldFilled(draft, "Public or private") && /^(public|private|noindex)$/i.test(only)) {
    setField(draft, "Public or private", /private|noindex/i.test(only) ? "private" : "public");
  } else if (!fieldFilled(draft, "Public or private") && /\b(?:noindex|private page|page is private)\b/i.test(plain)) {
    setField(draft, "Public or private", "private");
  } else if (!fieldFilled(draft, "Public or private") && /\b(?:public page|page is public)\b/i.test(plain)) {
    setField(draft, "Public or private", "public");
  }
  const under = only.match(/^under\s+(.{2,40})$/i);
  if (under && !fieldFilled(draft, "Where it appears")) setField(draft, "Where it appears", under[1].trim());
  return covered;
}

/** Slack stores & as &amp; and wraps labels in *bold*. Match on the readable text. */
function plainCopy(text: string): string {
  return text
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\*([^*\n]+)\*/g, "$1");
}

const RULE_HEADING = /\b(?:rules?(?:\s*(?:&|and)\s*restrictions?)?|restrictions?|terms(?:\s*(?:&|and)\s*conditions)?|fine print)\s*[:\-–—]\s*([\s\S]+)/i;
const RULE_CUE = /\b(?:blackout|not combinable|cannot be combined|can't be combined|can ?not be combined|excludes?|exclusions?|fine print|subject to|valid (?:on|for|through)|restrictions?|terms and conditions|resort fee applies)\b/i;

function extractRules(plain: string): string | undefined {
  const headed = plain.match(RULE_HEADING);
  if (headed?.[1]) {
    const body = squash(headed[1]);
    if (body.length >= 8 && !/^(none|no|n\/a|no restrictions)$/i.test(body)) return body;
  }
  const lines = plain.split(/\n/).map((line) => line.replace(/^[•\-*]\s*/, "").trim()).filter(Boolean);
  const hits = lines.filter((line) => RULE_CUE.test(line));
  if (hits.length > 0) {
    const body = squash(hits.join(" "));
    if (body.length >= 8) return body;
  }
  const sentence = plain.match(/[^.!\n]*\b(?:blackout|not combinable|cannot be combined|can't be combined|excludes?|fine print|subject to availability)\b[^.!\n]*/i);
  if (sentence?.[0]) {
    const body = squash(sentence[0]);
    if (body.length >= 8) return body;
  }
  return undefined;
}

function squash(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function looksLikePageCopy(text: string): boolean {
  const clean = text.replace(/<https?:\/\/[^>]+>/g, " ").trim();
  if (clean.length < 40) return false;
  return /\brules?\b|\bpromo\s*code\b|\bincludes\b|\n/i.test(clean);
}

function extractChange(text: string): string | undefined {
  const fromTo = text.match(/\bfrom\s+(.{2,40}?)\s+to\s+(.{2,40})/i);
  if (fromTo) return `From ${fromTo[1].trim()} to ${fromTo[2].trim()}`;
  const next = text.match(/\b(?:change|update|edit)(?:\s+\w+){0,6}\s+to\s+(.{2,60})/i);
  if (next) return next[0].replace(/\s+/g, " ").trim();
  const price = text.match(/\bnew\s+(?:price|discount|rate)\s*(?:is|:)?\s*(.{2,40})/i);
  if (price) return price[0].replace(/\s+/g, " ").trim();
  return undefined;
}

function priceBesideUrl(text: string, url: string | undefined): string | undefined {
  if (!url) return undefined;
  const rest = text.replace(url, " ").replace(/<https?:\/\/[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (rest.length < 8 || rest.length > 160) return undefined;
  if (!/\d|%|\$/.test(rest)) return undefined;
  return rest;
}

function rememberImageAnswer(draft: BriefDraft): void {
  const images = (draft.attachments ?? []).filter((file) => {
    const name = `${file.name ?? ""} ${file.fileName ?? ""} ${file.mimetype ?? ""} ${file.ref ?? ""}`;
    return /image\/|\.(?:png|jpe?g|webp|gif)(?:$|[?#\s])/i.test(name);
  });
  if (images.length === 0 || fieldFilled(draft, "Banner or photo")) return;
  const names = images.map((file) => file.name || file.fileName || file.ref).filter((name): name is string => Boolean(name));
  if (names.length > 0) setField(draft, "Banner or photo", names.join(", "));
}

function offerTitle(draft: BriefDraft): string | undefined {
  const url = draft.followUps?.URL ?? "";
  const slug = titleFromUrl(url);
  if (slug) return slug;
  const copy = draft.followUps?.["Exact copy"] ?? draft.notes ?? "";
  const bold = copy.match(/^\s*\*([^*\n]{2,40})\*/);
  if (bold && !/rules|includes|promo/i.test(bold[1])) return bold[1].trim();
  return undefined;
}

function titleFromUrl(url: string): string | undefined {
  const path = url.split("?")[0].replace(/\/+$/, "");
  const slug = path.split("/").pop() ?? "";
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)+$/i.test(slug)) return undefined;
  if (/^(index|home|offers?|pages?)$/i.test(slug)) return undefined;
  return slug.split("-").map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).join(" ");
}

function genericRequestName(name: string | undefined): boolean {
  if (!name?.trim()) return true;
  return /\b(promo|pricing|page edit|website|group promo|edit)\b/i.test(name);
}
