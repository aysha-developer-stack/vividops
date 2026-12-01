import { Router, type IRouter } from "express";
import { and, eq, or, desc, inArray, sql as dsql, gt, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db, jobs, users, jobMembers, jobAttachments, jobChecklistAttachments, jobChecklistState, jobReworks, type JobRow, type UserRow, sql } from "@workspace/db";
import {
  createNotification,
  createNotificationOnce,
  deleteNotificationsForJob,
  notifyJobManagers,
  notifyAdminAndSuperAdminPeers,
  adminActorLabel,
  previewText,
  type NotificationType,
} from "../lib/notifications";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { CreateJobBody, UpdateJobBody } from "@workspace/api-zod";
import { buildJobAssignees, jobDisplayNumber, publicJob } from "../lib/serialize";
import { parseJobMeta, serializeJobMeta } from "../lib/jobMeta";
import { canEditCompletedJob } from "../lib/job-edit-permissions";
import { requireAuth, requireRole } from "../middlewares/requireAuth";
import { logger } from "../lib/logger";
import { getZohoCliqAccessToken } from "../lib/zoho";
import {
  cliqChannelNameLookupVariants,
  computeCliqChannelName,
  extractCliqJobNumber,
} from "../lib/cliq-channel-name";
import { listOpsCliqChannelAdminEmails } from "../lib/cliq-channel-admins";
import { announceCliqMemberActivity } from "../lib/cliq-member-activity";
import { notifyCliqChannelReady } from "../lib/cliq-channel-notifications";
import {
  getCommunicationUnreadCounts,
  markJobCommunicationRead,
} from "../lib/job-communication-read";
import {
  enrichStoredMessageText,
  inboundCliqHasAttachment,
} from "../lib/cliq-message-attachments";
import { collapseDuplicateCliqMessages, ingestInboundCliqMessage } from "../lib/cliq-message-ingest";
import { cliqSenderDisplayName, parseCliqCreatedAt } from "../lib/cliq-history-parse";
import { syncJobCliqHistory } from "../lib/cliq-history-sync";
import {
  ensureAllSchemas,
  ensureJobMessageSyncSchema,
  ensureJobWriteSchema,
  ensureLegacySupervisorAssignments,
} from "../lib/schema-init";
import {
  applyJobReview,
  assertAllAssignedWorkersChecklistReady,
  coerceCompletionStatus,
  jobStatusPatchFields,
  loadAssignedWorkerChecklistProgress,
  notifyStatusTransition,
  type JobReviewAction,
  type ReviewableStatus,
} from "../lib/job-review";
import {
  allocateNextJobNumber,
  isJobNumberTaken,
  normalizeJobNumber,
  peekNextJobNumber,
} from "../lib/job-number";
import {
  formatTimerDuration,
  stopActiveTimerForUserOnJob,
  stopAllActiveTimersOnJob,
  shouldAutoStopWorkerTimersForJobStatus,
} from "../lib/persist-timer-session";
import { healDuplicateReworkCyclesForJob, healReworkAssignedWorkersForJob, updateRework, cancelRework } from "../lib/reworks";
import { healUntaggedTimeLogsForJob } from "../lib/time-log-cycles";
import { applyBuilderSpecsToJob, builderKeyFromName } from "../lib/builder-specs";
import { isReworkOrigin, type ReworkOrigin } from "../lib/rework-origin";
import { finalizeReviewCheckForJob } from "../lib/persist-review-check-session";
import { supabase } from "../lib/storage";

const router: IRouter = Router();

const assigneeAlias = alias(users, "assignee");
const supervisorAlias = alias(users, "supervisor");
const coordinatorAlias = alias(users, "coordinator");
const reworkUserAlias = alias(users, "rework_user");
const reworkAssignedAlias = alias(users, "rework_assigned");
const reworkCreatorAlias = alias(users, "rework_creator");

const ensureJobMembersSchema = ensureJobWriteSchema;
const ensureJobMessagesSchema = ensureAllSchemas;
const ensureNotificationsSchema = ensureAllSchemas;
const ensureJobCliqSchema = ensureAllSchemas;

type JobWithRefs = {
  job: JobRow;
  assignee: Pick<UserRow, "id" | "name" | "role"> | null;
  supervisor: Pick<UserRow, "id" | "name" | "role"> | null;
  coordinator: Pick<UserRow, "id" | "name" | "role"> | null;
};

type UserRef = Pick<UserRow, "id" | "name" | "role">;

type MessageSource = "app" | "zoho_cliq";
type MessageDeliveryState = "local_only" | "sent" | "failed" | "received";

async function loadExtraMembersByJobIds(jobIds: string[]): Promise<Map<string, UserRef[]>> {
  const map = new Map<string, UserRef[]>();
  if (jobIds.length === 0) return map;

  await ensureJobMembersSchema();

  const rows = await db
    .select({
      jobId: jobMembers.jobId,
      id: users.id,
      name: users.name,
      role: users.role,
    })
    .from(jobMembers)
    .innerJoin(users, eq(users.id, jobMembers.userId))
    .where(and(inArray(jobMembers.jobId, jobIds), eq(users.role, "user")));

  for (const row of rows) {
    const list = map.get(row.jobId) ?? [];
    list.push({ id: row.id, name: row.name, role: row.role });
    map.set(row.jobId, list);
  }
  return map;
}

async function loadLastMessageAtByJobIds(jobIds: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (jobIds.length === 0) return map;
  await ensureJobMessagesSchema();
  const rows = await db.execute(sql`
    SELECT job_id, MAX(created_at) AS last_message_at
    FROM job_messages
    WHERE job_id IN (${sql.join(jobIds.map((id) => sql`${id}`), sql`, `)})
    GROUP BY job_id
  `);
  const rawRows = Array.isArray(rows)
    ? rows
    : (((rows as { rows?: Array<{ job_id: string; last_message_at: string | Date }> } | null)?.rows) ?? []);
  for (const row of rawRows as Array<{ job_id?: string; last_message_at?: string | Date }>) {
    if (row.job_id && row.last_message_at) {
      map.set(row.job_id, new Date(row.last_message_at).toISOString());
    }
  }
  return map;
}

function rowToPublic({ job, assignee, supervisor, coordinator }: JobWithRefs, assignees: UserRef[]) {
  return publicJob(
    job,
    assignee ?? undefined,
    supervisor ?? undefined,
    buildJobAssignees(assignee, assignees),
    coordinator ?? undefined,
  );
}

async function healOrphanedSupervisorReviewStatus(full: JobWithRefs): Promise<JobWithRefs> {
  if (full.job.status !== "awaiting_supervisor" || full.job.supervisorId) {
    return full;
  }
  const previousStatus = full.job.status;
  await db
    .update(jobs)
    .set(
      jobStatusPatchFields({
        nextStatus: "awaiting_admin",
        previousStatus,
        currentProgress: full.job.progress,
        currentCompletedAt: full.job.completedAt,
      }),
    )
    .where(eq(jobs.id, full.job.id));
  const reloaded = await loadJob(full.job.id);
  return reloaded ?? full;
}

async function toPublicWithAssignees(full: JobWithRefs) {
  try {
    const membersByJob = await loadExtraMembersByJobIds([full.job.id]);
    let pub = rowToPublic(full, membersByJob.get(full.job.id) ?? []);
    try {
      const workerChecklistProgress = await loadAssignedWorkerChecklistProgress(full.job);
      if (workerChecklistProgress.length > 0) {
        Object.assign(pub, { workerChecklistProgress });
      }
    } catch (err) {
      logger.warn({ err, jobId: full.job.id }, "Failed to load worker checklist progress");
    }

    // Recover checklist from uploaded checklist files when job meta has none
    if (!Array.isArray(pub.checklist) || pub.checklist.length === 0) {
      try {
        const linked = await db
          .select({
            itemId: jobChecklistAttachments.itemId,
            fileName: jobAttachments.fileName,
          })
          .from(jobChecklistAttachments)
          .innerJoin(jobAttachments, eq(jobAttachments.id, jobChecklistAttachments.attachmentId))
          .where(and(eq(jobChecklistAttachments.jobId, full.job.id), isNull(jobAttachments.deletedAt)))
          .orderBy(jobChecklistAttachments.itemId);

        if (linked.length > 0) {
          const byItem = new Map<number, string>();
          for (const row of linked) {
            if (!byItem.has(row.itemId)) byItem.set(row.itemId, row.fileName);
          }
          const checklist = [...byItem.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, fileName]) => ({ text: fileName }));

          const meta = parseJobMeta(full.job.description);
          const description = serializeJobMeta(meta.descriptionText || pub.descriptionText || "", checklist);
          await db
            .update(jobs)
            .set({ description, updatedAt: new Date() })
            .where(eq(jobs.id, full.job.id));

          pub = {
            ...pub,
            description,
            checklist,
            descriptionText: meta.descriptionText || pub.descriptionText || "",
          };
        }
      } catch (err) {
        logger.warn({ err, jobId: full.job.id }, "Failed to recover checklist from attachments");
      }
    }

    return pub;
  } catch (err) {
    logger.warn({ err, jobId: full.job.id }, "Failed to load job assignees");
    return rowToPublic(full, []);
  }
}

function selectJoined() {
  return db
    .select({
      job: jobs,
      assignee: {
        id: assigneeAlias.id,
        name: assigneeAlias.name,
        role: assigneeAlias.role,
      },
      supervisor: {
        id: supervisorAlias.id,
        name: supervisorAlias.name,
        role: supervisorAlias.role,
      },
      coordinator: {
        id: coordinatorAlias.id,
        name: coordinatorAlias.name,
        role: coordinatorAlias.role,
      },
    })
    .from(jobs)
    .leftJoin(assigneeAlias, eq(assigneeAlias.id, jobs.assigneeId))
    .leftJoin(supervisorAlias, eq(supervisorAlias.id, jobs.supervisorId))
    .leftJoin(coordinatorAlias, eq(coordinatorAlias.id, jobs.coordinatorId));
}

async function loadJob(id: string): Promise<JobWithRefs | null> {
  const [row] = await selectJoined().where(eq(jobs.id, id)).limit(1);
  if (!row) return null;
  // Drizzle returns nulled-out objects for left joins; normalize to null.
  return {
    job: row.job,
    assignee: row.assignee?.id ? row.assignee : null,
    supervisor: row.supervisor?.id ? row.supervisor : null,
    coordinator: row.coordinator?.id ? row.coordinator : null,
  };
}

async function isAdditionalJobMember(jobId: string, userId: string): Promise<boolean> {
  await ensureJobMembersSchema();
  const [row] = await db
    .select({ id: jobMembers.id })
    .from(jobMembers)
    .where(and(eq(jobMembers.jobId, jobId), eq(jobMembers.userId, userId)))
    .limit(1);
  return !!row;
}

/**
 * Returns true if actor may view a job. Admins/super-admins see all.
 * Supervisors only see jobs explicitly assigned to them. Users see jobs assigned
 * to them directly or as additional workers.
 */
async function canViewJob(actor: UserRow, job: JobRow): Promise<boolean> {
  if (actor.role === "super-admin" || actor.role === "admin") return true;
  if (actor.role === "supervisor") {
    return job.supervisorId === actor.id;
  }
  if (actor.role === "coordinator") {
    return job.coordinatorId === actor.id;
  }
  if (job.assigneeId === actor.id) return true;
  return isAdditionalJobMember(job.id, actor.id);
}

async function canViewJobCommunication(actor: UserRow, job: JobRow): Promise<boolean> {
  if (actor.role === "super-admin" || actor.role === "admin") {
    return true;
  }
  if (actor.role === "supervisor") {
    return job.supervisorId === actor.id;
  }
  if (actor.role === "coordinator") {
    return job.coordinatorId === actor.id;
  }
  if (job.assigneeId === actor.id) return true;
  return isAdditionalJobMember(job.id, actor.id);
}

function canModifyJobMessage(actor: UserRow, messageUserId: string): boolean {
  if (actor.role === "super-admin" || actor.role === "admin") return true;
  return actor.id === messageUserId;
}

async function loadJobMessage(jobId: string, messageId: string): Promise<{
  id: string;
  job_id: string;
  user_id: string;
  text: string;
  created_at: string;
} | null> {
  await ensureJobMessagesSchema();
  const rows = await db.execute(sql`
    SELECT id, job_id, user_id, text, created_at
    FROM job_messages
    WHERE id = ${messageId} AND job_id = ${jobId}
    LIMIT 1
  `);
  return (((rows as any).rows ?? [])[0] as {
    id: string;
    job_id: string;
    user_id: string;
    text: string;
    created_at: string;
  } | undefined) ?? null;
}

/**
 * Mutation rules:
 *  - super-admin / admin: full edit on any job
 *  - supervisor: edit only jobs they supervise
 *  - user (assignee): may only update progress + status (handled separately)
 */
function canManageJob(actor: UserRow, job: JobRow): boolean {
  if (actor.role === "super-admin" || actor.role === "admin") return true;
  if (actor.role === "supervisor") {
    return job.supervisorId === actor.id;
  }
  return false;
}

function computeCliqChannelDisplayName(job: JobRow): string {
  return computeCliqChannelName(job);
}

function datesEqual(a: Date | null | undefined, b: Date | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.getTime() === b.getTime();
}

function isRemarksCommentsOnlyUpdate(body: Record<string, unknown>): boolean {
  const keys = Object.keys(body);
  return keys.length > 0 && keys.every((key) => key === "remarks" || key === "comments");
}

