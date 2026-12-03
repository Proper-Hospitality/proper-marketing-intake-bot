import { addDependencies, addTaskComment, addTaskFollowers, createIntakeTask, createWebRequestTask, userFacingAsanaError } from "../intake/asana.js";
import {
  intakeRequesterFields,
  isWebChangeRequest,
  nextWebQuestion,
  priorityGidFor,
  webDescription,
  webFiledText,
  webLaneBoard,
} from "../intake/web-requests.js";
import { companionDraft, dependencyPlan } from "../intake/dependencies.js";
import { searchWorkspaceUsers } from "../tasks/complete.js";
import { emailFallbackFile } from "../intake/email/attach.js";
import { failedAttachmentLine, loadSlackAttachments, uploadLoadedAttachments } from "../intake/task-files.js";
import { FORM_URL } from "../intake/catalog.js";
import { rushApproverFor, rushBlockedText } from "../intake/rush.js";
import { stripFileEcho } from "../intake/urls.js";
import { isReadyToConfirm } from "../intake/missing.js";
import { taskName } from "../intake/brief.js";
import type { ConversationState } from "../store/types.js";
import type { Store } from "../store/types.js";

async function addNamedFollowers(input: {
  token: string;
  taskGid: string;
  names: string[];
  fetchImpl?: typeof fetch;
}): Promise<void> {
  if (input.names.length === 0) return;
  try {
    const followers: string[] = [];
    for (const name of input.names) {
      if (name.includes("@")) {
        followers.push(name);
        continue;
      }
      const people = await searchWorkspaceUsers({
        token: input.token,
        query: name,
        fetchImpl: input.fetchImpl,
      });
      const match = people.find((person) => person.name.toLowerCase() === name.toLowerCase())
        ?? (people.length === 1 ? people[0] : undefined);
      if (match) followers.push(match.gid);
    }
    if (followers.length > 0) {
      await addTaskFollowers({
        token: input.token,
        taskGid: input.taskGid,
        followers,
        fetchImpl: input.fetchImpl,
      });
    }
  } catch (error) {
    console.error(JSON.stringify({ msg: "follower_add_failed", error: userFacingAsanaError(error) }));
  }
}

export class ConfirmationRequiredError extends Error {
  constructor() {
    super("Refusing to create an Asana task without explicit confirmation.");
    this.name = "ConfirmationRequiredError";
  }
}

