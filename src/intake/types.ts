export const REQUEST_TYPES = ["Creative", "Web", "CRM & Paid", "Social", "Marketing"] as const;

export type RequestType = (typeof REQUEST_TYPES)[number];

export interface BriefDraft {
  requesterName?: string;
  requesterEmail?: string;
  /** Slack member who asked. Used to skip rush approval when Kinsey files her own new-property request. */
  requesterSlackId?: string;
  requestName?: string;
  properties?: string[];
  requestedCompletionDate?: string;
  consequenceOfDelay?: string;
  requestType?: RequestType;
  taskType?: string;
  followUps?: Record<string, string>;
  approver?: string;
  whereItGoesLive?: string;
  finalCopy?: string;
  copyOwner?: string;
  copyDueDate?: string;
  /** Web requests. True when the copy can be pasted. False when someone else is still writing it. */
  copyReady?: boolean;
  /** Web requests. True when a designer is needed. */
  designNeeded?: boolean;
  /** People who should follow the Asana task, besides the requester. */
  alsoNotify?: string[];
  assets?: string[];
  assetsOwner?: string;
  assetsDue?: string;
  /**
   * Files for this request. A Slack upload has slackFileId and is uploaded to Asana.
   * A Dropbox or website link has ref and no Slack id. Kind is Kinsey's four-way classification.
   */
  attachments?: RequestAttachment[];
  /** The requester is sending files, even if the link has not arrived yet. */
  involvesFiles?: boolean;
  /** They could not provide the file and flagged it for marketing. */
  filesDeferred?: boolean;
  templateUnusedReason?: string;
  notes?: string;
  /** Set when this brief was drafted from a forwarded email. */
  originalRequester?: string;
  forwardedBy?: string;
  emailSubject?: string;
  filingOnBehalf?: boolean;
  /** Price, pricing, or cost is not ready. Other required answers are still required. */
  pricePending?: boolean;
  /** Questions the requester skipped with "skip" or "not sure". */
  skipped?: Array<{ id: string; label: string }>;
  /** Links the requester pasted, other than the marketing intake form. */
  providedLinks?: string[];
  /** Year the requester asked for, when they named one. Not taken from a file's modified date. */
  collateralYear?: number;
  /** They skipped the year question, so matches stay labeled with each file's own year. */
  collateralYearUnspecified?: boolean;
  /** Existing file, or a change to that file. Set after one disambiguating question. */
  deliverableIntent?: "existing" | "modification";
  /** Set when the requested date is same-day, next-day, or a weekend rule. */
  rushBlock?: "same_day" | "next_day" | "friday_monday" | "weekend";
  /** The date Koral or DeeDee approved. */
  rushApprovedFor?: string;
  /** Name of the approver. Kept outside the Brief question/answer lines. */
  rushApprovedBy?: string;
  rushApprovalId?: string;
  /** New work, or an edit of something that already exists. Decides the bucket where both exist. */
  novelty?: "new" | "edit";
  /** Paid media vs CRM, for CRM & Paid Reporting. */
  reportingLane?: "paid" | "crm";
  businessProblem?: string;
  successLooksLike?: string;
  budget?: string;
  /** Suggested people named when the request is handed to Koral or DeeDee. */
  kickoffTeam?: string;
  meetingNotes?: string;
  workflowDepartment?: string;
  workflowBucket?: string;
  workflowOwner?: string;
  workflowApprover?: string;
  hardBriefApproved?: boolean;
  /** The new-request approval line was already shown in this thread. */
  managerNotified?: boolean;
  /** True when the upstream piece already exists, so only the later task is filed. */
  designReady?: boolean;
  /** The later task that waits on this one. The requester is not asked to choose it. */
  companionRequestType?: RequestType;
  companionTaskType?: string;
  /** Set only for a simplified thread. Classic drafts leave this unset. */
  intakeFlow?: "classic" | "simplified";
  /**
   * Simplified Web or Marketing change request, filed on the Web Requests board.
   * Check Brief, Creative, CRM, and Social leave this unset.
   */
  webLane?: boolean;
  /** High when the needed-by date is inside a named lead time. Otherwise unset. */
  webPriority?: "High";
  /** Board section this request was filed into. */
  webSection?: "needs_info" | "new";
  /** Set after Elizabeth is DM'd for this confirm version, so a later reply does not ping her again. */
  webApproverNotifiedFor?: number;
  /** Brief fields the requester said they will send later. The task stays in Needs info. */
  webDeferred?: string[];
  /** Last triage text shown, so the confirm button is not rebuilt when nothing changed. */
  webTriage?: string;
  /** One-line note of follow-ups already answered by the copy. Shown once, then cleared. */
  webCoveredNote?: string;
  /** Planned work steps, creative first. */
  workSteps?: string[];
  /** Steps a person said were finished. The bot does not mark them Done in Asana. */
  workStepsDone?: string[];
}

export const ATTACHMENT_KINDS = ["menu_or_brochure", "photo", "page_content", "context", "email_slice", "post_asset"] as const;

export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number];

export interface RequestAttachment {
  /** Filename, Dropbox link, or website link. A Slack file also keeps slackFileId. */
  ref?: string;
  kind?: AttachmentKind;
  /** Clear name when it differs from ref, such as SMP_Calabra_Dinner_Nov2026.pdf. */
  fileName?: string;
  /** Menu or brochure is an upload-ready PDF, one menu in the file. */
  uploadReady?: boolean;
  /** They could not export an upload-ready PDF. Marketing needs to know. */
  pdfDeferred?: boolean;
  /** Set for a Slack upload. Used to upload the bytes onto the Asana task once. */
  slackFileId?: string;
  name?: string;
  permalink?: string;
  mimetype?: string;
  /** Text read from the file, such as a signage size. */
  specs?: string;
}

export interface FollowUp {
  label: string;
  required: boolean;
  kind: "text" | "longtext" | "number" | "date" | "yesno" | "select";
  options?: string[];
  verbatim?: boolean;
  satisfies?: Array<"copy" | "assets" | "destination">;
}