async function notifyJobContentUpdated(
  actor: UserRow,
  before: JobRow,
  after: JobRow,
  body: Record<string, unknown>,
) {
  if (body.remarks !== undefined) {
    const nextRemarks =
      typeof body.remarks === "string" && body.remarks.trim() ? body.remarks.trim() : null;
    if (nextRemarks !== (before.remarks ?? null)) {
      await notifyJobManagers({
        jobId: after.id,
        supervisorId: after.supervisorId,
        actorId: actor.id,
        title: `Remarks updated: ${after.title}`,
        description: `${actor.name} updated remarks on ${after.title}: ${previewText(nextRemarks)}`,
        type: "updated",
      });
      if (after.assigneeId && after.assigneeId !== actor.id) {
        await createNotification({
          userId: after.assigneeId,
          jobId: after.id,
          title: `Remarks updated: ${after.title}`,
          description: `${actor.name} updated remarks on ${after.title}.`,
          type: "updated",
        });
      }
    }
  }

  if (body.comments !== undefined) {
    const nextComments =
      typeof body.comments === "string" && body.comments.trim() ? body.comments.trim() : null;
    if (nextComments !== (before.comments ?? null)) {
      await notifyJobManagers({
        jobId: after.id,
        supervisorId: after.supervisorId,
        actorId: actor.id,
        title: `Comments updated: ${after.title}`,
        description: `${actor.name} updated comments on ${after.title}: ${previewText(nextComments)}`,
        type: "updated",
      });
      if (after.assigneeId && after.assigneeId !== actor.id) {
        await createNotification({
          userId: after.assigneeId,
          jobId: after.id,
          title: `Comments updated: ${after.title}`,
          description: `${actor.name} updated comments on ${after.title}.`,
          type: "updated",
        });
      }
    }
  }

  const changed: string[] = [];
  if (body.title !== undefined && body.title !== before.title) changed.push("title");
  if (body.client !== undefined && body.client !== before.client) changed.push("client");
  if (body.address !== undefined && body.address !== before.address) changed.push("address");
  if (body.description !== undefined && body.description !== before.description) {
    changed.push("description");
  }
  if (body.priority !== undefined && body.priority !== before.priority) changed.push("priority");
  if (body.dueDate !== undefined) {
    const nextDue = body.dueDate ? new Date(body.dueDate as string | Date) : null;
    if (!datesEqual(before.dueDate, nextDue)) changed.push("due date");
  }
  if (changed.length === 0) return;

  const detail =
    changed.includes("description")
      ? "Details, checklist, or scope were updated."
      : `Updated: ${changed.join(", ")}.`;

  await notifyJobManagers({
    jobId: after.id,
    supervisorId: after.supervisorId,
    actorId: actor.id,
    title: `Job Updated: ${after.title}`,
    description: `${actor.name} updated ${after.title}. ${detail}`,
    type: "updated",
  });

  const recipientIds = new Set<string>();
  if (after.assigneeId) recipientIds.add(after.assigneeId);
  if (after.supervisorId) recipientIds.add(after.supervisorId);
  if (after.coordinatorId) recipientIds.add(after.coordinatorId);
  try {
    const membersByJob = await loadExtraMembersByJobIds([after.id]);
    for (const member of membersByJob.get(after.id) ?? []) {
      if (member.role === "user") recipientIds.add(member.id);
    }
  } catch (err) {
    logger.warn({ err, jobId: after.id }, "Failed to load members for job update notification");
  }
  recipientIds.delete(actor.id);

  for (const userId of recipientIds) {
    await createNotificationOnce(
      {
        userId,
        jobId: after.id,
        title: `Job Updated: ${after.title}`,
        description: `${actor.name} updated ${after.title}. ${detail}`,
        type: "updated",
      },
      new Date(Date.now() - 2 * 60 * 1000),
    );
  }
}

function cliqWebRoot(): string {
  const explicit = process.env.ZOHO_CLIQ_WEB_ROOT;
  if (explicit && explicit.trim()) return explicit.trim().replace(/\/+$/, "");
  const api = process.env.ZOHO_CLIQ_API_ROOT || "https://cliq.zoho.com/api/v2";
  const normalized = api.trim().replace(/\/+$/, "");
  if (normalized.endsWith("/api/v2")) return normalized.slice(0, -"/api/v2".length);
  return "https://cliq.zoho.com";
}

function computeCliqChannelUrl(channelName: string): string | null {
  if (!channelName) return null;
  return `${cliqWebRoot()}/channels/${encodeURIComponent(channelName)}`;
}

function computeCliqChatUrl(chatId: string | null): string | null {
  const value = pickString(chatId);
  if (!value) return null;
  const companyId =
    pickString(process.env.ZOHO_CLIQ_COMPANY_ID) ??
    value.match(/_(\d+)$/)?.[1] ??
    null;
  if (companyId) {
    return `${cliqWebRoot()}/company/${encodeURIComponent(companyId)}/chats/${encodeURIComponent(value)}`;
  }
  return `${cliqWebRoot()}/app/chats/${encodeURIComponent(value)}`;
}

function isGeneratedCliqChannelUrl(url: string | null | undefined): boolean {
  return typeof url === "string" && /\/channels\/[^/]+$/i.test(url);
}

function pickString(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s ? s : null;
}

// #region debug-point A:debug-report-helper
function reportCliqDebug(hypothesisId: string, location: string, msg: string, data: Record<string, unknown>) {
  let url = "http://127.0.0.1:7777/event";
  let sessionId = "cliq-open-link";
  try {
    const envText = readFileSync(".dbg/cliq-open-link.env", "utf8");
    url = envText.match(/DEBUG_SERVER_URL=(.+)/)?.[1]?.trim() || url;
    sessionId = envText.match(/DEBUG_SESSION_ID=(.+)/)?.[1]?.trim() || sessionId;
  } catch {}
  fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId,
      runId: "pre-fix",
      hypothesisId,
      location,
      msg,
      data,
      ts: Date.now(),
    }),
  }).catch(() => {});
}
// #endregion

type CliqChannelLookup = {
  channelId: string | null;
  channelName: string | null;
  displayName: string | null;
  channelUrl: string | null;
  chatId: string | null;
};

function normalizeCliqChannelDisplayName(name: string): string {
  return name.replace(/^#+/, "").replace(/\s+/g, " ").trim();
}

function cliqChannelDisplayNamesMatch(current: string | null | undefined, expected: string): boolean {
  if (!current) return false;
  return normalizeCliqChannelDisplayName(current).toLowerCase() === normalizeCliqChannelDisplayName(expected).toLowerCase();
}

function parseCliqChannelLookup(raw: any): CliqChannelLookup | null {
  const item =
    (raw && typeof raw === "object" && raw.data && typeof raw.data === "object") ? raw.data
    : raw;
  if (!item || typeof item !== "object") return null;
  const channelId =
    pickString(item.channel_id) ??
    pickString(item.channelId) ??
    pickString(item.id);
  const displayName =
    pickString(item.name) ??
    pickString(item.channel_name);
  const channelName =
    pickString(item.unique_name) ??
    pickString(item.channel_unique_name) ??
    pickString(item.uniqueName) ??
    displayName;
  const chatId =
    pickString(item.chat_id) ??
    pickString(item.chatId);
  const channelUrl =
    computeCliqChatUrl(chatId) ??
    pickString(item.permalink) ??
    pickString(item.channel_url) ??
    pickString(item.url) ??
    pickString(item.web_url) ??
    pickString(item.webUrl) ??
    computeCliqChannelUrl(channelName ?? "");
  if (!channelId && !channelName && !channelUrl && !chatId) return null;
  return { channelId, channelName, displayName, channelUrl, chatId };
}

type JobCliqChannelRecord = {
  channelName: string;
  channelId: string | null;
  chatId: string | null;
  channelUrl: string | null;
  status: string;
  lastError: string | null;
};

async function persistJobCliqChannelRecord(
  jobId: string,
  resolved: CliqChannelLookup,
  status: string,
  lastError: string | null,
  fallbackName: string,
): Promise<JobCliqChannelRecord> {
  const channelName = resolved.channelName ?? fallbackName;
  const channelId = resolved.channelId ?? null;
  const chatId = resolved.chatId ?? null;
  const channelUrl = computeCliqChatUrl(chatId) ?? resolved.channelUrl ?? computeCliqChannelUrl(channelName);
  await db.execute(sql`
    UPDATE job_cliq_channels
    SET channel_name = ${channelName},
        channel_id = ${channelId},
        chat_id = ${chatId},
        channel_url = ${channelUrl},
        updated_at = now()
    WHERE job_id = ${jobId}
  `);
  return { channelName, channelId, chatId, channelUrl, status, lastError };
}

function getCliqBotUniqueName(): string | null {
  const raw = (process.env.ZOHO_CLIQ_BOT_UNIQUE_NAME || "vividopssync").trim();
  return raw || null;
}

function uniqueChannelNameCandidates(channelName: string, job: JobRow): string[] {
  return cliqChannelNameLookupVariants(channelName, {
    jobNumber: job.jobNumber,
    serial: job.serial,
    title: job.title,
    address: job.address,
    number: job.number,
  });
}

async function refreshJobCliqChannelForPush(job: JobRow, current: JobCliqChannelRecord): Promise<JobCliqChannelRecord> {
  try {
    const token = await getZohoCliqAccessToken();
    const resolved = await resolveCliqChannelForJob(token, job, {
      channelName: current.channelName,
      channelId: current.channelId,
    });
    if (resolved) {
      return persistJobCliqChannelRecord(job.id, resolved, current.status, current.lastError, current.channelName);
    }
  } catch (err) {
    logger.warn({ err, jobId: job.id }, "[CLIQ-PUSH] Failed to refresh channel mapping before push");
  }
  return current;
}

async function getOrCreateJobCliqChannel(job: JobRow): Promise<JobCliqChannelRecord> {
  await ensureJobCliqSchema();
  const rows = await db.execute(sql`
    SELECT channel_name, channel_id, chat_id, channel_url, status, last_error
    FROM job_cliq_channels
    WHERE job_id = ${job.id}
    LIMIT 1
  `);
  const existing = (rows as any).rows?.[0] as
    | {
        channel_name: string;
        channel_id: string | null;
        chat_id: string | null;
        channel_url: string | null;
        status: string;
        last_error: string | null;
      }
    | undefined;
  if (existing?.channel_name) {
    const expectedName = computeCliqChannelName(job);
    let finalName = existing.channel_name;
    let finalId = existing.channel_id ?? null;
    let finalChatId = existing.chat_id ?? null;
    let finalUrl =
      isGeneratedCliqChannelUrl(existing.channel_url)
        ? computeCliqChatUrl(finalChatId) ?? existing.channel_url
        : existing.channel_url ?? computeCliqChatUrl(finalChatId) ?? computeCliqChannelUrl(finalName);

    try {
      const token = await getZohoCliqAccessToken();
      const resolved =
        finalId
          ? await resolveCliqChannelById(token, finalId)
          : await resolveCliqChannelByName(token, expectedName) ?? await resolveCliqChannelByName(token, existing.channel_name);
      // #region debug-point A:existing-channel-resolution
      reportCliqDebug("A", "jobs.ts:getOrCreateJobCliqChannel", "[DEBUG] Existing Cliq channel resolution", {
        jobId: job.id,
        serial: job.serial,
        title: job.title,
        storedChannelName: existing.channel_name,
        storedChannelId: existing.channel_id,
        storedChatId: existing.chat_id,
        storedChannelUrl: existing.channel_url,
        expectedChannelName: expectedName,
        resolvedChannelId: resolved?.channelId ?? null,
        resolvedChannelName: resolved?.channelName ?? null,
        resolvedChannelUrl: resolved?.channelUrl ?? null,
        resolvedChatId: resolved?.chatId ?? null,
      });
      // #endregion
      if (resolved) {
        finalId = resolved.channelId ?? finalId;
        finalChatId = resolved.chatId ?? finalChatId;
        finalName = resolved.channelName ?? finalName;
        finalUrl = resolved.channelUrl ?? computeCliqChatUrl(finalChatId) ?? computeCliqChannelUrl(finalName);
      }
    } catch {
      // Keep stored channel mapping when Cliq lookup fails.
    }

    if (
      existing.channel_name !== finalName ||
      (existing.channel_id ?? null) !== finalId ||
      (existing.chat_id ?? null) !== finalChatId ||
      (existing.channel_url ?? null) !== finalUrl
    ) {
      await db.execute(sql`
        UPDATE job_cliq_channels
        SET channel_name = ${finalName},
            channel_id = ${finalId},
            chat_id = ${finalChatId},
            channel_url = ${finalUrl},
            updated_at = now()
        WHERE job_id = ${job.id}
      `);

      return {
        channelName: finalName,
        channelId: finalId,
        chatId: finalChatId,
        channelUrl: finalUrl,
        status: existing.status,
        lastError: existing.last_error ?? null,
      };
    }

    return {
      channelName: finalName,
      channelId: finalId,
      chatId: finalChatId,
      channelUrl: finalUrl,
      status: existing.status,
      lastError: existing.last_error ?? null,
    };
  }

  const channelName = computeCliqChannelName(job);
  const channelUrl = computeCliqChannelUrl(channelName);
  await db.execute(sql`
    INSERT INTO job_cliq_channels (job_id, channel_name, channel_url, status)
    VALUES (${job.id}, ${channelName}, ${channelUrl}, 'pending')
    ON CONFLICT (job_id) DO UPDATE
      SET channel_name = EXCLUDED.channel_name,
          channel_url = EXCLUDED.channel_url,
          updated_at = now()
  `);

  return { channelName, channelId: null, chatId: null, channelUrl, status: "pending", lastError: null };
}

function cliqApiRoot(): string {
  return (process.env.ZOHO_CLIQ_API_ROOT || "https://cliq.zoho.com/api/v2").replace(/\/+$/, "");
}

function parseCliqPostedMessageId(json: unknown): string | null {
  const data = json && typeof json === "object" ? (json as Record<string, unknown>) : null;
  const nested =
    data?.data && typeof data.data === "object" ? (data.data as Record<string, unknown>) : null;
  return (
    pickString(nested?.message_id) ??
    pickString(nested?.id) ??
    pickString(data?.message_id) ??
    pickString(data?.id) ??
    null
  );
}

async function ensureCliqBotInChannel(channelName: string): Promise<void> {
  const botName = getCliqBotUniqueName();
  if (!botName || !channelName) return;

  const token = await getZohoCliqAccessToken();
  const res = await fetch(`${cliqApiRoot()}/bots/${encodeURIComponent(botName)}/associate`, {
    method: "POST",
    headers: {
      Authorization: `Zoho-oauthtoken ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ channel_unique_name: channelName }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    logger.warn(
      { channelName, botName, status: res.status, body },
      "[CLIQ] Failed to ensure bot is associated with channel",
    );
  }
}

function getCliqChannelAdminEmail(): string {
  const raw = (process.env.ZOHO_CLIQ_CHANNEL_ADMIN_EMAIL || process.env.SEED_ADMIN_EMAIL || "").trim();
  return raw.toLowerCase();
}

async function listCliqChannelMemberEmails(job: JobRow): Promise<string[]> {
  const ids = new Set<string>();
  if (job.assigneeId) ids.add(job.assigneeId);
  if (job.supervisorId) ids.add(job.supervisorId);
  if (job.coordinatorId) ids.add(job.coordinatorId);
  if (job.createdById) ids.add(job.createdById);

  await ensureJobMembersSchema();
  const memberRows = await db
    .select({ userId: jobMembers.userId })
    .from(jobMembers)
    .where(eq(jobMembers.jobId, job.id));
  for (const m of memberRows) ids.add(m.userId);

  const idList = Array.from(ids);
  const participantRows =
    idList.length === 0
      ? []
      : await db
          .select({ email: users.email })
          .from(users)
          .where(inArray(users.id, idList));

  const emails = new Set(
    participantRows
      .map((r) => (typeof r.email === "string" ? r.email.trim() : ""))
      .filter(Boolean),
  );

  const adminEmail = getCliqChannelAdminEmail();
  if (adminEmail) emails.add(adminEmail);

  const opsAdminEmails = await listOpsCliqChannelAdminEmails();
  for (const email of opsAdminEmails) emails.add(email);

  return Array.from(emails);
}

type CliqChannelMember = {
  user_id: string;
  email_id: string;
  user_role: string;
};

async function fetchCliqChannelMembers(token: string, channelId: string): Promise<CliqChannelMember[]> {
  const res = await fetch(`${cliqApiRoot()}/channels/${encodeURIComponent(channelId)}/members`, {
    method: "GET",
    headers: { Authorization: `Zoho-oauthtoken ${token}` },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    logger.warn({ channelId, status: res.status, body }, "[CLIQ] Failed to list channel members");
    return [];
  }
  const json = (await res.json().catch(() => null)) as { members?: CliqChannelMember[] } | null;
  return Array.isArray(json?.members) ? json.members : [];
}

async function addCliqChannelMembersByEmail(
  token: string,
  channelId: string | null,
  channelName: string,
  emails: string[],
): Promise<string | null> {
  if (emails.length === 0) return null;
  const addUrl = channelId
    ? `${cliqApiRoot()}/channels/${encodeURIComponent(channelId)}/members`
    : `${cliqApiRoot()}/channelsbyname/${encodeURIComponent(channelName)}/members`;
  const addRes = await fetch(addUrl, {
    method: "POST",
    headers: {
      Authorization: `Zoho-oauthtoken ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ email_ids: emails }),
  });
  if (!addRes.ok) {
    const body = await addRes.text().catch(() => "");
    return `Cliq add channel members failed (${addRes.status}): ${body}`;
  }
  return null;
}