export async function submitConfirmedBrief(input: {
  confirmed: boolean;
  version: number;
  state: ConversationState;
  store: Store;
  token: string;
  fetchImpl?: typeof fetch;
  slackThread?: string;
  slackToken?: string;
}): Promise<{ text: string }> {
  if (!input.confirmed) throw new ConfirmationRequiredError();
  const state = input.state;
  if (state.phase === "submitted" && state.taskUrl) {
    return { text: `This was already filed: ${state.taskUrl}` };
  }
  if (state.confirmVersion !== input.version) {
    return { text: "That confirm button is out of date. Ask for a fresh summary and use the new Confirm button." };
  }
  const web = isWebChangeRequest(state.draft);
  const retrying = Boolean(state.taskGid) && (web ? state.phase === "submitting" : state.fieldsApplied < 3);
  if (state.phase !== "awaiting_confirm" && !retrying) {
    return { text: "There's no brief waiting to be filed. Tell me what you need and I'll collect it first." };
  }
  if (!web && state.draft.rushBlock && state.draft.rushApprovedFor !== state.draft.requestedCompletionDate) {
    return { text: rushBlockedText(rushApproverFor(state.draft.properties).name) };
  }
  if (web) {
    if (!state.draft.requestType || !state.draft.taskType || !state.draft.properties?.length || !isFilledName(state.draft.requestName)) {
      return { text: "The brief is missing a property or a title, so I didn't create a task." };
    }
  } else if (!isReadyToConfirm(state.draft)) {
    return { text: "The brief is missing something, so I didn't create a task. Tell me what to change and I'll show a new summary." };
  }

  state.phase = "submitting";
  await input.store.saveConversation(state);
  if (web) return submitWebChange(input);
  try {
    const loaded = await loadSlackAttachments({
      draft: state.draft,
      slackToken: input.slackToken,
      fetchImpl: input.fetchImpl,
      alreadyUploaded: state.uploadedSlackFileIds,
    });
    const emailText = emailFallbackFile(
      state,
      loaded.loaded.map((file) => file.slackFileId),
      state.uploadedSlackFileIds ?? [],
    );
    const filesToUpload = emailText ? [...loaded.loaded, emailText] : loaded.loaded;
    const result = await createIntakeTask({
      draft: state.draft,
      templateOffer: state.templateOffer,
      slackThread: input.slackThread,
      token: input.token,
      existingTaskGid: state.taskGid,
      fieldsAlreadyApplied: state.taskGid ? state.fieldsApplied : 0,
      fetchImpl: input.fetchImpl,
      onProgress: async (progress) => {
        state.taskGid = progress.taskGid;
        state.fieldsApplied = progress.fieldsApplied;
        await input.store.saveConversation(state);
      },
    });
    state.phase = "submitted";
    state.taskGid = result.taskGid;
    state.taskUrl = result.permalinkUrl;
    state.fieldsApplied = 3;
    await addNamedFollowers({
      token: input.token,
      taskGid: result.taskGid,
      names: state.draft.alsoNotify ?? [],
      fetchImpl: input.fetchImpl,
    });
    if (state.draft.rushApprovedBy) {
      await addTaskComment({
        token: input.token,
        taskGid: result.taskGid,
        text: `Rush approved by ${state.draft.rushApprovedBy}`,
        fetchImpl: input.fetchImpl,
      });
    }
    const uploaded = await uploadLoadedAttachments({
      taskGid: result.taskGid,
      asanaToken: input.token,
      files: filesToUpload,
      fetchImpl: input.fetchImpl,
    });
    if (uploaded.uploaded.length > 0) {
      state.uploadedSlackFileIds = [...(state.uploadedSlackFileIds ?? []), ...uploaded.uploaded];
    }
    const failed = [...loaded.failed, ...uploaded.failed];
    if (failed.length > 0) {
      await addTaskComment({
        token: input.token,
        taskGid: result.taskGid,
        text: failedAttachmentLine(failed),
        fetchImpl: input.fetchImpl,
      });
    }
    let companionUrl = "";
    if (state.draft.companionTaskType && state.draft.designReady === false) {
      const second = await createIntakeTask({
        draft: companionDraft(state.draft),
        templateOffer: null,
        slackThread: input.slackThread,
        token: input.token,
        fetchImpl: input.fetchImpl,
      });
      const plan = dependencyPlan(result.taskGid, second.taskGid);
      await addDependencies({
        token: input.token,
        taskGid: plan.taskGid,
        dependencies: plan.dependencies,
        fetchImpl: input.fetchImpl,
      });
      companionUrl = second.permalinkUrl;
    }
    await input.store.saveConversation(state);
    const attachedNames = (state.draft.attachments ?? [])
      .filter((file) => !file.slackFileId || (state.uploadedSlackFileIds ?? []).includes(file.slackFileId))
      .map(attachmentFileName)
      .filter((name): name is string => Boolean(name));
    const filed = filedConfirmation(state.draft, result.permalinkUrl, attachedNames);
    return {
      text: companionUrl
        ? `${filed}\nThe send is set to wait until the design is done.\n${companionUrl}`
        : filed,
    };
  } catch (error) {
    console.error(JSON.stringify({ msg: "asana_submit_failed", error: userFacingAsanaError(error) }));
    state.phase = state.taskGid ? "submitting" : "awaiting_confirm";
    await input.store.saveConversation(state);
    const created = state.taskUrl || (state.taskGid ? `https://app.asana.com/0/0/${state.taskGid}` : "");
    return {
      text: created
        ? `I created the Asana task but couldn't finish setting the fields, so the board automations may not have run. I stopped rather than guessing.\n${created}\n${userFacingAsanaError(error)}\nYou can press Confirm again to retry the remaining fields, or use the form: ${FORM_URL}`
        : `I couldn't file this in Asana. No task was created.\n${userFacingAsanaError(error)}\nYou can press Confirm to try again, or use the form: ${FORM_URL}`,
    };
  }
}

/** Slack confirmation: the task name, the Asana link, and filenames. No file URLs. */
export function filedConfirmation(draft: Parameters<typeof taskName>[0], taskUrl: string, attachedNames: string[]): string {
  const lines = [`Filed *${taskName(draft)}*`, taskUrl];
  const names = [...new Set(attachedNames.map((name) => stripFileEcho(name)).filter((name) => name && !/slack\.com\/files/i.test(name)))];
  if (names.length > 0) lines.push(`Attached: ${names.join(", ")}.`);
  return lines.join("\n");
}