async function setCliqChannelMemberRole(
  token: string,
  channelId: string,
  userId: string,
  role: "super_admin" | "admin" | "moderator" | "member",
): Promise<string | null> {
  const headers = {
    Authorization: `Zoho-oauthtoken ${token}`,
    "Content-Type": "application/json",
  };
  const body = JSON.stringify({ role });
  const urls = [
    `${cliqApiRoot()}/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(userId)}`,
    `${cliqApiRoot()}/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(userId)}/members`,
  ];
  const errors: string[] = [];
  for (const url of urls) {
    const res = await fetch(url, { method: "PUT", headers, body });
    if (res.ok) return null;
    const responseBody = await res.text().catch(() => "");
    errors.push(`${url} (${res.status}): ${responseBody}`);
  }
  return `Cliq update channel member role failed: ${errors.join(" | ")}`;
}

function combineCliqProvisionErrors(...errors: Array<string | null | undefined>): string | null {
  const combined = errors.filter((value): value is string => Boolean(value)).join(" | ");
  return combined || null;
}

async function alignCliqChannelRoles(
  token: string,
  channelId: string,
  channelName: string,
): Promise<string | null> {
  const superAdminEmail = getCliqChannelAdminEmail();
  const opsAdminEmails = await listOpsCliqChannelAdminEmails();
  const opsAdminSet = new Set(opsAdminEmails);

  const emailsToEnsure = new Set<string>();
  if (superAdminEmail) emailsToEnsure.add(superAdminEmail);
  for (const email of opsAdminEmails) emailsToEnsure.add(email);

  if (emailsToEnsure.size === 0) return null;

  const memberAddError = await addCliqChannelMembersByEmail(
    token,
    channelId,
    channelName,
    Array.from(emailsToEnsure),
  );
  if (memberAddError) {
    logger.warn({ channelId, channelName, memberAddError }, "[CLIQ] Could not ensure channel admin members");
  }

  const members = await fetchCliqChannelMembers(token, channelId);
  if (members.length === 0) {
    return memberAddError ?? "Could not resolve Cliq channel members for admin alignment";
  }

  const errors: string[] = [];
  if (memberAddError) errors.push(memberAddError);

  const emailToMember = new Map<string, CliqChannelMember>();
  for (const member of members) {
    const email = (member.email_id || "").trim().toLowerCase();
    if (email && member.user_id) emailToMember.set(email, member);
  }

  if (superAdminEmail) {
    const superMember = emailToMember.get(superAdminEmail);
    if (!superMember?.user_id) {
      errors.push(`Cliq channel super admin user not found: ${superAdminEmail}`);
    } else {
      const promoteError = await setCliqChannelMemberRole(token, channelId, superMember.user_id, "super_admin");
      if (promoteError) errors.push(promoteError);

      for (const member of members) {
        if (member.user_id === superMember.user_id) continue;
        if ((member.user_role || "").toLowerCase() !== "super_admin") continue;
        const email = (member.email_id || "").trim().toLowerCase();
        const newRole = opsAdminSet.has(email) ? "admin" : "member";
        const demoteError = await setCliqChannelMemberRole(token, channelId, member.user_id, newRole);
        if (demoteError) errors.push(demoteError);
      }
    }
  }

  for (const email of opsAdminEmails) {
    if (email === superAdminEmail) continue;
    const member = emailToMember.get(email);
    if (!member?.user_id) {
      errors.push(`Cliq channel admin user not found: ${email}`);
      continue;
    }
    const promoteError = await setCliqChannelMemberRole(token, channelId, member.user_id, "admin");
    if (promoteError) errors.push(promoteError);
  }

  for (const member of members) {
    const role = (member.user_role || "").toLowerCase();
    if (role !== "admin") continue;
    const email = (member.email_id || "").trim().toLowerCase();
    if (email === superAdminEmail) continue;
    if (opsAdminSet.has(email)) continue;
    const demoteError = await setCliqChannelMemberRole(token, channelId, member.user_id, "member");
    if (demoteError) errors.push(demoteError);
  }

  return errors.length > 0 ? errors.join(" | ") : null;
}

async function postCliqMessageToChannel(
  channelName: string,
  channelId: string | null,
  chatId: string | null,
  nameCandidates: string[],
  text: string,
): Promise<string | null> {
  const token = await getZohoCliqAccessToken();
  const headers = {
    Authorization: `Zoho-oauthtoken ${token}`,
    "Content-Type": "application/json",
  };
  const body = JSON.stringify({ text });
  const botName = getCliqBotUniqueName();
  const attempts: string[] = [];

  for (const name of nameCandidates) {
    await ensureCliqBotInChannel(name);
  }

  if (botName) {
    for (const name of nameCandidates) {
      const encoded = encodeURIComponent(name);
      attempts.push(
        `${cliqApiRoot()}/channelsbyname/${encoded}/message?bot_unique_name=${encodeURIComponent(botName)}`,
      );
    }
    if (channelId) {
      attempts.push(
        `${cliqApiRoot()}/channels/${encodeURIComponent(channelId)}/message?bot_unique_name=${encodeURIComponent(botName)}`,
      );
    }
  }

  if (chatId) {
    attempts.push(`${cliqApiRoot()}/chats/${encodeURIComponent(chatId)}/message`);
  }
  if (channelId) {
    attempts.push(`${cliqApiRoot()}/channels/${encodeURIComponent(channelId)}/message`);
  }
  for (const name of nameCandidates) {
    attempts.push(`${cliqApiRoot()}/channelsbyname/${encodeURIComponent(name)}/message`);
  }

  const errors: string[] = [];
  for (const url of attempts) {
    const res = await fetch(url, { method: "POST", headers, body });
    if (res.ok) {
      return parseCliqPostedMessageId(await res.json().catch(() => null));
    }
    const responseBody = await res.text().catch(() => "");
    errors.push(`${url} (${res.status}): ${responseBody}`);
    logger.warn({ url, status: res.status, body: responseBody }, "[CLIQ-PUSH] Channel message attempt failed");
  }

  throw new Error(`Cliq channel message failed: ${errors.join(" | ")}`);
}

async function resolveCliqChannelIdByName(token: string, channelName: string): Promise<string | null> {
  const url = `${cliqApiRoot()}/channels?name=${encodeURIComponent(channelName)}&limit=1`;
  const res = await fetch(url, {
    method: "GET",
    headers: { Authorization: `Zoho-oauthtoken ${token}` },
  });
  if (!res.ok) return null;
  const json = (await res.json().catch(() => null)) as any;
  const list =
    (Array.isArray(json?.channels) ? json.channels : null) ??
    (Array.isArray(json?.data) ? json.data : null) ??
    (Array.isArray(json) ? json : null) ??
    [];
  for (const item of list) {
    const resolved = parseCliqChannelLookup(item);
    if (resolved?.channelId) return resolved.channelId;
  }
  return null;
}

async function resolveCliqChannelByName(token: string, channelName: string): Promise<CliqChannelLookup | null> {
  const url = `${cliqApiRoot()}/channels?name=${encodeURIComponent(channelName)}&limit=1`;
  const res = await fetch(url, {
    method: "GET",
    headers: { Authorization: `Zoho-oauthtoken ${token}` },
  });
  if (!res.ok) return null;
  const json = (await res.json().catch(() => null)) as any;
  const list =
    (Array.isArray(json?.channels) ? json.channels : null) ??
    (Array.isArray(json?.data) ? json.data : null) ??
    (Array.isArray(json) ? json : null) ??
    [];
  for (const item of list) {
    const resolved = parseCliqChannelLookup(item);
    if (resolved) return resolved;
  }
  return null;
}

async function resolveCliqChannelById(token: string, channelId: string): Promise<CliqChannelLookup | null> {
  const url = `${cliqApiRoot()}/channels/${encodeURIComponent(channelId)}`;
  const res = await fetch(url, {
    method: "GET",
    headers: { Authorization: `Zoho-oauthtoken ${token}` },
  });
  if (!res.ok) return null;
  const json = (await res.json().catch(() => null)) as any;
  return parseCliqChannelLookup(json);
}

function cliqChannelMatchesJobNumber(channel: CliqChannelLookup, jobNumber: string): boolean {
  const prefix = `${jobNumber}-`.toLowerCase();
  const labels = [channel.displayName, channel.channelName].filter(Boolean) as string[];
  return labels.some((label) =>
    normalizeCliqChannelDisplayName(label).toLowerCase().startsWith(prefix),
  );
}

async function listCliqChannelsForJobNumber(token: string, job: JobRow): Promise<CliqChannelLookup[]> {
  const jobNum = extractCliqJobNumber(job);
  if (!jobNum) return [];
  const url = `${cliqApiRoot()}/channels?name=${encodeURIComponent(jobNum)}&limit=50`;
  const res = await fetch(url, {
    method: "GET",
    headers: { Authorization: `Zoho-oauthtoken ${token}` },
  });
  if (!res.ok) return [];
  const json = (await res.json().catch(() => null)) as any;
  const list =
    (Array.isArray(json?.channels) ? json.channels : null) ??
    (Array.isArray(json?.data) ? json.data : null) ??
    (Array.isArray(json) ? json : null) ??
    [];
  const results: CliqChannelLookup[] = [];
  for (const item of list) {
    const resolved = parseCliqChannelLookup(item);
    if (resolved && cliqChannelMatchesJobNumber(resolved, jobNum)) results.push(resolved);
  }
  if (results.length > 0) return results;
  return scanCliqChannelsForJobNumber(token, jobNum);
}

async function scanCliqChannelsForJobNumber(token: string, jobNum: string): Promise<CliqChannelLookup[]> {
  const results: CliqChannelLookup[] = [];
  let nextToken: string | null = null;
  for (let page = 0; page < 20; page++) {
    const qs = new URLSearchParams({ limit: "100" });
    if (nextToken) qs.set("next_token", nextToken);
    const res = await fetch(`${cliqApiRoot()}/channels?${qs.toString()}`, {
      method: "GET",
      headers: { Authorization: `Zoho-oauthtoken ${token}` },
    });
    if (!res.ok) break;
    const json = (await res.json().catch(() => null)) as any;
    const list =
      (Array.isArray(json?.channels) ? json.channels : null) ??
      (Array.isArray(json?.data) ? json.data : null) ??
      (Array.isArray(json) ? json : null) ??
      [];
    for (const item of list) {
      const resolved = parseCliqChannelLookup(item);
      if (resolved && cliqChannelMatchesJobNumber(resolved, jobNum)) results.push(resolved);
    }
    if (results.length > 0) return results;
    nextToken = typeof json?.next_token === "string" && json.next_token ? json.next_token : null;
    if (json?.has_more !== true || !nextToken) break;
  }
  return results;
}

function pickCanonicalCliqChannel(
  matches: CliqChannelLookup[],
  preferredChannelId: string | null,
  storedChannelName: string,
  expectedDisplayName: string,
): CliqChannelLookup | null {
  if (matches.length === 0) return null;
  if (preferredChannelId) {
    const byId = matches.find((m) => m.channelId === preferredChannelId);
    if (byId) return byId;
  }
  const storedNorm = normalizeCliqChannelDisplayName(storedChannelName).toLowerCase();
  const byStored = matches.find((m) => {
    const display = normalizeCliqChannelDisplayName(m.displayName ?? m.channelName ?? "").toLowerCase();
    const unique = (m.channelName ?? "").toLowerCase();
    return display === storedNorm || unique === storedChannelName.toLowerCase();
  });
  if (byStored) return byStored;
  if (matches.length > 1) {
    const expectedNorm = normalizeCliqChannelDisplayName(expectedDisplayName).toLowerCase();
    const originals = matches.filter((m) => {
      const display = normalizeCliqChannelDisplayName(m.displayName ?? m.channelName ?? "").toLowerCase();
      return display !== expectedNorm;
    });
    if (originals.length >= 1) {
      return originals.find((m) => m.channelId) ?? originals[0] ?? null;
    }
  }
  return matches.find((m) => m.channelId) ?? matches[0] ?? null;
}

async function resolveCliqChannelForJob(
  token: string,
  job: JobRow,
  stored: { channelName: string; channelId: string | null },
): Promise<CliqChannelLookup | null> {
  const expectedDisplayName = computeCliqChannelName(job);
  if (stored.channelId) {
    const byId = await resolveCliqChannelById(token, stored.channelId);
    if (byId) return byId;
  }
  for (const candidate of uniqueChannelNameCandidates(stored.channelName, job)) {
    const byName = await resolveCliqChannelByName(token, candidate);
    if (byName?.channelId || byName?.channelName || byName?.chatId) return byName;
  }
  const prefixMatches = await listCliqChannelsForJobNumber(token, job);
  return pickCanonicalCliqChannel(prefixMatches, stored.channelId, stored.channelName, expectedDisplayName);
}

async function deleteCliqChannel(token: string, channelId: string): Promise<boolean> {
  const res = await fetch(`${cliqApiRoot()}/channels/${encodeURIComponent(channelId)}`, {
    method: "DELETE",
    headers: { Authorization: `Zoho-oauthtoken ${token}` },
  });
  return res.ok;
}

async function removeDuplicateCliqJobChannels(
  token: string,
  job: JobRow,
  canonicalChannelId: string | null,
): Promise<void> {
  if (!canonicalChannelId) return;
  const matches = await listCliqChannelsForJobNumber(token, job);
  for (const dup of matches) {
    if (!dup.channelId || dup.channelId === canonicalChannelId) continue;
    const deleted = await deleteCliqChannel(token, dup.channelId);
    if (deleted) {
      logger.info({ jobId: job.id, duplicateChannelId: dup.channelId }, "[CLIQ] Removed duplicate job channel");
    } else {
      logger.warn({ jobId: job.id, duplicateChannelId: dup.channelId }, "[CLIQ] Could not remove duplicate job channel");
    }
  }
}

async function getJobCliqChannelStatus(jobId: string): Promise<string | null> {
  const rows = await db.execute(sql`
    SELECT status FROM job_cliq_channels WHERE job_id = ${jobId} LIMIT 1
  `);
  const row = (rows as { rows?: Array<{ status: string }> }).rows?.[0];
  return row?.status ?? null;
}

async function finalizeExistingCliqJobChannel(
  token: string,
  job: JobRow,
  existingChannel: CliqChannelLookup,
  fallbackChannelName: string,
  participantEmails: string[],
): Promise<void> {
  const priorStatus = await getJobCliqChannelStatus(job.id);
  const expectedDisplayName = computeCliqChannelName(job);
  const channelId = existingChannel.channelId;
  const createdChannelName = existingChannel.channelName ?? fallbackChannelName;
  const createdChannelUrl =
    existingChannel.channelUrl ??
    computeCliqChatUrl(existingChannel.chatId) ??
    computeCliqChannelUrl(createdChannelName);
  const discoveredChatId = existingChannel.chatId ?? null;

  if (channelId) {
    await removeDuplicateCliqJobChannels(token, job, channelId);
  }

  const renameError = channelId
    ? await syncCliqChannelDisplayName(token, channelId, expectedDisplayName)
    : null;

  await db.execute(sql`
    UPDATE job_cliq_channels
    SET channel_name = ${createdChannelName},
        channel_id = ${channelId},
        chat_id = ${discoveredChatId},
        channel_url = ${createdChannelUrl},
        updated_at = now()
    WHERE job_id = ${job.id}
  `);

  await ensureCliqBotInChannel(createdChannelName);

  const memberAddError =
    participantEmails.length > 0 && channelId
      ? await addCliqChannelMembersByEmail(token, channelId, createdChannelName, participantEmails)
      : null;
  const adminAlignError = channelId
    ? await alignCliqChannelRoles(token, channelId, createdChannelName)
    : null;

  await db.execute(sql`
    UPDATE job_cliq_channels
    SET channel_url = ${createdChannelUrl},
        chat_id = ${discoveredChatId},
        status = 'active',
        last_error = ${combineCliqProvisionErrors(renameError, memberAddError, adminAlignError)},
        updated_at = now()
    WHERE job_id = ${job.id}
  `);

  if (priorStatus !== "active") {
    void notifyCliqChannelReady(job, expectedDisplayName).catch((err) => {
      logger.warn({ err, jobId: job.id }, "Failed to notify job members about Cliq channel");
    });
  }
}