function isFilledName(value: string | undefined): boolean {
  return Boolean(value && value.trim());
}

async function submitWebChange(input: {
  state: ConversationState;
  store: Store;
  token: string;
  fetchImpl?: typeof fetch;
  slackThread?: string;
  slackToken?: string;
}): Promise<{ text: string }> {
  const state = input.state;
  const draft = state.draft;
  const section = draft.webSection === "needs_info" ? "needs_info" : "new";
  draft.webSection = section;
  const board = webLaneBoard();
  try {
    const loaded = await loadSlackAttachments({
      draft,
      slackToken: input.slackToken,
      fetchImpl: input.fetchImpl,
      alreadyUploaded: state.uploadedSlackFileIds,
    });
    const result = await createWebRequestTask({
      name: taskName(draft),
      notes: webDescription(draft, input.slackThread),
      projectGid: board.projectGid,
      sectionGid: board.sectionGid(section),
      dueOn: draft.requestedCompletionDate,
      customFields: board.separateBoard ? undefined : intakeRequesterFields(draft),
      requestType: draft.requestType as NonNullable<typeof draft.requestType>,
      taskType: draft.taskType as string,
      properties: draft.properties ?? [],
      priorityGid: priorityGidFor(draft),
      leadTimeComment: draft.webPriority === "High"
        ? `Lead time is short. Needed by ${draft.requestedCompletionDate ?? "the requested date"}, so Priority is High.`
        : undefined,
      token: input.token,
      existingTaskGid: state.taskGid,
      fetchImpl: input.fetchImpl,
      onProgress: async (progress) => {
        state.taskGid = progress.taskGid;
        state.fieldsApplied = progress.fieldsApplied;
        await input.store.saveConversation(state);
      },
    });
    state.phase = "submitted";
    state.taskGid = result.taskGid;
    state.taskUrl = result.permalinkUrl;
    state.fieldsApplied = 4;
    const followers = [...(draft.alsoNotify ?? [])];
    if (draft.requesterName) followers.unshift(draft.requesterName);
    else if (draft.requesterEmail) followers.unshift(draft.requesterEmail);
    await addNamedFollowers({
      token: input.token,
      taskGid: result.taskGid,
      names: followers,
      fetchImpl: input.fetchImpl,
    });
    const uploaded = await uploadLoadedAttachments({
      taskGid: result.taskGid,
      asanaToken: input.token,
      files: loaded.loaded,
      fetchImpl: input.fetchImpl,
    });
    if (uploaded.uploaded.length > 0) {
      state.uploadedSlackFileIds = [...(state.uploadedSlackFileIds ?? []), ...uploaded.uploaded];
    }
    await input.store.saveConversation(state);
    const next = section === "needs_info" ? nextWebQuestion(draft) : undefined;
    if (next) {
      state.lastAskedId = next.id;
      state.lastAskedLabel = next.prompt;
      await input.store.saveConversation(state);
    }
    const filed = webFiledText(draft, result.permalinkUrl);
    return { text: next ? `${filed}\n${next.prompt}` : filed };
  } catch (error) {
    console.error(JSON.stringify({ msg: "web_request_submit_failed", error: userFacingAsanaError(error) }));
    state.phase = state.taskGid ? "submitting" : "awaiting_confirm";
    await input.store.saveConversation(state);
    const created = state.taskUrl || (state.taskGid ? `https://app.asana.com/0/${board.projectGid}/${state.taskGid}` : "");
    return {
      text: created
        ? `I created the task on ${board.boardName} but couldn't finish the fields. I didn't assign an owner.\n${created}\n${userFacingAsanaError(error)}`
        : `I couldn't file this on ${board.boardName}. No task was created.\n${userFacingAsanaError(error)}`,
    };
  }
}

function attachmentFileName(file: { name?: string; fileName?: string; ref?: string }): string | undefined {
  const named = [file.name, file.fileName].find((value) => value && !/^https?:\/\//i.test(value));
  if (!named) return undefined;
  const clean = stripFileEcho(named);
  return clean || undefined;
}