async function syncCliqChannelDisplayName(
  token: string,
  channelId: string,
  expectedDisplayName: string,
): Promise<string | null> {
  const resolved = await resolveCliqChannelById(token, channelId);
  const currentDisplayName = resolved?.displayName ?? resolved?.channelName;
  if (cliqChannelDisplayNamesMatch(currentDisplayName, expectedDisplayName)) {
    return null;
  }

  const name = normalizeCliqChannelDisplayName(expectedDisplayName);
  const res = await fetch(`${cliqApiRoot()}/channels/${encodeURIComponent(channelId)}`, {
    method: "PUT",
    headers: {
      Authorization: `Zoho-oauthtoken ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    return `Cliq update channel name failed (${res.status}): ${body}`;
  }
  logger.info({ channelId, name }, "[CLIQ] Updated channel display name");
  return null;
}

async function postCliqMessageViaWebhook(text: string): Promise<void> {
  const webhookUrl = process.env.ZOHO_CLIQ_WEBHOOK_URL;
  if (!webhookUrl) throw new Error("ZOHO_CLIQ_WEBHOOK_URL is not set");
  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Cliq webhook failed (${res.status}): ${body}`);
  }
}

async function listJobParticipantIds(job: JobRow): Promise<string[]> {
  const ids = new Set<string>();
  if (job.assigneeId) ids.add(job.assigneeId);
  if (job.supervisorId) ids.add(job.supervisorId);
  if (job.coordinatorId) ids.add(job.coordinatorId);
  if (job.createdById) ids.add(job.createdById);

  await ensureJobMembersSchema();
  const memberRows = await db
    .select({ userId: jobMembers.userId })
    .from(jobMembers)
    .where(eq(jobMembers.jobId, job.id));
  for (const m of memberRows) ids.add(m.userId);

  const admins = await db
    .select({ id: users.id })
    .from(users)
    .where(inArray(users.role, ["super-admin", "admin"] as any));
  for (const a of admins) ids.add(a.id);

  return Array.from(ids);
}

async function findJobByCliqChannel(channelId: string | null, channelName: string): Promise<JobWithRefs | null> {
  await ensureJobCliqSchema();
  const rows = channelId
    ? await db.execute(sql`
        SELECT job_id
        FROM job_cliq_channels
        WHERE channel_id = ${channelId}
           OR lower(channel_name) = lower(${channelName})
        LIMIT 1
      `)
    : await db.execute(sql`
        SELECT job_id
        FROM job_cliq_channels
        WHERE lower(channel_name) = lower(${channelName})
        LIMIT 1
      `);
  const row = ((rows as any).rows ?? [])[0] as { job_id?: string } | undefined;
  if (!row?.job_id) return null;
  return loadJob(row.job_id);
}


async function findRecentJobMessage(jobId: string, userId: string, text: string): Promise<{
  id: string;
  created_at: string;
} | null> {
  const rows = await db.execute(sql`
    SELECT id, created_at
    FROM job_messages
    WHERE job_id = ${jobId}
      AND user_id = ${userId}
      AND text = ${text}
      AND created_at > now() - interval '2 minutes'
    ORDER BY created_at DESC
    LIMIT 1
  `);
  return (((rows as any).rows ?? [])[0] as { id: string; created_at: string } | undefined) ?? null;
}

type UpsertJobMessageSyncOptions = {
  jobId: string;
  jobMessageId: string;
  source: MessageSource;
  direction: "inbound" | "outbound";
  externalMessageId?: string | null;
  externalChannelId?: string | null;
  externalChannelName?: string | null;
  senderEmail?: string | null;
  payload?: unknown;
  deliveryStatus: MessageDeliveryState;
  lastError?: string | null;
};

async function upsertJobMessageSync({
  jobId,
  jobMessageId,
  source,
  direction,
  externalMessageId = null,
  externalChannelId = null,
  externalChannelName = null,
  senderEmail = null,
  payload = null,
  deliveryStatus,
  lastError = null,
}: UpsertJobMessageSyncOptions): Promise<void> {
  await ensureJobMessageSyncSchema();
  await db.execute(sql`
    INSERT INTO job_message_sync (
      id,
      job_id,
      job_message_id,
      source,
      direction,
      external_message_id,
      external_channel_id,
      external_channel_name,
      sender_email,
      delivery_status,
      last_error,
      payload,
      created_at,
      updated_at
    )
    VALUES (
      ${randomUUID()},
      ${jobId},
      ${jobMessageId},
      ${source},
      ${direction},
      ${externalMessageId},
      ${externalChannelId},
      ${externalChannelName},
      ${senderEmail},
      ${deliveryStatus},
      ${lastError},
      ${payload == null ? null : JSON.stringify(payload)},
      now(),
      now()
    )
    ON CONFLICT (job_message_id) DO UPDATE
    SET source = EXCLUDED.source,
        direction = EXCLUDED.direction,
        external_message_id = EXCLUDED.external_message_id,
        external_channel_id = EXCLUDED.external_channel_id,
        external_channel_name = EXCLUDED.external_channel_name,
        sender_email = EXCLUDED.sender_email,
        delivery_status = EXCLUDED.delivery_status,
        last_error = EXCLUDED.last_error,
        payload = EXCLUDED.payload,
        updated_at = now()
  `);
}

type CreateStoredJobMessageOptions = {
  job: JobRow;
  actor: Pick<UserRow, "id" | "name">;
  text: string;
  pushToCliq?: boolean;
  externalSource?: MessageSource | null;
  externalMessageId?: string | null;
  externalChannelId?: string | null;
  externalChannelName?: string | null;
  senderEmail?: string | null;
  rawPayload?: unknown;
};

async function createStoredJobMessage({
  job,
  actor,
  text,
  pushToCliq = false,
  externalSource = null,
  externalMessageId = null,
  externalChannelId = null,
  externalChannelName = null,
  senderEmail = null,
  rawPayload = null,
}: CreateStoredJobMessageOptions): Promise<{
  id: string;
  text: string;
  createdAt: string;
  user: { id: string; name: string };
  duplicate: boolean;
  source: MessageSource;
  deliveryState: MessageDeliveryState;
  deliveryError?: string | null;
}> {
  const cleanText = text.trim();
  if (!cleanText) throw new Error("text is required");

  await ensureJobMessagesSchema();
  await ensureJobMessageSyncSchema();

  if (externalSource && externalMessageId) {
    const existing = await db.execute(sql`
      SELECT id
      FROM job_message_sync
      WHERE source = ${externalSource}
        AND external_message_id = ${externalMessageId}
      LIMIT 1
    `);
    const existingRow = ((existing as any).rows ?? [])[0] as { id?: string } | undefined;
    if (existingRow?.id) {
      const recent = await findRecentJobMessage(job.id, actor.id, cleanText);
      return {
        id: recent?.id ?? existingRow.id,
        text: cleanText,
        createdAt: recent?.created_at ?? new Date().toISOString(),
        user: { id: actor.id, name: actor.name },
        duplicate: true,
        source: externalSource,
        deliveryState: "received",
      };
    }
  }

  const msgId = randomUUID();
  const inserted = await db.execute(sql`
    INSERT INTO job_messages (id, job_id, user_id, text)
    VALUES (${msgId}, ${job.id}, ${actor.id}, ${cleanText})
    RETURNING id, created_at
  `);
  const insertedRow = ((inserted as any).rows ?? [])[0] as
    | { id: string; created_at: string }
    | undefined;
  const createdAt = insertedRow?.created_at ?? new Date().toISOString();

  await db.execute(sql`
    UPDATE jobs
    SET updated_at = now()
    WHERE id = ${job.id}
  `);

  const source: MessageSource = externalSource ?? "app";
  const initialDeliveryState: MessageDeliveryState = externalSource ? "received" : "local_only";
  await upsertJobMessageSync({
    jobId: job.id,
    jobMessageId: msgId,
    source,
    direction: externalSource ? "inbound" : "outbound",
    externalMessageId,
    externalChannelId,
    externalChannelName,
    senderEmail,
    payload: rawPayload,
    deliveryStatus: initialDeliveryState,
  });

  try {
    const title = `New message on ${jobDisplayNumber(job)}`;
    const description = `${job.title} — ${actor.name}: ${previewText(cleanText)}`;

    await notifyJobManagers({
      jobId: job.id,
      supervisorId: job.supervisorId,
      actorId: actor.id,
      title,
      description,
      type: "job_message",
    });

    const workerIds = new Set<string>();
    if (job.assigneeId) workerIds.add(job.assigneeId);
    await ensureJobMembersSchema();
    const memberRows = await db
      .select({ userId: jobMembers.userId })
      .from(jobMembers)
      .where(eq(jobMembers.jobId, job.id));
    for (const m of memberRows) workerIds.add(m.userId);
    workerIds.delete(actor.id);
    if (job.supervisorId) workerIds.delete(job.supervisorId);

    for (const userId of workerIds) {
      await createNotification({
        userId,
        jobId: job.id,
        title,
        description,
        type: "job_message",
      });
    }
  } catch (err) {
    logger.warn({ err, jobId: job.id }, "Failed to create in-app message notifications");
  }

  logger.debug({ pushToCliq }, "[CLIQ-DEBUG] Checking pushToCliq condition"); // <-- ADD THIS LINE

  let deliveryState: MessageDeliveryState = initialDeliveryState;
  let deliveryError: string | null = null;

  if (pushToCliq) {
    const prefix = `JOB-${job.jobNumber?.trim() || job.serial} - ${job.title}`;
    const payload = `${prefix}\nVivid OPS (${actor.name}): ${cleanText}`;
    logger.info({ jobId: job.id, channelName: computeCliqChannelName(job) }, "[CLIQ-PUSH] Attempting to push message to Zoho Cliq");
    try {
      let ch = await getOrCreateJobCliqChannel(job);
      if (ch.status !== "active") {
        logger.info({ jobId: job.id, status: ch.status }, "[CLIQ-PUSH] Channel not active, provisioning first");
        await provisionCliqChannelForJob(job);
        ch = await getOrCreateJobCliqChannel(job);
      }
      ch = await refreshJobCliqChannelForPush(job, ch);
      const nameCandidates = uniqueChannelNameCandidates(ch.channelName, job);
      const externalId = await postCliqMessageToChannel(
        ch.channelName,
        ch.channelId,
        ch.chatId,
        nameCandidates,
        payload,
      );
      await upsertJobMessageSync({
        jobId: job.id,
        jobMessageId: msgId,
        source: "app",
        direction: "outbound",
        externalMessageId: externalId,
        externalChannelId: ch.channelId ?? ch.chatId,
        externalChannelName: ch.channelName,
        senderEmail: null,
        payload: { text: payload, chatId: ch.chatId },
        deliveryStatus: "sent",
      });
      deliveryState = "sent";
      logger.info(
        { jobId: job.id, channel: ch.channelName, channelId: ch.channelId, chatId: ch.chatId },
        "[CLIQ-PUSH] Successfully pushed message to job channel",
      );
    } catch (errToken) {
      const errMessage = errToken instanceof Error ? errToken.message : String(errToken);
      logger.error({ err: errMessage, jobId: job.id }, "[CLIQ-PUSH] Failed to send message to job channel");
      await upsertJobMessageSync({
        jobId: job.id,
        jobMessageId: msgId,
        source: "app",
        direction: "outbound",
        externalChannelName: computeCliqChannelName(job),
        senderEmail: null,
        payload: { text: payload },
        deliveryStatus: "failed",
        lastError: errMessage,
      });
      deliveryState = "failed";
      deliveryError = errMessage;
    }
  }

  return {
    id: msgId,
    text: cleanText,
    createdAt,
    user: { id: actor.id, name: actor.name },
    duplicate: false,
    source,
    deliveryState,
    deliveryError,
  };
}

function getCliqSyncSecret(): string {
  return (process.env.ZOHO_CLIQ_SYNC_SECRET || "").trim();
}

type IncomingCliqMessage = {
  channelId: string | null;
  channelName: string;
  text: string;
  senderEmail: string;
  senderName: string;
  externalMessageId: string | null;
  createdAt: Date | null;
  rawPayload: unknown;
};

function parseIncomingCliqMessage(payload: unknown): IncomingCliqMessage | null {
  if (!payload || typeof payload !== "object") return null;
  const obj = payload as Record<string, any>;

  const pickString = (...values: unknown[]): string => {
    for (const v of values) {
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
  };

  const channelId = pickString(
    obj.channelId,
    obj.channel_id,
    obj.channel?.id,
    obj.channel?.channel_id,
    obj.data?.channel_id,
    obj.data?.channelId,
  );
  const channelName = pickString(
    obj.channelName,
    obj.channel_name,
    obj.channel_unique_name,
    obj.channel?.name,
    obj.channel?.unique_name,
    obj.channel?.channel_unique_name,
    obj.data?.channel_unique_name,
    obj.data?.channelName,
    obj.data?.channel_name,
  );
  const messageObj =
    obj.message && typeof obj.message === "object" ? (obj.message as Record<string, unknown>) : null;
  const messageContent =
    messageObj?.content && typeof messageObj.content === "object"
      ? (messageObj.content as Record<string, unknown>)
      : null;

  const text =
    pickString(
      obj.text,
      typeof obj.message === "string" ? obj.message : "",
      obj.message_text,
      obj.data?.message,
      obj.data?.text,
      messageObj?.text,
      messageContent?.comment,
      messageContent?.text,
    ) ||
    (inboundCliqHasAttachment(payload) ? "Shared a file" : "");

  const senderEmail = pickString(
    obj.senderEmail,
    obj.sender_email,
    obj.email,
    obj.user?.email,
    obj.user?.email_id,
    obj.sender?.email,
    obj.sender?.email_id,
    messageObj?.sender?.email,
    (messageObj?.sender as Record<string, unknown> | undefined)?.email_id,
  ).toLowerCase();
  const senderName = pickString(
    obj.senderName,
    obj.sender_name,
    obj.user?.name,
    obj.user?.first_name && obj.user?.last_name
      ? `${obj.user.first_name} ${obj.user.last_name}`
      : "",
    obj.sender?.name,
    obj.name,
    messageObj?.sender?.name,
    (messageObj?.sender as Record<string, unknown> | undefined)?.first_name,
  );
  const externalMessageId = pickString(
    obj.externalMessageId,
    obj.external_message_id,
    obj.messageId,
    obj.message_id,
    obj.data?.message_id,
    messageObj?.id,
    messageObj?.message_id,
  );

  if (!channelId && !channelName) return null;
  if (!text && !inboundCliqHasAttachment(payload)) return null;
  return {
    channelId: channelId || null,
    channelName,
    text,
    senderEmail,
    senderName: senderName || senderEmail || "Cliq user",
    externalMessageId: externalMessageId || null,
    createdAt: parseCliqCreatedAt(payload) ?? parseCliqCreatedAt(messageObj),
    rawPayload: payload,
  };
}

async function markJobCliqStatus(jobId: string, status: string, lastError: string | null): Promise<void> {
  await ensureJobCliqSchema();
  await db.execute(sql`
    UPDATE job_cliq_channels
    SET status = ${status},
        last_error = ${lastError},
        updated_at = now()
    WHERE job_id = ${jobId}
  `);
}

async function provisionCliqChannelForJob(job: JobRow): Promise<void> {
  const ch = await getOrCreateJobCliqChannel(job);
  const expectedDisplayName = computeCliqChannelName(job);
  let token = "";
  try {
    token = await getZohoCliqAccessToken();
  } catch (err) {
    await markJobCliqStatus(
      job.id,
      "manual",
      err instanceof Error ? err.message : String(err),
    );
    return;
  }

  const participantEmails = await listCliqChannelMemberEmails(job);

  await markJobCliqStatus(job.id, "provisioning", null);

  const existingChannel = await resolveCliqChannelForJob(token, job, {
    channelName: ch.channelName,
    channelId: ch.channelId,
  });

  if (existingChannel?.channelId || existingChannel?.channelName || existingChannel?.chatId) {
    await finalizeExistingCliqJobChannel(token, job, existingChannel, ch.channelName, participantEmails);
    return;
  }

  const rawLevel = (process.env.ZOHO_CLIQ_CHANNEL_LEVEL || "private").trim().toLowerCase();
  const level =
    rawLevel === "organization" || rawLevel === "team" || rawLevel === "private" || rawLevel === "external"
      ? rawLevel
      : "private";

  const createBody: Record<string, unknown> = {
    level,
    name: expectedDisplayName,
    description: `Job channel for ${expectedDisplayName}`,
  };
  if (level === "private" && participantEmails.length > 0) {
    createBody.email_ids = participantEmails;
  }

  const createRes = await fetch(`${cliqApiRoot()}/channels`, {
    method: "POST",
    headers: {
      Authorization: `Zoho-oauthtoken ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(createBody),
  });
  if (!createRes.ok) {
    const body = await createRes.text().catch(() => "");
    throw new Error(`Cliq create channel failed (${createRes.status}): ${body}`);
  }

  const createJson = (await createRes.json().catch(() => null)) as any;
  const discoveredChannelId =
    pickString(createJson?.data?.channel_id) ??
    pickString(createJson?.data?.channelId) ??
    pickString(createJson?.channel_id) ??
    pickString(createJson?.channelId);
  const discoveredChatId =
    pickString(createJson?.data?.chat_id) ??
    pickString(createJson?.data?.chatId) ??
    pickString(createJson?.chat_id) ??
    pickString(createJson?.chatId);
  const discoveredName =
    pickString(createJson?.data?.unique_name) ??
    pickString(createJson?.data?.channel_unique_name) ??
    pickString(createJson?.data?.name) ??
    pickString(createJson?.data?.uniqueName) ??
    pickString(createJson?.unique_name) ??
    pickString(createJson?.name);
  const createdChannelName = discoveredName ?? expectedDisplayName;
  const createdChannelUrl =
    computeCliqChatUrl(discoveredChatId) ??
    pickString(createJson?.data?.permalink) ??
    pickString(createJson?.data?.channel_url) ??
    pickString(createJson?.data?.url) ??
    pickString(createJson?.data?.web_url) ??
    pickString(createJson?.permalink) ??
    pickString(createJson?.url) ??
    pickString(createJson?.web_url) ??
    computeCliqChannelUrl(createdChannelName);

  const createdLookup: CliqChannelLookup = {
    channelId: discoveredChannelId,
    channelName: createdChannelName,
    displayName: expectedDisplayName,
    channelUrl: createdChannelUrl,
    chatId: discoveredChatId,
  };
  await finalizeExistingCliqJobChannel(token, job, createdLookup, ch.channelName, participantEmails);
}

router.get("/communication/unread-counts", requireAuth, async (req, res) => {
  try {
    const actor = req.session!.user;
    const counts = await getCommunicationUnreadCounts(actor);
    return res.json({ counts });
  } catch (err) {
    logger.error({ err }, "Failed to fetch communication unread counts");
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/jobs", requireAuth, async (req, res) => {
  await ensureJobWriteSchema();
  const actor = req.session!.user;
  const scope = typeof (req.query as any)?.for === "string" ? String((req.query as any).for) : "";
  const forCommunication = scope === "communication";
  const q = selectJoined();
  let rows;
  if (actor.role === "supervisor") {
    await ensureLegacySupervisorAssignments();
  }
  if (actor.role === "super-admin" || actor.role === "admin") {
    rows = await q.orderBy(desc(jobs.createdAt));
  } else if (actor.role === "supervisor") {
    rows = await q.where(eq(jobs.supervisorId, actor.id)).orderBy(desc(jobs.createdAt));
  } else if (actor.role === "coordinator") {
    rows = await q.where(eq(jobs.coordinatorId, actor.id)).orderBy(desc(jobs.createdAt));
  } else {
    await ensureJobMembersSchema();
    const memberRows = await db
      .select({ jobId: jobMembers.jobId })
      .from(jobMembers)
      .where(eq(jobMembers.userId, actor.id));
    const memberJobIds = memberRows.map((r) => r.jobId);
    if (forCommunication) {
      rows =
        memberJobIds.length === 0
          ? await q.where(eq(jobs.assigneeId, actor.id)).orderBy(desc(jobs.createdAt))
          : await q
              .where(or(eq(jobs.assigneeId, actor.id), inArray(jobs.id, memberJobIds)))
              .orderBy(desc(jobs.createdAt));
    } else {
      rows =
        memberJobIds.length === 0
          ? await q.where(eq(jobs.assigneeId, actor.id)).orderBy(desc(jobs.createdAt))
          : await q
              .where(or(eq(jobs.assigneeId, actor.id), inArray(jobs.id, memberJobIds)))
              .orderBy(desc(jobs.createdAt));
    }
  }
  const jobIds = rows.map((r: any) => r.job.id as string);
  let membersByJob = new Map<string, UserRef[]>();
  try {
    membersByJob = await loadExtraMembersByJobIds(jobIds);
  } catch (err) {
    logger.warn({ err }, "Failed to load job members for list");
  }
  let lastMessageAtByJob = new Map<string, string>();
  try {
    lastMessageAtByJob = await loadLastMessageAtByJobIds(jobIds);
  } catch (err) {
    logger.warn({ err }, "Failed to load last message timestamps for jobs");
  }
  return res.json(
    rows.map((r: any) => {
      const assignee = r.assignee?.id ? r.assignee : null;
      const supervisor = r.supervisor?.id ? r.supervisor : null;
      const coordinator = r.coordinator?.id ? r.coordinator : null;
      const pub = rowToPublic(
        { job: r.job, assignee, supervisor, coordinator },
        membersByJob.get(r.job.id) ?? [],
      );
      const lastMessageAt = lastMessageAtByJob.get(r.job.id) ?? null;
      return lastMessageAt ? { ...pub, lastMessageAt } : pub;
    }),
  );
});

const creatorRole = requireRole("super-admin", "admin", "supervisor");

router.get("/jobs/next-number", creatorRole, async (_req, res) => {
  try {
    await ensureJobWriteSchema();
    const jobNumber = await peekNextJobNumber();
    return res.json({ jobNumber });
  } catch (err) {
    logger.error({ err }, "Failed to peek next job number");
    return res.status(500).json({ error: "Failed to generate job number" });
  }
});

router.post("/jobs", creatorRole, async (req, res) => {
  try {
    await ensureJobWriteSchema();

    const parsed = CreateJobBody.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid job data" });
    }
    const actor = req.session!.user;
    const body = parsed.data;
    let jobNumber = normalizeJobNumber(body.jobNumber);

    if (!jobNumber) {
      jobNumber = await allocateNextJobNumber();
    }

    // Validate referenced users exist and are active.
    const refIds = [body.assigneeId, body.supervisorId, body.coordinatorId].filter(
      (x): x is string => typeof x === "string" && x.length > 0,
    );
    if (refIds.length > 0) {
      const found = await db
        .select({ id: users.id, status: users.status, role: users.role })
        .from(users)
        .where(inArray(users.id, refIds));
      if (found.length !== new Set(refIds).size) {
        return res.status(400).json({ error: "Assignee, supervisor, or coordinator not found" });
      }
      if (found.some((u) => u.status !== "active")) {
        return res
          .status(400)
          .json({ error: "Cannot assign an inactive user" });
      }
      if (
        body.assigneeId &&
        found.some((u) => u.id === body.assigneeId && u.role !== "user")
      ) {
        return res.status(400).json({ error: "Assignee must be a worker" });
      }
      if (
        body.supervisorId &&
        found.some((u) => u.id === body.supervisorId && u.role !== "supervisor")
      ) {
        return res.status(400).json({ error: "Supervisor must have supervisor role" });
      }
      if (
        body.coordinatorId &&
        found.some((u) => u.id === body.coordinatorId && u.role !== "coordinator")
      ) {
        return res.status(400).json({ error: "Coordinator must have coordinator role" });
      }
    }

    if (jobNumber) {
      try {
        if (await isJobNumberTaken(jobNumber)) {
          return res.status(400).json({ error: "Job number already exists" });
        }
      } catch (err) {
        logger.warn({ err, jobNumber }, "Failed to check job number uniqueness");
      }
    }

    // Supervisors creating jobs become the supervisor by default.
    const supervisorId =
      body.supervisorId ?? (actor.role === "supervisor" ? actor.id : null);

    const insertValues = {
      jobNumber,
      title: body.title,
      client: body.client,
      address: body.address ?? null,
      description: body.description ?? null,
      priority: body.priority ?? "medium",
      assigneeId: body.assigneeId ?? null,
      supervisorId,
      coordinatorId: body.coordinatorId ?? null,
      createdById: actor.id,
      dueDate: body.dueDate ? new Date(body.dueDate) : null,
      estimatedTime: body.estimatedTime?.trim() ? body.estimatedTime.trim() : null,
      startDate: null,
      eta: body.eta ? new Date(body.eta) : null,
      wind: body.wind ?? null,
      incomingDate: body.incomingDate ? new Date(body.incomingDate) : null,
      remarks: body.remarks?.trim() ? body.remarks.trim() : null,
      comments: body.comments?.trim() ? body.comments.trim() : null,
    };

    let created: JobRow | undefined;
    try {
      [created] = await db.insert(jobs).values(insertValues).returning();
    } catch (insertErr) {
      const message = insertErr instanceof Error ? insertErr.message : String(insertErr);
      if (jobNumber && /job_number/i.test(message)) {
        logger.warn({ err: insertErr }, "Retrying job insert without job_number column");
        const { jobNumber: _ignored, ...withoutJobNumber } = insertValues;
        [created] = await db.insert(jobs).values(withoutJobNumber).returning();
      } else {
        throw insertErr;
      }
    }

    if (!created) {
      return res.status(500).json({ error: "Failed to create job record" });
    }

    await applyBuilderSpecsToJob(created.id, created.client);

    const full = await loadJob(created.id);
    if (!full) {
      return res.status(500).json({ error: "Job was created but could not be loaded" });
    }

    // Notify Assignee
    if (full.job.assigneeId) {
      await createNotification({
        userId: full.job.assigneeId,
        jobId: full.job.id,
        title: `New Job Assigned: ${full.job.title}`,
        description: `You have been assigned to a new job: ${full.job.title} for ${full.job.client}. Due Date: ${full.job.dueDate ? new Date(full.job.dueDate).toLocaleDateString() : "Not set"}`,
        type: "assigned"
      });
    }
    // Notify Supervisor
    if (full.job.supervisorId) {
      await createNotification({
        userId: full.job.supervisorId,
        jobId: full.job.id,
        title: `New Job for Supervision: ${full.job.title}`,
        description: `A new job has been assigned to your team: ${full.job.title} for ${full.job.client}. Assigned to: ${full.assignee?.name ?? "Unassigned"}`,
        type: "assigned"
      });
    }
    // Notify Coordinator (optional — informational only)
    if (full.job.coordinatorId) {
      await createNotification({
        userId: full.job.coordinatorId,
        jobId: full.job.id,
        title: `Job coordination: ${full.job.title}`,
        description: `You were added as coordinator on ${full.job.title} for ${full.job.client}. You can view updates; approval is handled by the supervisor.`,
        type: "assigned",
      });
    }

    const number = jobDisplayNumber(full.job);
    await notifyAdminAndSuperAdminPeers({
      actorId: actor.id,
      jobId: full.job.id,
      type: "admin_ops",
      title: `Job created by ${actor.name}`,
      description: `${adminActorLabel(actor)} created ${number} · ${full.job.title} for ${full.job.client}.`,
    });

    void getOrCreateJobCliqChannel(full.job).catch((err) => {
      logger.warn({ err, jobId: full.job.id }, "Failed to initialize job Cliq channel metadata");
    });
    void provisionCliqChannelForJob(full.job).catch((err) => {
      void markJobCliqStatus(full.job.id, "failed", err instanceof Error ? err.message : String(err)).catch(() => {});
      logger.warn({ err, jobId: full.job.id }, "Failed to provision Cliq channel");
    });

    return res.status(201).json(await toPublicWithAssignees(full));
  } catch (err) {
    logger.error({ err }, "Failed to create job");
    return res.status(500).json({ error: "Failed to create job" });
  }
});

router.get("/jobs/:id", requireAuth, async (req, res) => {
  const id = req.params.id as string;
  let full = await loadJob(id);
  if (!full) return res.status(404).json({ error: "Job not found" });
  if (!(await canViewJob(req.session!.user, full.job))) {
    return res.status(403).json({ error: "You cannot view this job" });
  }
  full = await healOrphanedSupervisorReviewStatus(full);
  return res.json(await toPublicWithAssignees(full));
});

router.post("/jobs/:id/start-work", requireAuth, async (req, res) => {
  const id = req.params.id as string;
  const actor = req.session!.user;
  const full = await loadJob(id);
  if (!full) return res.status(404).json({ error: "Job not found" });
  if (!(await canViewJob(actor, full.job))) {
    return res.status(403).json({ error: "You cannot work on this job" });
  }

  const previousStatus = full.job.status;
  if (previousStatus === "completed" || previousStatus === "cancelled") {
    return res.status(400).json({ error: "This job is already finished" });
  }
  if (previousStatus === "on_hold") {
    return res.status(400).json({ error: "Job is on hold — contact your supervisor to resume" });
  }
  if (previousStatus !== "pending") {
    return res.json(await toPublicWithAssignees(full));
  }

  const nextStatus: ReviewableStatus = "in_progress";
  const patch = {
    ...jobStatusPatchFields({
      nextStatus,
      previousStatus,
      currentProgress: full.job.progress,
      currentStartDate: full.job.startDate,
    }),
    updatedAt: new Date(),
  };
  await db.update(jobs).set(patch).where(eq(jobs.id, id));
  await notifyStatusTransition({ actor, job: full.job, previousStatus, nextStatus });

  const after = await loadJob(id);
  if (!after) return res.status(404).json({ error: "Job not found" });
  return res.json(await toPublicWithAssignees(after));
});

router.patch("/jobs/:id", requireAuth, async (req, res) => {
  const id = req.params.id as string;
  const parsed = UpdateJobBody.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid update" });
  }
  const actor = req.session!.user;
  const full = await loadJob(id);
  if (!full) return res.status(404).json({ error: "Job not found" });
  const body = { ...parsed.data };
  const jobNumber = body.jobNumber !== undefined ? normalizeJobNumber(body.jobNumber) : undefined;

  const isManager = canManageJob(actor, full.job);
  const isAssignedWorker =
    full.job.assigneeId === actor.id || (await isAdditionalJobMember(id, actor.id));
  if (!isManager && !isAssignedWorker) {
    return res.status(403).json({ error: "You cannot update this job" });
  }

  if (full.job.status === "completed" && !canEditCompletedJob(actor)) {
    return res.status(403).json({ error: "Only admin or super-admin can edit a completed job" });
  }

  // Field-level access control: assignee-only edits are limited to status + progress.
  if (!isManager) {
    const allowed = new Set(["status", "progress"]);
    const offenders = Object.keys(body).filter((k) => !allowed.has(k));
    if (offenders.length > 0) {
      return res.status(403).json({
        error: "Assignees may only update status or progress",
      });
    }
  }

  // Validate referenced users if changing.
  const refIds = [body.assigneeId, body.supervisorId, body.coordinatorId].filter(
    (x): x is string => typeof x === "string" && x.length > 0,
  );
  if (refIds.length > 0) {
    const found = await db
      .select({ id: users.id, status: users.status, role: users.role })
      .from(users)
      .where(inArray(users.id, refIds));
    if (found.length !== new Set(refIds).size) {
      return res.status(400).json({ error: "Assignee, supervisor, or coordinator not found" });
    }
    if (found.some((u) => u.status !== "active")) {
      return res
        .status(400)
        .json({ error: "Cannot assign an inactive user" });
    }
    if (
      body.assigneeId &&
      found.some((u) => u.id === body.assigneeId && u.role !== "user")
    ) {
      return res.status(400).json({ error: "Assignee must be a worker" });
    }
    if (
      body.supervisorId &&
      found.some((u) => u.id === body.supervisorId && u.role !== "supervisor")
    ) {
      return res.status(400).json({ error: "Supervisor must have supervisor role" });
    }
    if (
      body.coordinatorId &&
      found.some((u) => u.id === body.coordinatorId && u.role !== "coordinator")
    ) {
      // Stale stored coordinator (role changed, or never a coordinator) used to
      // block every edit even when the form showed "None". Clear it instead.
      if (body.coordinatorId === full.job.coordinatorId) {
        body.coordinatorId = null;
      } else {
        return res.status(400).json({ error: "Coordinator must have coordinator role" });
      }
    }
  }

  if (jobNumber && (await isJobNumberTaken(jobNumber, id))) {
    return res.status(400).json({ error: "Job number already exists" });
  }

  // Assignees cannot change status while job is on hold.
  if (full.job.status === "on_hold" && !isManager && body.status !== undefined) {
    return res.status(403).json({ error: "Job is on hold — contact your supervisor to resume" });
  }

  const previousStatus = full.job.status;
  let nextStatus: ReviewableStatus | undefined =
    body.status !== undefined ? (body.status as ReviewableStatus) : undefined;
  if (nextStatus === "on_hold") {
    if (!isManager) {
      return res.status(403).json({ error: "Only supervisor, admin, or super-admin can put a job on hold" });
    }
    if (previousStatus === "cancelled" || previousStatus === "on_hold") {
      return res.status(400).json({ error: "This job cannot be put on hold" });
    }
    if (previousStatus === "completed") {
      if (actor.role !== "admin" && actor.role !== "super-admin") {
        return res.status(403).json({ error: "Only admin or super-admin can put a completed job on hold" });
      }
    }
    const holdReason =
      typeof body.holdReason === "string" ? body.holdReason.trim() : "";
    if (!holdReason) {
      return res.status(400).json({ error: "A reason is required when putting a job on hold" });
    }
  }
  if (nextStatus === "cancelled") {
    if (actor.role !== "admin" && actor.role !== "super-admin") {
      return res.status(403).json({ error: "Only admin or super-admin can cancel a job" });
    }
    if (previousStatus === "cancelled") {
      return res.status(400).json({ error: "Job is already cancelled" });
    }
  }
  if (previousStatus === "on_hold" && nextStatus !== undefined && nextStatus !== "on_hold") {
    if (!isManager) {
      return res.status(403).json({ error: "Only supervisor, admin, or super-admin can resume a job on hold" });
    }
    if (nextStatus === "in_progress" || nextStatus === "pending") {
      const { resolveResumeStatus } = await import("../lib/job-review");
      nextStatus = resolveResumeStatus(full.job);
    }
  }
  if (!isManager && nextStatus === "on_hold") {
    return res.status(403).json({ error: "Only supervisor, admin, or super-admin can put a job on hold" });
  }

  if (nextStatus === "completed") {
    nextStatus = coerceCompletionStatus(actor, isManager);
  }

  if (
    body.supervisorId !== undefined &&
    !body.supervisorId &&
    nextStatus === undefined
  ) {
    if (full.job.status === "awaiting_supervisor") {
      nextStatus = "awaiting_admin";
    } else if (full.job.status === "in_progress" && full.job.assigneeId) {
      const checklistError = await assertAllAssignedWorkersChecklistReady(full.job, actor.id);
      if (!checklistError) {
        nextStatus = "awaiting_admin";
      }
    }
  }

  const patch: Record<string, unknown> = { updatedAt: new Date() };
  if (body.jobNumber !== undefined) patch.jobNumber = jobNumber;
  if (body.title !== undefined) patch.title = body.title;
  if (body.client !== undefined) patch.client = body.client;
  if (body.address !== undefined) patch.address = body.address;
  if (body.description !== undefined) patch.description = body.description;
  if (body.priority !== undefined) patch.priority = body.priority;
  if (nextStatus !== undefined) {
    Object.assign(
      patch,
      jobStatusPatchFields({
        nextStatus,
        previousStatus,
        currentProgress: body.progress ?? full.job.progress,
        currentCompletedAt: full.job.completedAt,
        currentStartDate: full.job.startDate,
      }),
    );
  }
  if (body.assigneeId !== undefined) patch.assigneeId = body.assigneeId;
  if (body.supervisorId !== undefined) patch.supervisorId = body.supervisorId;
  if (body.coordinatorId !== undefined) patch.coordinatorId = body.coordinatorId;
  if (body.dueDate !== undefined) {
    patch.dueDate = body.dueDate ? new Date(body.dueDate) : null;
  }
  if (body.estimatedTime !== undefined) {
    patch.estimatedTime = body.estimatedTime?.trim() ? body.estimatedTime.trim() : null;
  }
  if (body.eta !== undefined) {
    patch.eta = body.eta ? new Date(body.eta) : null;
  }
  if (body.wind !== undefined) {
    patch.wind = body.wind ?? null;
  }
  if (body.incomingDate !== undefined) {
    patch.incomingDate = body.incomingDate ? new Date(body.incomingDate) : null;
  }
  if (body.remarks !== undefined) {
    patch.remarks = body.remarks?.trim() ? body.remarks.trim() : null;
  }
  if (body.comments !== undefined) {
    patch.comments = body.comments?.trim() ? body.comments.trim() : null;
  }
  if (body.holdReason !== undefined) {
    patch.holdReason = body.holdReason?.trim() ? body.holdReason.trim() : null;
  }
  if (nextStatus === "on_hold" && typeof body.holdReason === "string") {
    patch.holdReason = body.holdReason.trim();
  }
  if (body.progress !== undefined) patch.progress = body.progress;

  const oldAssigneeId = full.job.assigneeId;
  const oldSupervisorId = full.job.supervisorId;
  const oldCoordinatorId = full.job.coordinatorId;
  const checklistCountAfterSave =
    body.description !== undefined
      ? parseJobMeta(body.description).checklist.length
      : null;

  await db.update(jobs).set(patch).where(eq(jobs.id, id));

  if (
    body.client !== undefined &&
    builderKeyFromName(String(body.client ?? "")) !== builderKeyFromName(full.job.client)
  ) {
    await applyBuilderSpecsToJob(id, String(body.client ?? ""));
  }

  if (checklistCountAfterSave != null && checklistCountAfterSave >= 0) {
    await db
      .delete(jobChecklistState)
      .where(and(eq(jobChecklistState.jobId, id), gt(jobChecklistState.itemId, checklistCountAfterSave)));
  }

  const after = await loadJob(id);
  if (after) {
    if (nextStatus !== undefined && nextStatus !== previousStatus) {
      if (previousStatus === "awaiting_supervisor" && nextStatus !== "awaiting_supervisor") {
        await finalizeReviewCheckForJob(after.job.id, after.job.supervisorId ?? undefined);
      }
      await notifyStatusTransition({
        actor,
        job: after.job,
        previousStatus,
        nextStatus,
      });
      if (shouldAutoStopWorkerTimersForJobStatus(nextStatus)) {
        await stopAllActiveTimersOnJob(after.job.id);
      }
    }

    // Check for reassignment
    if (body.assigneeId !== undefined && body.assigneeId !== oldAssigneeId) {
      if (oldAssigneeId) {
        await db
          .delete(jobMembers)
          .where(and(eq(jobMembers.jobId, id), eq(jobMembers.userId, oldAssigneeId)));
      }
      let savedTimerSeconds = 0;
      if (oldAssigneeId) {
        try {
          savedTimerSeconds = await stopActiveTimerForUserOnJob(oldAssigneeId, after.job.id);
        } catch (err) {
          logger.error(
            { err, jobId: after.job.id, userId: oldAssigneeId },
            "Failed to stop timer for reassigned worker",
          );
        }
      }

      if (oldAssigneeId) {
        const timerNote =
          savedTimerSeconds > 0
            ? ` Your active timer (${formatTimerDuration(savedTimerSeconds)}) was saved to your time log.`
            : "";
        await createNotification({
          userId: oldAssigneeId,
          jobId: after.job.id,
          title: `Job Reassigned: ${after.job.title}`,
          description: `You have been removed from the job: ${after.job.title}.${timerNote}`,
          type: "updated"
        });
      }
      if (body.assigneeId) {
        await createNotification({
          userId: body.assigneeId,
          jobId: after.job.id,
          title: `New Job Assigned: ${after.job.title}`,
          description: `You have been assigned to a new job: ${after.job.title} for ${after.job.client}. Due Date: ${after.job.dueDate ? new Date(after.job.dueDate).toLocaleDateString() : "Not set"}`,
          type: "assigned"
        });
      }
      // Notify Supervisor and Admin on reassignment
      if (after.job.supervisorId) {
        await createNotification({
          userId: after.job.supervisorId,
          jobId: after.job.id,
          title: `Job Reassigned: ${after.job.title}`,
          description: `Assignee changed from ${full.assignee?.name ?? "None"} to ${after.assignee?.name ?? "None"}`,
          type: "updated"
        });
      }
      const admins = await db.select({ id: users.id }).from(users).where(inArray(users.role, ["admin", "super-admin"]));
      for (const admin of admins) {
        await createNotification({
          userId: admin.id,
          jobId: after.job.id,
          title: `Job Reassigned: ${after.job.title}`,
          description: `Assignee changed from ${full.assignee?.name ?? "None"} to ${after.assignee?.name ?? "None"}`,
          type: "updated"
        });
      }

      if (body.assigneeId && after.assignee) {
        const assigneeEmail =
          (await db.select({ email: users.email }).from(users).where(eq(users.id, body.assigneeId)).limit(1))[0]
            ?.email ?? null;
        void announceCliqMemberActivity({
          job: after.job,
          actorName: actor.name,
          memberName: after.assignee.name,
          memberEmail: assigneeEmail,
          kind: "assignee",
        });
      }
    }

    // Check for supervisor change
    if (body.supervisorId !== undefined && body.supervisorId !== oldSupervisorId) {
      if (body.supervisorId) {
        await createNotification({
          userId: body.supervisorId,
          jobId: after.job.id,
          title: `New Job for Supervision: ${after.job.title}`,
          description: `You are now supervising this job: ${after.job.title}.`,
          type: "assigned"
        });

        const supervisorEmail =
          (await db.select({ email: users.email }).from(users).where(eq(users.id, body.supervisorId)).limit(1))[0]
            ?.email ?? null;
        const supervisorName = after.supervisor?.name ?? "Supervisor";
        void announceCliqMemberActivity({
          job: after.job,
          actorName: actor.name,
          memberName: supervisorName,
          memberEmail: supervisorEmail,
          kind: "supervisor",
        });
      }
    }

    if (body.coordinatorId !== undefined && body.coordinatorId !== oldCoordinatorId) {
      if (body.coordinatorId) {
        await createNotification({
          userId: body.coordinatorId,
          jobId: after.job.id,
          title: `Job coordination: ${after.job.title}`,
          description: `You are now coordinator on ${after.job.title}. You can view updates; approval is handled by the supervisor.`,
          type: "assigned",
        });
      }
    }

    const notesOnly = isRemarksCommentsOnlyUpdate(body as Record<string, unknown>);
    if (notesOnly) {
      void notifyJobContentUpdated(actor, full.job, after.job, body as Record<string, unknown>).catch((err) => {
        logger.warn({ err, jobId: after.job.id }, "Failed to notify remarks/comments update");
      });
    } else {
      await notifyJobContentUpdated(actor, full.job, after.job, body as Record<string, unknown>);
      void getOrCreateJobCliqChannel(after.job).catch((err) => {
        logger.warn({ err, jobId: after.job.id }, "Failed to refresh job Cliq channel metadata");
      });
      void provisionCliqChannelForJob(after.job).catch((err) => {
        void markJobCliqStatus(after.job.id, "failed", err instanceof Error ? err.message : String(err)).catch(() => {});
        logger.warn({ err, jobId: after.job.id }, "Failed to provision Cliq channel");
      });
    }
  }
  return res.json(await toPublicWithAssignees(after!));
});

router.post("/jobs/:id/review", requireAuth, async (req, res) => {
  try {
    await ensureJobWriteSchema();
    const id = req.params.id as string;
    const actor = req.session!.user;
    const action = req.body?.action as JobReviewAction | undefined;
    const reason = typeof req.body?.reason === "string" ? req.body.reason : null;
    const category = typeof req.body?.category === "string" ? req.body.category : null;
    const comments = typeof req.body?.comments === "string" ? req.body.comments : null;
    const hasPhotos = req.body?.hasPhotos === true;
    const dueAt = typeof req.body?.dueAt === "string" ? req.body.dueAt : null;
    const severity = typeof req.body?.severity === "string" ? req.body.severity : null;
    const reworkOrigin = req.body?.reworkOrigin;
    const allowed: JobReviewAction[] = [
      "submit_for_supervisor",
      "supervisor_approve",
      "admin_complete",
      "admin_finalize",
      "rework",
      "resume_from_hold",
    ];
    if (!action || !allowed.includes(action)) {
      return res.status(400).json({ error: "Invalid review action" });
    }

    const full = await loadJob(id);
    if (!full) return res.status(404).json({ error: "Job not found" });
    if (!(await canViewJob(actor, full.job))) {
      return res.status(403).json({ error: "You cannot review this job" });
    }

    const result = await applyJobReview({
      actor,
      job: full.job,
      action,
      reason,
      category,
      comments,
      dueAt,
      severity,
      canManage: canManageJob(actor, full.job),
      hasPhotos,
      reworkOrigin: typeof reworkOrigin === "string" ? reworkOrigin : null,
    });
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }

    return res.json({
      id,
      status: result.nextStatus,
      completionNoteId: result.completionNoteId,
      reworkId: result.reworkId,
    });
  } catch (err) {
    logger.error({ err }, "Failed to review job");
    return res.status(500).json({ error: "Failed to review job" });
  }
});

router.get("/jobs/:id/reworks", requireAuth, async (req, res) => {
  try {
    await ensureJobWriteSchema();
    const id = req.params.id as string;
    const actor = req.session!.user;
    const full = await loadJob(id);
    if (!full) return res.status(404).json({ error: "Job not found" });
    if (!(await canViewJob(actor, full.job))) {
      return res.status(403).json({ error: "Forbidden" });
    }

    await healDuplicateReworkCyclesForJob(id);
    await healReworkAssignedWorkersForJob(id);
    await healUntaggedTimeLogsForJob(id);

    const rows = await db
      .select({
        rework: jobReworks,
        user: { id: reworkUserAlias.id, name: reworkUserAlias.name, role: reworkUserAlias.role },
        assignedWorker: { id: reworkAssignedAlias.id, name: reworkAssignedAlias.name, role: reworkAssignedAlias.role },
        createdBy: { id: reworkCreatorAlias.id, name: reworkCreatorAlias.name, role: reworkCreatorAlias.role },
      })
      .from(jobReworks)
      .leftJoin(reworkUserAlias, eq(reworkUserAlias.id, jobReworks.userId))
      .leftJoin(reworkAssignedAlias, eq(reworkAssignedAlias.id, jobReworks.assignedWorkerId))
      .leftJoin(reworkCreatorAlias, eq(reworkCreatorAlias.id, jobReworks.createdById))
      .where(eq(jobReworks.jobId, id))
      .orderBy(desc(jobReworks.assignedAt));

    return res.json(
      rows.map((row) => {
        const assigned = row.assignedWorker?.id ? row.assignedWorker : row.user?.id ? row.user : null;
        return {
          id: row.rework.id,
          jobId: row.rework.jobId,
          userId: row.rework.userId,
          assignedWorkerId: row.rework.assignedWorkerId ?? row.rework.userId,
          createdById: row.rework.createdById,
          checklistItemId: row.rework.checklistItemId,
          cycleNumber: row.rework.cycleNumber,
          reason: row.rework.reason,
          category: row.rework.category,
          comments: row.rework.comments,
          severity: row.rework.severity,
          status: row.rework.status,
          reworkOrigin: row.rework.reworkOrigin,
          dueAt: row.rework.dueAt,
          assignedAt: row.rework.assignedAt,
          completedAt: row.rework.completedAt,
          approvedAt: row.rework.approvedAt,
          user: assigned,
          assignedWorker: assigned,
          createdBy: row.createdBy?.id ? row.createdBy : null,
        };
      }),
    );
  } catch (err) {
    logger.error({ err }, "Failed to load job reworks");
    return res.status(500).json({ error: "Internal server error" });
  }
});

function serializeJobReworkRow(row: typeof jobReworks.$inferSelect) {
  return {
    id: row.id,
    jobId: row.jobId,
    userId: row.userId,
    assignedWorkerId: row.assignedWorkerId ?? row.userId,
    createdById: row.createdById,
    checklistItemId: row.checklistItemId,
    cycleNumber: row.cycleNumber,
    reason: row.reason,
    category: row.category,
    comments: row.comments,
    severity: row.severity,
    status: row.status,
    reworkOrigin: row.reworkOrigin,
    dueAt: row.dueAt,
    assignedAt: row.assignedAt,
    completedAt: row.completedAt,
    approvedAt: row.approvedAt,
  };
}

router.patch("/jobs/:id/reworks/:reworkId", requireAuth, async (req, res) => {
  try {
    await ensureJobWriteSchema();
    const jobId = req.params.id as string;
    const reworkId = req.params.reworkId as string;
    const actor = req.session!.user;
    const full = await loadJob(jobId);
    if (!full) return res.status(404).json({ error: "Job not found" });
    if (!(await canViewJob(actor, full.job))) {
      return res.status(403).json({ error: "Forbidden" });
    }
    if (!canManageJob(actor, full.job)) {
      return res.status(403).json({ error: "Only supervisor, admin, or super-admin can edit rework" });
    }

    const reason = typeof req.body?.reason === "string" ? req.body.reason : "";
    const category = typeof req.body?.category === "string" ? req.body.category : null;
    const comments =
      req.body?.comments === undefined
        ? undefined
        : typeof req.body.comments === "string"
          ? req.body.comments
          : null;
    const dueAt =
      req.body?.dueAt === undefined
        ? undefined
        : typeof req.body.dueAt === "string"
          ? req.body.dueAt
          : null;
    const severity = typeof req.body?.severity === "string" ? req.body.severity : null;

    let reworkOrigin: ReworkOrigin | null | undefined = undefined;
    if (actor.role === "admin" || actor.role === "super-admin") {
      if (req.body?.reworkOrigin === null) {
        reworkOrigin = null;
      } else if (req.body?.reworkOrigin !== undefined) {
        if (!isReworkOrigin(req.body.reworkOrigin)) {
          return res.status(400).json({ error: "Invalid rework type" });
        }
        reworkOrigin = req.body.reworkOrigin;
      }
    }

    const { rework } = await updateRework({
      reworkId,
      jobId,
      reason,
      category,
      comments,
      dueAt,
      severity,
      reworkOrigin,
    });

    return res.json(serializeJobReworkRow(rework));
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to update rework";
    logger.error({ err, message }, "Failed to update job rework");
    return res.status(400).json({ error: message });
  }
});

router.post("/jobs/:id/reworks/:reworkId/cancel", requireAuth, async (req, res) => {
  try {
    await ensureJobWriteSchema();
    const jobId = req.params.id as string;
    const reworkId = req.params.reworkId as string;
    const actor = req.session!.user;
    const full = await loadJob(jobId);
    if (!full) return res.status(404).json({ error: "Job not found" });
    if (!(await canViewJob(actor, full.job))) {
      return res.status(403).json({ error: "Forbidden" });
    }
    if (!canManageJob(actor, full.job)) {
      return res.status(403).json({ error: "Only supervisor, admin, or super-admin can cancel rework" });
    }

    const { rework, jobStatus } = await cancelRework({
      actor,
      job: full.job,
      reworkId,
    });

    return res.json({
      ...serializeJobReworkRow(rework),
      jobStatus,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to cancel rework";
    logger.error({ err, message }, "Failed to cancel job rework");
    return res.status(400).json({ error: message });
  }
});

router.delete("/jobs/:id", creatorRole, async (req, res) => {
  const id = req.params.id as string;
  const actor = req.session!.user;
  const permanent = req.query.permanent === "1" || req.query.permanent === "true";
  const full = await loadJob(id);
  if (!full) return res.status(404).json({ error: "Job not found" });
  if (actor.role !== "admin" && actor.role !== "super-admin") {
    return res.status(403).json({
      error: permanent
        ? "Only admin or super-admin can permanently delete a job"
        : "Only admin or super-admin can cancel a job",
    });
  }
  if (!canManageJob(actor, full.job)) {
    return res.status(403).json({
      error: permanent ? "You cannot delete this job" : "You cannot cancel this job",
    });
  }

  if (permanent) {
    if (full.job.status !== "cancelled") {
      return res.status(400).json({ error: "Only cancelled jobs can be permanently deleted" });
    }
    try {
      const number = jobDisplayNumber(full.job);
      await notifyAdminAndSuperAdminPeers({
        actorId: actor.id,
        type: "admin_ops",
        title: `Job deleted by ${actor.name}`,
        description: `${adminActorLabel(actor)} permanently deleted ${number} · ${full.job.title}.`,
      });
      await stopAllActiveTimersOnJob(id);
      const attachmentRows = await db
        .select({ fileKey: jobAttachments.fileKey })
        .from(jobAttachments)
        .where(eq(jobAttachments.jobId, id));
      const fileKeys = attachmentRows.map((row) => row.fileKey).filter((key) => key.trim().length > 0);
      if (fileKeys.length > 0) {
        const bucketName = process.env.SUPABASE_STORAGE_BUCKET || "vivid-ops-files";
        try {
          await supabase.storage.from(bucketName).remove(fileKeys);
        } catch (err) {
          logger.warn({ err, jobId: id }, "Failed to delete some job files from storage");
        }
      }
      await deleteNotificationsForJob(id);
      await db.delete(jobs).where(eq(jobs.id, id));
      return res.status(204).end();
    } catch (err) {
      logger.error({ err, jobId: id }, "Failed to permanently delete job");
      return res.status(500).json({ error: "Failed to permanently delete job" });
    }
  }

  if (full.job.status === "cancelled") {
    return res.status(400).json({ error: "Job is already cancelled" });
  }
  try {
    const previousStatus = full.job.status;
    const patch = {
      ...jobStatusPatchFields({
        nextStatus: "cancelled" as ReviewableStatus,
        previousStatus,
        currentProgress: full.job.progress,
        currentCompletedAt: full.job.completedAt,
      }),
      updatedAt: new Date(),
    };
    await db.update(jobs).set(patch).where(eq(jobs.id, id));
    if (previousStatus === "awaiting_supervisor") {
      await finalizeReviewCheckForJob(id, full.job.supervisorId ?? undefined);
    }
    await stopAllActiveTimersOnJob(id);
    const after = await loadJob(id);
    if (after) {
      await notifyStatusTransition({
        actor,
        job: after.job,
        previousStatus,
        nextStatus: "cancelled",
      });
    }
    return res.status(204).end();
  } catch (err) {
    logger.error({ err, jobId: id }, "Failed to cancel job");
    return res.status(500).json({ error: "Failed to cancel job" });
  }
});

router.get("/cliq/files/:fileId/view", requireAuth, async (req, res) => {
  try {
    const fileId = String(req.params.fileId ?? "").trim();
    if (!fileId) return res.status(400).json({ error: "File id is required" });

    const token = await getZohoCliqAccessToken();
    const upstream = await fetch(`${cliqApiRoot()}/files/${encodeURIComponent(fileId)}`, {
      headers: { Authorization: `Zoho-oauthtoken ${token}` },
    });
    if (!upstream.ok) {
      const body = await upstream.text().catch(() => "");
      logger.warn({ fileId, status: upstream.status, body: body.slice(0, 200) }, "Cliq file fetch failed");
      return res.status(upstream.status === 404 ? 404 : 502).json({ error: "Cliq file not available" });
    }

    const contentType = upstream.headers.get("content-type") || "application/octet-stream";
    const disposition = req.query.disposition === "attachment" ? "attachment" : "inline";
    const buffer = Buffer.from(await upstream.arrayBuffer());
    res.setHeader("Content-Type", contentType);
    res.setHeader("Content-Disposition", `${disposition}; filename="cliq-file"`);
    res.setHeader("Cache-Control", "private, max-age=300");
    return res.send(buffer);
  } catch (err) {
    logger.error({ err }, "Failed to proxy Cliq file");
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/zoho/cliq/messages/incoming", async (req, res) => {
  try {
    logger.info({ body: req.body, headers: req.headers }, "[CLIQ-SYNC] Incoming request received");

    const configuredSecret = getCliqSyncSecret();
    if (!configuredSecret) {
      logger.error("[CLIQ-SYNC] ZOHO_CLIQ_SYNC_SECRET not configured in .env");
      return res.status(501).json({ error: "ZOHO_CLIQ_SYNC_SECRET not configured" });
    }

    const suppliedSecret =
      (typeof req.headers["x-cliq-sync-secret"] === "string" ? req.headers["x-cliq-sync-secret"] : "") ||
      (typeof req.query.secret === "string" ? req.query.secret : "") ||
      (typeof req.body?.secret === "string" ? req.body.secret : "");

    if (!suppliedSecret || suppliedSecret !== configuredSecret) {
      logger.warn({ supplied: suppliedSecret ? "REDACTED" : "MISSING", configured: "REDACTED" }, "[CLIQ-SYNC] Invalid sync secret");
      return res.status(401).json({ error: "Invalid Cliq sync secret" });
    }

    const message = parseIncomingCliqMessage(req.body);
    if (!message) {
      logger.warn({ body: req.body }, "[CLIQ-SYNC] Failed to parse Cliq payload");
      return res.status(400).json({ error: "Invalid Cliq payload" });
    }

    const full = await findJobByCliqChannel(message.channelId, message.channelName);
    if (!full) {
      logger.warn({ channelId: message.channelId, channelName: message.channelName }, "[CLIQ-SYNC] Job channel not found for channel");
      return res.status(404).json({ error: "Job channel not found" });
    }

    logger.info({ senderEmail: message.senderEmail, job: full.job.serial }, "[CLIQ-SYNC] Syncing message from Zoho Cliq");

    const created = await ingestInboundCliqMessage({
      job: full.job,
      text: message.text,
      senderEmail: message.senderEmail,
      senderName: message.senderName,
      externalMessageId: message.externalMessageId,
      externalChannelId: message.channelId,
      externalChannelName: message.channelName,
      rawPayload: message.rawPayload,
      createdAt: message.createdAt,
      notify: true,
      touchJob: true,
    });

    await markJobCliqStatus(full.job.id, "active", null);
    return res.json({ ok: true, duplicate: created.duplicate, id: created.id });
  } catch (err) {
    logger.error({ err }, "Failed to sync incoming Cliq message");
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/jobs/:id/messages", requireAuth, async (req, res) => {
  try {
    const id = req.params.id as string;
    const actor = req.session!.user;

    const full = await loadJob(id);
    if (!full) return res.status(404).json({ error: "Job not found" });
    if (!(await canViewJobCommunication(actor, full.job))) {
      return res.status(403).json({ error: "Forbidden" });
    }

    await ensureJobMessagesSchema();
    await ensureJobMessageSyncSchema();

    try {
      const chRows = await db.execute(sql`
        SELECT chat_id, channel_id, channel_name, last_history_sync_at
        FROM job_cliq_channels
        WHERE job_id = ${id}
        LIMIT 1
      `);
      const ch = ((chRows as unknown as {
        rows?: Array<{
          chat_id: string | null;
          channel_id: string | null;
          channel_name: string | null;
          last_history_sync_at: string | null;
        }>;
      }).rows ?? [])[0];
      let chatId = ch?.chat_id ?? null;
      let channelId = ch?.channel_id ?? null;
      let channelName = ch?.channel_name ?? null;
      if (!chatId && !ch?.last_history_sync_at) {
        const resolved = await getOrCreateJobCliqChannel(full.job);
        chatId = resolved.chatId;
        channelId = resolved.channelId;
        channelName = resolved.channelName;
      }
      if (chatId) {
        await syncJobCliqHistory(full.job, {
          chatId,
          channelId,
          channelName,
          maxPages: 5,
        });
      }
    } catch (err) {
      logger.warn({ err, jobId: id }, "Failed to pull Cliq channel history");
    }

    try {
      await collapseDuplicateCliqMessages(id);
    } catch (err) {
      logger.warn({ err, jobId: id }, "Failed to collapse duplicate Cliq messages");
    }

    const rows = await db.execute(sql`
      SELECT
        jm.id,
        jm.text,
        jm.created_at,
        u.id AS user_id,
        u.name AS user_name,
        COALESCE(jms.source, 'app') AS source,
        COALESCE(jms.delivery_status, 'local_only') AS delivery_status,
        jms.payload AS sync_payload
      FROM job_messages jm
      JOIN users u ON u.id = jm.user_id
      LEFT JOIN job_message_sync jms ON jms.job_message_id = jm.id
      WHERE jm.job_id = ${id}
      ORDER BY jm.created_at DESC
      LIMIT 2000
    `);
    const items = ((rows as any).rows ?? []) as Array<{
      id: string;
      text: string;
      created_at: string;
      user_id: string;
      user_name: string;
      source: MessageSource;
      delivery_status: MessageDeliveryState;
      sync_payload: unknown;
    }>;

    return res.json(
      items.reverse().map((m) => {
        const payload =
          typeof m.sync_payload === "string"
            ? (() => {
                try {
                  return JSON.parse(m.sync_payload);
                } catch {
                  return m.sync_payload;
                }
              })()
            : m.sync_payload;
        return {
          id: m.id,
          text: enrichStoredMessageText(m.text, payload),
          createdAt: m.created_at,
          isMe: m.user_id === actor.id,
          source: m.source,
          deliveryState: m.delivery_status,
          user: { id: m.user_id, name: cliqSenderDisplayName(m.source, payload, m.user_name) },
        };
      }),
    );
  } catch (err) {
    logger.error({ err }, "Failed to list job messages");
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/jobs/:id/messages/read", requireAuth, async (req, res) => {
  try {
    const id = req.params.id as string;
    const actor = req.session!.user;

    const full = await loadJob(id);
    if (!full) return res.status(404).json({ error: "Job not found" });
    if (!(await canViewJobCommunication(actor, full.job))) {
      return res.status(403).json({ error: "Forbidden" });
    }

    await markJobCommunicationRead(actor.id, id);
    return res.json({ success: true });
  } catch (err) {
    logger.error({ err }, "Failed to mark job messages as read");
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.patch("/jobs/:id/messages/:messageId", requireAuth, async (req, res) => {
  try {
    const jobId = req.params.id as string;
    const messageId = req.params.messageId as string;
    const actor = req.session!.user;
    const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    if (!text) return res.status(400).json({ error: "text is required" });

    const full = await loadJob(jobId);
    if (!full) return res.status(404).json({ error: "Job not found" });
    if (!(await canViewJobCommunication(actor, full.job))) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const existing = await loadJobMessage(jobId, messageId);
    if (!existing) return res.status(404).json({ error: "Message not found" });
    if (!canModifyJobMessage(actor, existing.user_id)) {
      return res.status(403).json({ error: "You cannot edit this message" });
    }

    const updated = await db.execute(sql`
      UPDATE job_messages
      SET text = ${text}
      WHERE id = ${messageId} AND job_id = ${jobId}
      RETURNING id, text, created_at, user_id
    `);
    const row = ((updated as any).rows ?? [])[0] as
      | { id: string; text: string; created_at: string; user_id: string }
      | undefined;
    if (!row) return res.status(404).json({ error: "Message not found" });

    const [author] = await db
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(eq(users.id, row.user_id))
      .limit(1);

    return res.json({
      id: row.id,
      text: row.text,
      createdAt: row.created_at,
      isMe: row.user_id === actor.id,
      user: { id: row.user_id, name: author?.name ?? "User" },
    });
  } catch (err) {
    logger.error({ err }, "Failed to update job message");
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/jobs/:id/messages/:messageId", requireAuth, async (req, res) => {
  try {
    const jobId = req.params.id as string;
    const messageId = req.params.messageId as string;
    const actor = req.session!.user;

    const full = await loadJob(jobId);
    if (!full) return res.status(404).json({ error: "Job not found" });
    if (!(await canViewJobCommunication(actor, full.job))) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const existing = await loadJobMessage(jobId, messageId);
    if (!existing) return res.status(404).json({ error: "Message not found" });
    if (!canModifyJobMessage(actor, existing.user_id)) {
      return res.status(403).json({ error: "You cannot delete this message" });
    }

    await ensureJobMessageSyncSchema();
    await db.execute(sql`DELETE FROM job_message_sync WHERE job_message_id = ${messageId}`);
    await db.execute(sql`DELETE FROM job_messages WHERE id = ${messageId} AND job_id = ${jobId}`);

    return res.json({ success: true });
  } catch (err) {
    logger.error({ err }, "Failed to delete job message");
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/jobs/:id/messages", requireAuth, async (req, res) => {
  try {
    const id = req.params.id as string;
    const actor = req.session!.user;
    const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    const pushToCliq = req.body?.pushToCliq !== false;
    if (!text) return res.status(400).json({ error: "text is required" });

    const full = await loadJob(id);
    if (!full) return res.status(404).json({ error: "Job not found" });
    if (!(await canViewJobCommunication(actor, full.job))) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const created = await createStoredJobMessage({
      job: full.job,
      actor,
      text,
      pushToCliq,
    });

    return res.status(201).json({
      id: created.id,
      text: created.text,
      createdAt: created.createdAt,
      isMe: true,
      source: created.source,
      deliveryState: created.deliveryState,
      deliveryError: created.deliveryError ?? null,
      user: created.user,
    });
  } catch (err) {
    logger.error({ err }, "Failed to create job message");
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/jobs/:id/cliq/channel", requireAuth, async (req, res) => {
  try {
    const id = req.params.id as string;
    const actor = req.session!.user;

    const full = await loadJob(id);
    if (!full) return res.status(404).json({ error: "Job not found" });
    if (!(await canViewJobCommunication(actor, full.job))) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const ch = await getOrCreateJobCliqChannel(full.job);
    // #region debug-point B:channel-endpoint-response
    reportCliqDebug("B", "jobs.ts:/jobs/:id/cliq/channel", "[DEBUG] Returning Cliq channel payload", {
      jobId: full.job.id,
      actorId: actor.id,
      channelName: ch.channelName,
      channelId: ch.channelId,
      channelUrl: ch.channelUrl,
      status: ch.status,
      lastError: ch.lastError,
    });
    // #endregion
    return res.json(ch);
  } catch (err) {
    logger.error({ err }, "Failed to get job Cliq channel");
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/jobs/:id/cliq/join", requireAuth, async (req, res) => {
  try {
    const id = req.params.id as string;
    const actor = req.session!.user;

    const full = await loadJob(id);
    if (!full) return res.status(404).json({ error: "Job not found" });
    if (!(await canViewJobCommunication(actor, full.job))) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const email = typeof actor.email === "string" ? actor.email.trim() : "";
    if (!email) return res.status(400).json({ error: "User email is missing" });

    let ch = await getOrCreateJobCliqChannel(full.job);
    if (ch.status !== "active") {
      try {
        await provisionCliqChannelForJob(full.job);
      } catch (err) {
        await markJobCliqStatus(
          full.job.id,
          "failed",
          err instanceof Error ? err.message : String(err),
        );
        throw err;
      }
      ch = await getOrCreateJobCliqChannel(full.job);
    }

    const token = await getZohoCliqAccessToken();
    let channelId = ch.channelId;
    if (!channelId) {
      channelId = await resolveCliqChannelIdByName(token, ch.channelName);
      if (channelId) {
        await db.execute(sql`
          UPDATE job_cliq_channels
          SET channel_id = ${channelId},
              updated_at = now()
          WHERE job_id = ${full.job.id}
        `);
        ch = await getOrCreateJobCliqChannel(full.job);
      }
    }

    if (!channelId) {
      return res.status(409).json({ error: "Cliq channel not provisioned yet" });
    }

    const addRes = await fetch(`${cliqApiRoot()}/channels/${encodeURIComponent(channelId)}/members`, {
      method: "POST",
      headers: {
        Authorization: `Zoho-oauthtoken ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ email_ids: [email] }),
    });

    if (!addRes.ok) {
      const body = await addRes.text().catch(() => "");
      await markJobCliqStatus(full.job.id, "active", `Cliq join failed (${addRes.status}): ${body}`);
      return res.status(502).json({ error: "Cliq join failed" });
    }

    await markJobCliqStatus(full.job.id, "active", null);
    ch = await getOrCreateJobCliqChannel(full.job);

    void announceCliqMemberActivity({
      job: full.job,
      actorName: actor.name,
      memberName: actor.name,
      memberEmail: email,
      kind: "joined",
      addToChannel: false,
    });

    // #region debug-point C:join-endpoint-response
    reportCliqDebug("C", "jobs.ts:/jobs/:id/cliq/join", "[DEBUG] Returning join result", {
      jobId: full.job.id,
      actorId: actor.id,
      actorEmail: email,
      channelId,
      channelName: ch.channelName,
      channelUrl: ch.channelUrl,
      status: ch.status,
    });
    // #endregion
    return res.json({ success: true, channelUrl: ch.channelUrl, channelName: ch.channelName, chatId: ch.chatId });
  } catch (err) {
    logger.error({ err }, "Failed to join job Cliq channel");
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/jobs/:id/cliq/provision", requireAuth, async (req, res) => {
  try {
    const id = req.params.id as string;
    const actor = req.session!.user;

    const full = await loadJob(id);
    if (!full) return res.status(404).json({ error: "Job not found" });
    if (!canManageJob(actor, full.job)) {
      return res.status(403).json({ error: "You cannot provision this job" });
    }

    await getOrCreateJobCliqChannel(full.job);
    await provisionCliqChannelForJob(full.job);
    const ch = await getOrCreateJobCliqChannel(full.job);
    return res.json(ch);
  } catch (err) {
    logger.error({ err }, "Failed to provision job Cliq channel");
    return res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
