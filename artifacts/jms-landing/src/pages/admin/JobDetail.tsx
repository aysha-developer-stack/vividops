import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { Link, useRoute, useLocation } from "wouter";
import { motion, AnimatePresence } from "framer-motion";
import {
  ArrowLeft, MapPin, Calendar, User, Briefcase, CheckCircle2, Circle,
  Play, Pause, Square, Upload, FileText, Download, MessageCircle, Send,
  RefreshCw, AlertTriangle, Award, Clock, Users, X, Edit2, Loader2,
  Inbox, FolderOpen, MessageSquare, History, ChevronDown, Lock, ListChecks, Eye, Trash2, StickyNote, RotateCcw
} from "lucide-react";
import FileExtensionIcon from "@/components/FileExtensionIcon";
import JobBuilderSpecsCard from "@/components/JobBuilderSpecsCard";
import { Checkbox } from "@/components/ui/checkbox";
import DashboardLayout from "@/components/DashboardLayout";
import Pagination, { usePagination } from "@/components/Pagination";
import { jobMemberRoleLabel, type Role } from "@/lib/roles";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  useGetJob,
  useUpdateJob,
  getGetJobQueryKey,
  getGetTimeLogsQueryKey,
  getListJobsQueryKey,
  useGetTimeLogs,
  useListAssignableUsers,
  type Job as ApiJob,
  ApiError,
} from "@workspace/api-client-react";
import { statusToUi, priorityToUi, formatShortDate } from "@/lib/jobMappers";
import { buildTimeLogCycleBreakdown, timeLogReworkLabel } from "@/lib/timeLogBreakdown";
import {
  buildCliqChannelDisplayName,
  buildFallbackCliqChannelName,
} from "@/lib/cliqChannelName";
import { parseJobMeta, type ChecklistTemplateItem } from "@/lib/jobMeta";
import { LinkifiedText } from "@/lib/linkifyText";
import { renderMessageBody } from "@/lib/jobMessageRender";
import {
  postTimerNotification,
  TIMER_AUTO_STOP_S,
  TIMER_START_REMINDER_INTERVAL_S,
  timerStartReminderDescription,
} from "@/lib/timerNotifications";
import {
  startTimerSession,
  pauseTimerSession,
  stopTimerSession,
  heartbeatTimerSession,
  fetchMyActiveTimerSession,
  isActiveTimerSessionRunning,
  TIMER_HEARTBEAT_INTERVAL_MS,
  type ActiveTimerSession,
} from "@/lib/timerSessionApi";
import { handleTimerHeartbeatSideEffects, useTimerHeartbeatOnVisible } from "@/lib/timerHeartbeatEffects";
import { useServerAuthoritativeTimer } from "@/lib/useServerAuthoritativeTimer";
import { useTimerActivityPing } from "@/hooks/useTimerActivityPing";
import {
  readJobTimerState,
  writeJobTimerState,
  clearJobTimerState,
  computeJobTimerElapsed,
  clearOtherJobTimerLocalStates,
  jobTimerStateFromServerSession,
  dispatchTimerSessionSync,
} from "@/lib/jobTimerLocalState";
import {
  fetchActiveReviewCheckSessions,
  fetchJobReviewCheckTime,
  startReviewCheckSession,
  pauseReviewCheckSession,
  heartbeatReviewCheckSession,
  isActiveReviewCheckSessionRunning,
  liveReviewCheckElapsedSeconds,
  reviewCheckBannerSeconds,
  REVIEW_CHECK_HEARTBEAT_INTERVAL_MS,
  type ReviewCheckSession,
} from "@/lib/reviewCheckSessionApi";
import { downloadNamedFile, jobAttachmentDownloadUrl, jobAttachmentPreviewUrl, downloadJobAttachmentsZip, jobAddressZipFileName } from "@/lib/downloadFile";
import { MISTAKE_CATEGORIES, formatMistakeCategory } from "@/lib/mistakeCategories";
import { useQueryClient } from "@tanstack/react-query";
import FileDropzone from "@/components/FileDropzone";
import { CHECKLIST_FILE_ACCEPT, filterJobFiles, filterChecklistInstructionFiles, JOB_FILE_ACCEPT, JOB_FILE_REJECTED_MESSAGE, CHECKLIST_FILE_REJECTED_MESSAGE } from "@/lib/collectDroppedFiles";
import { isCompletedAttachment, isJobAttachment, isNoteAttachment, isReworkAttachment, isReviewAttachment, fileCategoryFromUploadTag, completedAttachmentStatusLabel, checklistItemHasCompletedUpload, jobLevelHasCompletedDeliverables, reworkInstructionBadges, latestCompletedFileIds, type ReworkOrigin } from "@/lib/attachmentCategories";
import { originSequenceByReworkId, pickLatestRework, reworkSequenceLabel, isActiveReworkStatus } from "@/lib/reworkOriginSequence";
import { hideJobFileConfirm } from "@/lib/hideJobFileConfirm";
import { refreshSidebarBadges } from "@/lib/sidebarBadgesApi";
import { useDashboardSearch } from "@/lib/pageSearch";
import { useAuth } from "@/lib/auth";
import {
  formatLiveStatusLabel,
  liveStatusDotClass,
  liveStatusTextClass,
  resolveLiveUserStatus,
  type LiveUserStatus,
} from "@/lib/liveUserStatus";
import UploadProgressPanel from "@/components/UploadProgressPanel";
import JobNotesTab from "@/components/JobNotesTab";
import JobCompletionCommentsTab from "@/components/JobCompletionCommentsTab";
import JobReworkHistory from "@/components/JobReworkHistory";
import ReviewCompletionForm from "@/components/ReviewCompletionForm";
import JobFormModal from "@/components/JobFormModal";
import PutJobOnHoldDialog from "@/components/PutJobOnHoldDialog";
import AddMissingTimeDialog from "@/components/AddMissingTimeDialog";
import JobMistakesTab from "@/components/JobMistakesTab";
import JobAppreciationTab from "@/components/JobAppreciationTab";
import JobJuniorsPanel from "@/components/JobJuniorsPanel";
import { fetchJobJuniors, liveJuniorElapsedSeconds, type JobJunior } from "@/lib/jobJuniorsApi";
import { submitJobReviewWithPhotos } from "@/lib/reviewPhotoUpload";
import { useUploadProgress } from "@/hooks/useUploadProgress";
import { uploadJobAttachmentWithProgress } from "@/lib/uploadJobAttachmentWithProgress";
import AttachmentPreviewDialog, { canOpenAttachmentPreview } from "@/components/AttachmentPreviewDialog";
import { attachmentExtension, prefetchImagePreview } from "@/lib/attachmentPreview";
import { useJobTabUnread } from "@/lib/useJobTabUnread";

interface Props { role?: Role; id?: string }

type ChecklistFileApi = {
  id: string;
  fileName: string;
  fileType: string | null;
  fileSize: string | null;
  fileUrl: string;
  fileCategory?: string | null;
  reworkId?: string | null;
  uploadedBy: { id: string; name: string; role: Role } | null;
  createdAt: string;
};

function checklistItemHasInstructionFile(files: ChecklistFileApi[] | undefined): boolean {
  return (files ?? []).some(
    (f) => !isCompletedAttachment({ fileCategory: f.fileCategory, uploadedBy: f.uploadedBy }),
  );
}

interface ChecklistItem {
  id: number; 
  text: string; 
  done: boolean; 
  desc?: string; 
  attachmentRequired?: boolean; 
  status: "pending" | "in_progress" | "completed" | "rework";
  reworkReason?: string;
  files?: ChecklistFileApi[];
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

interface FileItem { id: number; name: string; size: string; type: "doc" | "image" | "pdf"; uploadedBy: string; uploadedAt: string; tag: "input" | "output"; version?: number; group?: string }

const INITIAL_FILES: FileItem[] = [];

type AttachmentApi = {
  id: string;
  jobId: string;
  fileName: string;
  fileKey: string;
  fileUrl: string;
  fileType: string | null;
  fileSize: string | null;
  fileCategory?: string | null;
  reworkId?: string | null;
  reviewNoteId?: string | null;
  uploadedById: string;
  createdAt: string;
  deletedAt?: string | null;
  deletedById?: string | null;
  checklistItemId?: number | null;
  uploadedBy: { id: string; name: string; role: Role } | null;
  deletedBy?: { id: string; name: string; role: Role } | null;
};

interface FileNote { id: number; author: string; avatar: string; text: string; time: string; kind: "rework" | "comment" }

const INITIAL_NOTES: FileNote[] = [];

type JobMessageApi = {
  id: string;
  text: string;
  createdAt: string;
  isMe: boolean;
  source?: "app" | "zoho_cliq";
  deliveryState?: "local_only" | "sent" | "failed" | "received";
  user: { id: string; name: string };
};

type JobCliqChannelApi = {
  channelName: string;
  channelUrl: string | null;
  chatId?: string | null;
  status: string;
};

type JobReworkApi = {
  id: string;
  userId?: string | null;
  assignedWorkerId?: string | null;
  checklistItemId: number | null;
  cycleNumber: number;
  reason: string;
  category: string;
  comments: string | null;
  severity: "low" | "medium" | "high" | string;
  status: string;
  reworkOrigin?: string | null;
  dueAt: string | null;
  assignedAt: string;
  completedAt: string | null;
  approvedAt: string | null;
  user: { id: string; name: string; role: Role } | null;
  assignedWorker?: { id: string; name: string; role: Role } | null;
  createdBy: { id: string; name: string; role: Role } | null;
};

function toDatetimeLocalValue(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function reworkBadgeToneClass(tone: "internal" | "external" | "new"): string {
  if (tone === "internal") return "bg-indigo-50 text-indigo-700 border-indigo-100";
  if (tone === "external") return "bg-sky-50 text-sky-700 border-sky-100";
  return "bg-emerald-50 text-emerald-700 border-emerald-100";
}

function renderReworkInstructionBadges(
  attachment: { reworkId?: string | null; fileCategory?: string | null },
  rework?: JobReworkApi | undefined,
) {
  const badges = reworkInstructionBadges(attachment, rework);
  if (badges.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1">
      {badges.map((b) => (
        <span
          key={b.label}
          className={`text-[9px] font-bold uppercase px-1.5 py-0.5 rounded border ${reworkBadgeToneClass(b.tone)}`}
        >
          {b.label}
        </span>
      ))}
    </div>
  );
}

type CompletedFileStatusMeta = { cycleNumber?: number | null; reworkOrigin?: string | null };

function completedFileStatus(
  file: { reworkId?: string | null; fileCategory?: string | null; uploadedBy?: { role?: string | null } | null },
  sequenceByReworkId: { get(id: string): number | undefined },
  reworkMetaById: { get(id: string): CompletedFileStatusMeta | undefined },
) {
  const meta = file.reworkId ? reworkMetaById.get(file.reworkId) : undefined;
  return completedAttachmentStatusLabel(
    file,
    file.reworkId ? sequenceByReworkId.get(file.reworkId) ?? meta?.cycleNumber : meta?.cycleNumber,
    meta?.reworkOrigin,
  );
}

function groupCompletedFilesByStatus<T extends {
  createdAt?: string | null;
  reworkId?: string | null;
  fileCategory?: string | null;
  uploadedBy?: { role?: string | null } | null;
}>(
  files: T[],
  sequenceByReworkId: { get(id: string): number | undefined },
  reworkMetaById: { get(id: string): CompletedFileStatusMeta | undefined },
) {
  const groups = new Map<string, {
    key: string;
    label: string;
    tone: "submitted" | "rework";
    files: T[];
  }>();
  for (const file of files) {
    const status = completedFileStatus(file, sequenceByReworkId, reworkMetaById);
    const existing = groups.get(status.label);
    if (existing) existing.files.push(file);
    else groups.set(status.label, { key: status.label, label: status.label, tone: status.tone, files: [file] });
  }
  return [...groups.values()].sort((a, b) => {
    const latest = (group: typeof a) => Math.max(0, ...group.files.map((f) => (f.createdAt ? Date.parse(f.createdAt) : 0)));
    return latest(b) - latest(a);
  });
}

const CLIQ_WEB_ROOT = "https://cliq.zoho.com.au";

function cliqChatUrl(chatId: string | null | undefined): string | null {
  if (!chatId) return null;
  const companyId = chatId.match(/_(\d+)$/)?.[1];
  if (companyId) {
    return `${CLIQ_WEB_ROOT}/company/${encodeURIComponent(companyId)}/chats/${encodeURIComponent(chatId)}`;
  }
  return `${CLIQ_WEB_ROOT}/app/chats/${encodeURIComponent(chatId)}`;
}

type JobMessageUi = { id: string; user: string; avatar: string; text: string; time: string; isMe: boolean };

const INITIAL_MESSAGES: JobMessageUi[] = [];

const INITIAL_TIMER_LOGS: Array<{ id: string; user: string; duration: string; task: string; date: string }> = [];

type LocalChecklistState = {
  v: 1;
  items: Array<Pick<ChecklistItem, "id" | "done" | "status"> & { reworkReason?: string }>;
  uploads: Record<string, number>;
};

function checklistStorageKey(jobId: string, userId?: string | null) {
  return userId ? `jfm_job_${jobId}_checklist_${userId}_v1` : `jfm_job_${jobId}_checklist_v1`;
}

function readChecklistState(jobId: string): LocalChecklistState | null {
  try {
    const raw = localStorage.getItem(checklistStorageKey(jobId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const obj = parsed as Record<string, unknown>;
    if (obj.v !== 1) return null;
    if (!Array.isArray(obj.items)) return null;
    const uploads = (obj.uploads && typeof obj.uploads === "object") ? (obj.uploads as Record<string, number>) : {};
    const items = obj.items
      .map((x) => {
        if (!x || typeof x !== "object") return null;
        const i = x as Record<string, unknown>;
        const id = typeof i.id === "number" ? i.id : null;
        const done = typeof i.done === "boolean" ? i.done : null;
        const status = i.status === "pending" || i.status === "in_progress" || i.status === "completed" || i.status === "rework" ? i.status : null;
        const reworkReason = typeof i.reworkReason === "string" && i.reworkReason.trim() ? i.reworkReason.trim() : undefined;
        if (id == null || done == null || status == null) return null;
        return { id, done, status, ...(reworkReason ? { reworkReason } : {}) };
      })
      .filter((x): x is LocalChecklistState["items"][number] => x != null);
    return { v: 1, items, uploads };
  } catch {
    return null;
  }
}

function writeChecklistState(jobId: string, state: LocalChecklistState, userId?: string | null) {
  try {
    localStorage.setItem(checklistStorageKey(jobId, userId), JSON.stringify(state));
  } catch {
  }
}

const TABS = [
  { id: "overview", label: "Overview", icon: Briefcase },
  { id: "files", label: "Files", icon: FileText },
  { id: "notes", label: "Notes", icon: StickyNote },
  { id: "communication", label: "Chat", icon: MessageCircle },
  { id: "logs", label: "Timer Logs", icon: Clock },
  { id: "completion", label: "Comments", icon: MessageSquare },
  { id: "mistakes", label: "Mistakes", icon: AlertTriangle },
  { id: "appreciation", label: "Appreciation", icon: Award },
] as const;

type TabId = typeof TABS[number]["id"];

function deletedFileSectionLabel(a: AttachmentApi): string {
  if (a.checklistItemId != null) {
    if (isCompletedAttachment(a)) return "Checklist · Completed";
    if (isReworkAttachment(a)) return "Checklist · Rework";
    return "Checklist";
  }
  if (isNoteAttachment(a)) return "Notes";
  if (isReviewAttachment(a)) return "Review";
  if (isReworkAttachment(a)) return "Rework";
  if (isCompletedAttachment(a)) return "Completed";
  return "Job Files";
}

function parseAttachmentList(data: unknown): AttachmentApi[] {
  return Array.isArray(data) ? (data as AttachmentApi[]) : [];
}

function normalizeJobDetailTab(value: string | null): TabId | null {
  if (!value) return null;
  if (value === "checklist") return "files";
  if (
    value === "overview" ||
    value === "files" ||
    value === "notes" ||
    value === "communication" ||
    value === "logs" ||
    value === "completion" ||
    value === "mistakes" ||
    value === "appreciation"
  ) {
    return value;
  }
  return null;
}


function fileTypeLabel(name: string): string {
  const ext = attachmentExtension(name);
  if (["png", "jpg", "jpeg", "gif", "svg", "webp", "heic", "heif", "bmp", "tif", "tiff"].includes(ext)) return "Image";
  if (["mp4", "mov", "avi", "mkv", "webm", "m4v", "wmv"].includes(ext)) return "Video";
  if (["mp3", "wav", "aac", "m4a"].includes(ext)) return "Audio";
  if (ext === "pdf") return "PDF";
  if (["zip", "rar", "7z"].includes(ext)) return "Archive";
  if (["doc", "docx"].includes(ext)) return "Word";
  if (["xls", "xlsx", "csv"].includes(ext)) return "Spreadsheet";
  if (ext === "txt") return "Text";
  return ext ? ext.toUpperCase() : "File";
}

function formatTime(s: number) {
  return `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function formatHoursMinutes(s: number) {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const first = parts[0]?.[0] ?? "";
  const second = (parts[1]?.[0] ?? parts[0]?.[1] ?? "");
  return `${first}${second}`.toUpperCase();
}

function juniorDisplayName(name: string | null | undefined): string {
  const trimmed = name?.trim();
  return trimmed || "Junior trainee";
}

export default function JobDetail({ role = "user", id }: Props) {
  const routePath = role === "supervisor" ? "/supervisor/jobs/:id"
    : role === "coordinator" ? "/coordinator/jobs/:id"
    : role === "admin" ? "/admin/jobs/:id"
    : role === "super-admin" ? "/super-admin/jobs/:id"
    : "/user/jobs/:id";
  const [, params] = useRoute(routePath);
  const [location] = useLocation();
  const jobId = id || params?.id || "";
  const jobQuery = useGetJob(jobId);
  const updateJobMutation = useUpdateJob();
  const assignablesQuery = useListAssignableUsers();
  const { user: currentUser } = useAuth();
  const uploadProgress = useUploadProgress();
  const timeLogsQuery = useGetTimeLogs();
  const qc = useQueryClient();
  const job = jobQuery.data;
  const canUseJobTimer = useMemo(() => {
    if (!job?.id) return false;
    if (
      job.status === "completed" ||
      job.status === "cancelled" ||
      job.status === "on_hold" ||
      job.status === "awaiting_supervisor" ||
      job.status === "awaiting_admin" ||
      job.status === "awaiting_super_admin"
    ) {
      return false;
    }
    if (role === "user") return true;
    // Supervising supervisor uses review-check timer; field-work timer only when no assignee.
    if (
      role === "supervisor" &&
      currentUser?.id &&
      job.supervisor?.id === currentUser.id &&
      !job.assignee?.id
    ) {
      return true;
    }
    return false;
  }, [role, job?.id, job?.status, job?.supervisor?.id, job?.assignee?.id, currentUser?.id]);
  const {
    running,
    setRunning,
    seconds,
    setSeconds,
    task: serverTimerTask,
    refresh: refreshServerTimer,
  } = useServerAuthoritativeTimer({ jobId: job?.id, enabled: canUseJobTimer });
  const checklistWorkerUserId = useMemo(() => {
    if (role === "user") return null;
    if (canUseJobTimer && role === "supervisor") return currentUser?.id ?? null;
    return job?.assignee?.id ?? null;
  }, [role, canUseJobTimer, currentUser?.id, job?.assignee?.id]);
  const checklistStateUrl = (jobId: string) =>
    checklistWorkerUserId
      ? `/api/jobs/${jobId}/checklist-state?userId=${encodeURIComponent(checklistWorkerUserId)}`
      : `/api/jobs/${jobId}/checklist-state`;
  const checklistPatchBody = (payload: Record<string, unknown>) =>
    checklistWorkerUserId ? { ...payload, userId: checklistWorkerUserId } : payload;
  const meta = useMemo(() => {
    const parsed = parseJobMeta(job?.description);
    const apiChecklist = (job as ApiJob & { checklist?: ChecklistTemplateItem[] })?.checklist;
    const checklist =
      Array.isArray(apiChecklist) && apiChecklist.length > 0 ? apiChecklist : parsed.checklist;
    return { descriptionText: parsed.descriptionText, checklist };
  }, [job?.description, job]);
  const checklistTemplateKey = useMemo(() => JSON.stringify(meta.checklist), [meta.checklist]);
  const [attachments, setAttachments] = useState<AttachmentApi[]>([]);
  const [deletedAttachments, setDeletedAttachments] = useState<AttachmentApi[]>([]);
  const [deletedFilesOpen, setDeletedFilesOpen] = useState(false);
  const [completedFileGroupsOpen, setCompletedFileGroupsOpen] = useState<Record<string, boolean>>({});
  const [jobMembers, setJobMembers] = useState<
    Array<{
      id: string;
      name: string;
      role: Role;
      accountStatus?: string | null;
      lastSeenAt?: string | null;
      lastSignInAt?: string | null;
      activeTimer?: { isLive: boolean; jobId: string | null; task: string } | null;
    }>
  >([]);

  const jobMemberLiveStatus = (member: (typeof jobMembers)[number]): LiveUserStatus =>
    resolveLiveUserStatus({
      accountStatus: member.accountStatus,
      lastSeenAt: member.lastSeenAt,
      lastSignInAt: member.lastSignInAt,
      activeTimerIsLive: !!member.activeTimer?.isLive,
    });

  useEffect(() => {
    if (!job?.id) {
      setAttachments([]);
      setDeletedAttachments([]);
      return;
    }
    const canViewDeleted = role === "admin" || role === "super-admin";
    let cancelled = false;
    (async () => {
      try {
        const [liveRes, deletedRes] = await Promise.all([
          fetch(`/api/jobs/${job.id}/attachments`, { credentials: "include" }),
          canViewDeleted
            ? fetch(`/api/jobs/${job.id}/attachments?deleted=1`, { credentials: "include" })
            : Promise.resolve(null),
        ]);
        if (!cancelled) {
          setAttachments(liveRes.ok ? parseAttachmentList(await liveRes.json()) : []);
          if (deletedRes?.ok) {
            setDeletedAttachments(parseAttachmentList(await deletedRes.json()));
          } else {
            setDeletedAttachments([]);
          }
        }
      } catch {
        if (!cancelled) {
          setAttachments([]);
          setDeletedAttachments([]);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [job?.id, role]);

  useEffect(() => {
    if (!job?.id) {
      setJobMembers([]);
      return;
    }
    let cancelled = false;
    const loadMembers = async () => {
      try {
        const res = await fetch(`/api/jobs/${job.id}/members`, { credentials: "include" });
        if (!res.ok) return;
        const data = (await res.json()) as unknown;
        if (!Array.isArray(data)) return;
        if (!cancelled) setJobMembers(data as typeof jobMembers);
      } catch {
      }
    };
    void loadMembers();
    const id = window.setInterval(loadMembers, 15_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [job?.id]);

  const [jobJuniors, setJobJuniors] = useState<JobJunior[]>([]);
  const [juniorNowMs, setJuniorNowMs] = useState(() => Date.now());

  const loadJobJuniors = async () => {
    if (!job?.id) {
      setJobJuniors([]);
      return;
    }
    try {
      const rows = await fetchJobJuniors(job.id);
      setJobJuniors(rows);
    } catch {
      setJobJuniors([]);
    }
  };

  useEffect(() => {
    if (!job?.id) {
      setJobJuniors([]);
      return;
    }
    let cancelled = false;
    const load = async () => {
      try {
        const rows = await fetchJobJuniors(job.id);
        if (!cancelled) setJobJuniors(rows);
      } catch {
        if (!cancelled) setJobJuniors([]);
      }
    };
    void load();
    const id = window.setInterval(load, 15_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [job?.id]);

  const anyJuniorRunning = jobJuniors.some((j) => j.running);
  useEffect(() => {
    if (!anyJuniorRunning) return;
    const id = window.setInterval(() => setJuniorNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [anyJuniorRunning]);

  const juniorTotalSeconds = jobJuniors.reduce(
    (sum, j) => sum + liveJuniorElapsedSeconds(j, juniorNowMs),
    0,
  );
  const namedJuniorTimes = jobJuniors.map((junior) => ({
    id: junior.id,
    name: juniorDisplayName(junior.name),
    seconds: liveJuniorElapsedSeconds(junior, juniorNowMs),
    running: junior.running,
    updatedAt: junior.updatedAt,
  }));

  const tabFromQuery = (() => {
    try {
      return normalizeJobDetailTab(new URLSearchParams(window.location.search).get("tab"));
    } catch {
      return null;
    }
  })();
  const defaultTab: TabId = tabFromQuery ?? (role === "supervisor" || role === "coordinator" ? "overview" : "files");
  const [tab, setTab] = useState<TabId>(defaultTab);
  const unreadTabs = useJobTabUnread(jobId || job?.id, tab);
  const completedFilesSectionRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (tab !== "files" || !job?.id || (role !== "admin" && role !== "super-admin")) return;
    setDeletedFilesOpen(false);
    let cancelled = false;
    (async () => {
      try {
        const deletedRes = await fetch(`/api/jobs/${job.id}/attachments?deleted=1`, { credentials: "include" });
        if (!cancelled && deletedRes.ok) {
          setDeletedAttachments(parseAttachmentList(await deletedRes.json()));
        }
      } catch {
        // Keep the last successful deleted list if a refresh fails.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [tab, job?.id, role]);

  const scrollToCompletedFiles = () => {
    completedFilesSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  useEffect(() => {
    try {
      const normalized = normalizeJobDetailTab(new URLSearchParams(window.location.search).get("tab"));
      if (normalized) setTab(normalized);
    } catch {
    }
  }, [location, jobId]);
  const [checklist, setChecklist] = useState<ChecklistItem[]>([]);
  const [files, setFiles] = useState(INITIAL_FILES);
  const [messages, setMessages] = useState(INITIAL_MESSAGES);
  const [cliqChannel, setCliqChannel] = useState<JobCliqChannelApi | null>(null);
  const [draft, setDraft] = useState("");
  const [reworkOpen, setReworkOpen] = useState(false);
  const [editingRework, setEditingRework] = useState<JobReworkApi | null>(null);
  const [cancellingReworkId, setCancellingReworkId] = useState<string | null>(null);
  const [reworkTargetItem, setReworkTargetItem] = useState<ChecklistItem | null>(null);
  const [reworkReason, setReworkReason] = useState("");
  const [reworkCategory, setReworkCategory] = useState("rework");
  const [reworkSeverity, setReworkSeverity] = useState<"low" | "medium" | "high">("medium");
  const [reworkComments, setReworkComments] = useState("");
  const [reworkDueAt, setReworkDueAt] = useState("");
  const [reworkPendingFiles, setReworkPendingFiles] = useState<File[]>([]);
  const [reworkOrigin, setReworkOrigin] = useState<ReworkOrigin | null>(null);
  const [reworkSubmitting, setReworkSubmitting] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [holdDialogOpen, setHoldDialogOpen] = useState(false);
  const [holdSubmitting, setHoldSubmitting] = useState(false);
  const [reassignOpen, setReassignOpen] = useState(false);
  const [reassignTo, setReassignTo] = useState("");
  const [reassignSaving, setReassignSaving] = useState(false);
  const [reworks, setReworks] = useState<JobReworkApi[]>([]);
  const [mistakesLogToken, setMistakesLogToken] = useState(0);
  const [appreciationLogToken, setAppreciationLogToken] = useState(0);
  const [remarksDraft, setRemarksDraft] = useState("");
  const [commentsDraft, setCommentsDraft] = useState("");
  const [savingNotes, setSavingNotes] = useState(false);
  const [notesSaveError, setNotesSaveError] = useState<string | null>(null);
  const [approveOpen, setApproveOpen] = useState(false);
  const [missingTimeOpen, setMissingTimeOpen] = useState(false);
  const [missingTimeSaving, setMissingTimeSaving] = useState(false);
  const [approveMode, setApproveMode] = useState<"escalate" | "finalize">("escalate");
  const [approveComment, setApproveComment] = useState("");
  const [approvePhotos, setApprovePhotos] = useState<File[]>([]);
  const [approveSubmitting, setApproveSubmitting] = useState(false);
  const [approveProgress, setApproveProgress] = useState<string | null>(null);
  const [jobApproved, setJobApproved] = useState(false);
  const [submitReviewOpen, setSubmitReviewOpen] = useState(false);
  const [submitReviewComment, setSubmitReviewComment] = useState("");
  const [submitReviewPhotos, setSubmitReviewPhotos] = useState<File[]>([]);
  const [submitReviewSubmitting, setSubmitReviewSubmitting] = useState(false);
  const [submitReviewProgress, setSubmitReviewProgress] = useState<string | null>(null);
  const [submitReviewDone, setSubmitReviewDone] = useState(false);
  const [notesRefreshKey, setNotesRefreshKey] = useState(0);
  const [hasWorkerNotes, setHasWorkerNotes] = useState(false);
  useEffect(() => {
    if (!job?.id) {
      setHasWorkerNotes(false);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/jobs/${job.id}/notes`, { credentials: "include" });
        if (!res.ok) {
          if (!cancelled) setHasWorkerNotes(false);
          return;
        }
        const data = (await res.json()) as Array<{ noteType?: string }>;
        if (cancelled) return;
        setHasWorkerNotes(
          Array.isArray(data) &&
            data.some((note) => note.noteType !== "completion" && note.noteType !== "internal"),
        );
      } catch {
        if (!cancelled) setHasWorkerNotes(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [job?.id, notesRefreshKey]);
  const [showStartTimerReminder, setShowStartTimerReminder] = useState(false);
  const [fileSubTab, setFileSubTab] = useState<"input" | "output" | "notes">("input");
  const { search: fileSearch, setSearch: setFileSearch, headerSearch: filesHeaderSearch } = useDashboardSearch("Search files…");
  const [selectedJobFileIds, setSelectedJobFileIds] = useState<string[]>([]);
  const [jobFilesZipLoading, setJobFilesZipLoading] = useState(false);
  const [previewAttachment, setPreviewAttachment] = useState<AttachmentApi | null>(null);
  const [notes, setNotes] = useState(INITIAL_NOTES);
  const [noteDraft, setNoteDraft] = useState("");
  const [expandedGroup, setExpandedGroup] = useState<string | null>(null);
  const [selectedChecklistItem, setSelectedChecklistItem] = useState<ChecklistItem | null>(null);
  const [checklistUploads, setChecklistUploads] = useState<Record<number, number>>({});
  const [taskDialogOpen, setTaskDialogOpen] = useState(false);
  const [taskDialogValue, setTaskDialogValue] = useState("");
  const [taskDialogError, setTaskDialogError] = useState<string | null>(null);
  const [reviewCheckSession, setReviewCheckSession] = useState<ReviewCheckSession | null>(null);
  /** Saved review-check logs from past checks on this job — not shown in the live banner timer. */
  const [reviewCheckTotalLoggedSeconds, setReviewCheckTotalLoggedSeconds] = useState(0);
  const [reviewCheckTick, setReviewCheckTick] = useState(0);
  const taskDialogResolverRef = useRef<((task: string | null) => void) | null>(null);
  const uploadChecklistIdRef = useRef<number | null>(null);
  const AUTO_STOP_S = TIMER_AUTO_STOP_S;

  useEffect(() => {
    if (tab !== "files") setFileSearch("");
  }, [tab, setFileSearch]);

  useEffect(() => {
    setSelectedJobFileIds([]);
  }, [job?.id]);

  const loadReworks = async () => {
    if (!job?.id) {
      setReworks([]);
      return;
    }
    try {
      const res = await fetch(`/api/jobs/${job.id}/reworks`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to load reworks");
      const data = (await res.json()) as unknown;
      setReworks(Array.isArray(data) ? (data as JobReworkApi[]) : []);
    } catch {
      setReworks([]);
    }
  };

  useEffect(() => {
    void loadReworks();
  }, [job?.id]);

  const cancelActiveRework = async (rw: JobReworkApi) => {
    if (!job?.id) return;
    const label = reworkSequenceLabel(rw.reworkOrigin, originSequenceByReworkId(reworks).get(rw.id) ?? rw.cycleNumber);
    if (
      !window.confirm(
        `Cancel ${label}? The job will return to the step it was on before this rework (with the worker, supervisor, admin, or super admin). A cancellation note is posted to the job channel.`,
      )
    ) {
      return;
    }
    setCancellingReworkId(rw.id);
    try {
      const res = await fetch(`/api/jobs/${job.id}/reworks/${rw.id}/cancel`, {
        method: "POST",
        credentials: "include",
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error || "Failed to cancel rework");
      }
      await Promise.all([
        qc.invalidateQueries({ queryKey: getGetJobQueryKey(job.id) }),
        qc.invalidateQueries({ queryKey: getListJobsQueryKey() }),
        loadReworks(),
      ]);
    } catch (err) {
      window.alert(err instanceof Error ? err.message : "Failed to cancel rework");
    } finally {
      setCancellingReworkId(null);
    }
  };

  useEffect(() => {
    setRemarksDraft(((job as any)?.remarks as string | null | undefined) ?? "");
    setCommentsDraft(((job as any)?.comments as string | null | undefined) ?? "");
    setNotesSaveError(null);
  }, [job?.id, (job as any)?.remarks, (job as any)?.comments]);

  const canEditJobNotes = role === "supervisor" || role === "admin" || role === "super-admin";
  const canManageJobHeader =
    role === "supervisor" || role === "admin" || role === "super-admin";
  const canEditCompletedJob = role === "admin" || role === "super-admin";
  const canEditOrReassignJob =
    job?.status !== "cancelled" &&
    (job?.status !== "completed" ? canManageJobHeader : canEditCompletedJob);
  const workers = useMemo(
    () => (assignablesQuery.data ?? []).filter((u) => u.role === "user"),
    [assignablesQuery.data],
  );

  const canUploadCompletedFiles =
    role === "user" ||
    role === "super-admin" ||
    role === "admin" ||
    role === "coordinator" ||
    (role === "supervisor" && canUseJobTimer);
  const canUploadJobReferenceFiles =
    role === "super-admin" ||
    role === "admin" ||
    role === "coordinator";
  const canManageChecklistAsSupervisor =
    role === "super-admin" || role === "admin" || (role === "supervisor" && !canUseJobTimer);
  const canPickReworkOrigin =
    currentUser?.role === "admin" || currentUser?.role === "super-admin";
  const canResumeFromHold =
    (role === "supervisor" || role === "admin" || role === "super-admin") &&
    job?.status === "on_hold";
  const canPutJobOnHold =
    (role === "supervisor" || role === "admin" || role === "super-admin") &&
    job?.status !== "cancelled" &&
    job?.status !== "on_hold" &&
    (job?.status !== "completed" || role === "admin" || role === "super-admin");
  const canDeleteAttachment = (attachment: { uploadedById?: string | null }) =>
    attachment.uploadedById === currentUser?.id || role === "admin" || role === "super-admin";
  const canRestoreDeletedFiles = role === "admin" || role === "super-admin";
  const canEditRework = role === "supervisor" || role === "admin" || role === "super-admin";
  const canEditJuniors =
    !!job &&
    job.status !== "cancelled" &&
    (job.status === "completed"
      ? role === "admin" || role === "super-admin"
      : role === "user" ||
        role === "admin" ||
        role === "super-admin" ||
        job.assignee?.id === currentUser?.id ||
        (role === "supervisor" && job.supervisor?.id === currentUser?.id) ||
        jobMembers.some((m) => m.id === currentUser?.id && m.role === "user"));
  const canMarkJobForRework =
    job?.status !== "cancelled" &&
    ((role === "admin" || role === "super-admin") ||
      (role === "supervisor" && job?.status !== "completed" && job?.status !== "on_hold"));
  const showActiveJobReviewActions =
    job?.status !== "completed" && job?.status !== "cancelled" && job?.status !== "on_hold";

  const resetReworkForm = () => {
    setEditingRework(null);
    setReworkTargetItem(null);
    setReworkReason("");
    setReworkCategory("rework");
    setReworkSeverity("medium");
    setReworkComments("");
    setReworkDueAt("");
    setReworkPendingFiles([]);
    setReworkOrigin(null);
  };

  const appendReworkPendingFiles = (incoming: File[]) => {
    if (incoming.length === 0) return;
    const allowed = filterJobFiles(incoming);
    if (allowed.length === 0) {
      window.alert(JOB_FILE_REJECTED_MESSAGE);
      return;
    }
    if (allowed.length < incoming.length) {
      window.alert(
        `${incoming.length - allowed.length} file(s) skipped — invalid file name or exceeds the 200 MB limit.`,
      );
    }
    setReworkPendingFiles((prev) => {
      const seen = new Set(prev.map((f) => `${f.name}\0${f.size}\0${f.lastModified}`));
      const next = [...prev];
      for (const file of allowed) {
        const key = `${file.name}\0${file.size}\0${file.lastModified}`;
        if (seen.has(key)) continue;
        seen.add(key);
        next.push(file);
      }
      return next;
    });
  };

  const openCreateReworkModal = (item?: ChecklistItem | null) => {
    resetReworkForm();
    if (item) setReworkTargetItem(item);
    setReworkOpen(true);
  };

  const openEditReworkModal = (rw: JobReworkApi) => {
    setEditingRework(rw);
    setReworkTargetItem(
      rw.checklistItemId != null
        ? checklist.find((c) => c.id === rw.checklistItemId) ?? null
        : null,
    );
    setReworkReason(rw.reason);
    setReworkCategory(rw.category);
    setReworkSeverity(
      rw.severity === "low" || rw.severity === "high" ? rw.severity : "medium",
    );
    setReworkComments(rw.comments ?? "");
    setReworkDueAt(toDatetimeLocalValue(rw.dueAt));
    setReworkOrigin(
      rw.reworkOrigin === "internal" || rw.reworkOrigin === "external" ? rw.reworkOrigin : null,
    );
    setReworkPendingFiles([]);
    setReworkOpen(true);
  };

  const openApproveModal = (mode: "escalate" | "finalize") => {
    setApproveMode(mode);
    setApproveOpen(true);
  };

  const openEditModal = () => {
    if (!job) return;
    setEditOpen(true);
  };

  const openReassignModal = () => {
    setReassignTo(job?.assignee?.id ?? "");
    setReassignOpen(true);
  };

  const saveReassign = async () => {
    if (!job?.id) return;
    setReassignSaving(true);
    try {
      await updateJobMutation.mutateAsync({
        id: job.id,
        data: { assigneeId: reassignTo || null },
      });
      await qc.invalidateQueries({ queryKey: getGetJobQueryKey(job.id) });
      await qc.invalidateQueries({ queryKey: getListJobsQueryKey() });
      setReassignOpen(false);
    } catch (err) {
      alert(err instanceof ApiError ? err.message : err instanceof Error ? err.message : "Failed to reassign job");
    } finally {
      setReassignSaving(false);
    }
  };

  const jobWorkers = useMemo(() => {
    const out: Array<{ id: string; name: string }> = [];
    if (job?.assignee?.id) {
      out.push({ id: job.assignee.id, name: job.assignee.name ?? "Assignee" });
    }
    for (const member of job?.assignees ?? []) {
      if (member?.id && (!member.role || member.role === "user") && !out.some((w) => w.id === member.id)) {
        out.push({ id: member.id, name: member.name ?? "Worker" });
      }
    }
    for (const member of jobMembers) {
      if (member.role === "user" && member.id && !out.some((w) => w.id === member.id)) {
        out.push({ id: member.id, name: member.name ?? "Worker" });
      }
    }
    return out;
  }, [job?.assignee, job?.assignees, jobMembers]);
  const mistakePeople = useMemo(() => {
    const out: Array<{ id: string; name: string; role?: string }> = jobWorkers.map((w) => ({
      ...w,
      role: "user",
    }));
    const addSupervisor = (id?: string | null, name?: string | null) => {
      if (!id || out.some((p) => p.id === id)) return;
      out.push({ id, name: name ?? "Supervisor", role: "supervisor" });
    };
    addSupervisor(job?.supervisor?.id, job?.supervisor?.name);
    for (const member of job?.assignees ?? []) {
      if (member?.role === "supervisor") addSupervisor(member.id, member.name);
    }
    for (const member of jobMembers) {
      if (member.role === "supervisor") addSupervisor(member.id, member.name);
    }
    return out;
  }, [jobWorkers, job?.supervisor, job?.assignees, jobMembers]);
  const assignedUserNames = useMemo(() => {
    if (jobWorkers.length > 0) return jobWorkers.map((w) => w.name).join(", ");
    return job?.assignee?.name ?? "Unassigned";
  }, [jobWorkers, job?.assignee?.name]);
  const assignedUserHeading = jobWorkers.length > 1 ? "Assigned Users" : "Assigned User";
  const canAddMissingTime =
    currentUser?.role === "admin" || currentUser?.role === "super-admin";
  const jobNotesDirty =
    remarksDraft !== (((job as any)?.remarks as string | null | undefined) ?? "") ||
    commentsDraft !== (((job as any)?.comments as string | null | undefined) ?? "");

  const saveJobNotes = async () => {
    if (!job?.id || !canEditJobNotes) return;
    setSavingNotes(true);
    setNotesSaveError(null);
    try {
      const updated = await updateJobMutation.mutateAsync({
        id: job.id,
        data: {
          remarks: remarksDraft.trim() || null,
          comments: commentsDraft.trim() || null,
        },
      });
      qc.setQueryData(getGetJobQueryKey(job.id), updated);
      void qc.invalidateQueries({ queryKey: getListJobsQueryKey() });
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : err instanceof Error ? err.message : "Failed to save notes";
      setNotesSaveError(msg);
    } finally {
      setSavingNotes(false);
    }
  };

  const canShowReviewCheck =
    (job?.status === "awaiting_supervisor" ||
      (job?.status === "awaiting_admin" && !job.supervisor?.id)) &&
    ((role === "supervisor" && job.supervisor?.id === currentUser?.id) ||
      role === "admin" ||
      role === "super-admin");
  // Only one blue timer banner at a time — review check and field-work never stack.
  const showFieldWorkTimer = canUseJobTimer && !canShowReviewCheck;
  const reviewCheckRunning =
    !!reviewCheckSession &&
    reviewCheckSession.jobId === job?.id &&
    isActiveReviewCheckSessionRunning(reviewCheckSession);
  const reviewCheckPausedOnJob =
    !!reviewCheckSession &&
    reviewCheckSession.jobId === job?.id &&
    !reviewCheckRunning &&
    !reviewCheckSession.segmentStartedAt &&
    (reviewCheckSession.accumulatedSeconds ?? 0) > 0;
  const reviewCheckDisplaySeconds = useMemo(() => {
    return reviewCheckBannerSeconds(reviewCheckSession, job?.id);
  }, [reviewCheckSession, job?.id, reviewCheckTick]);

  useEffect(() => {
    if (!canShowReviewCheck || !job?.id) {
      setReviewCheckSession(null);
      setReviewCheckTotalLoggedSeconds(0);
      return;
    }
    let cancelled = false;
    const load = async () => {
      try {
        const [time, sessions] = await Promise.all([
          fetchJobReviewCheckTime(job.id),
          fetchActiveReviewCheckSessions(),
        ]);
        if (cancelled) return;
        if (time) setReviewCheckTotalLoggedSeconds(time.savedSeconds);
        const onThisJob = sessions.filter((s) => s.jobId === job.id);
        const mine =
          role === "supervisor"
            ? onThisJob.find((s) => s.supervisorId === currentUser?.id) ?? null
            : onThisJob[0] ?? null;
        setReviewCheckSession(mine);
      } catch {
      }
    };
    void load();
    const id = window.setInterval(load, 15_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [canShowReviewCheck, job?.id, role, currentUser?.id]);

  useEffect(() => {
    if (!reviewCheckRunning) return;
    const id = window.setInterval(() => setReviewCheckTick((t) => t + 1), 1000);
    return () => window.clearInterval(id);
  }, [reviewCheckRunning]);

  useEffect(() => {
    if (!reviewCheckRunning || role !== "supervisor") return;
    const id = window.setInterval(() => {
      void heartbeatReviewCheckSession()
        .then((s) => {
          if (s) setReviewCheckSession(s);
        })
        .catch(() => {});
    }, REVIEW_CHECK_HEARTBEAT_INTERVAL_MS);
    void heartbeatReviewCheckSession().catch(() => {});
    return () => window.clearInterval(id);
  }, [reviewCheckRunning, role]);

  const startReviewCheck = async () => {
    if (!job?.id) return;
    if (
      reviewCheckSession?.jobId === job.id &&
      isActiveReviewCheckSessionRunning(reviewCheckSession)
    ) {
      return;
    }
    try {
      const session = await startReviewCheckSession(job.id);
      if (session) setReviewCheckSession(session);
      await qc.invalidateQueries({ queryKey: getGetJobQueryKey(job.id) });
      await qc.invalidateQueries({ queryKey: getListJobsQueryKey() });
      const time = await fetchJobReviewCheckTime(job.id);
      if (time) setReviewCheckTotalLoggedSeconds(time.savedSeconds);
    } catch (err) {
      window.alert(err instanceof Error ? err.message : "Failed to start checking");
    }
  };

  const pauseReviewCheck = async () => {
    try {
      const session = await pauseReviewCheckSession();
      if (session) setReviewCheckSession(session);
      if (job?.id) {
        const time = await fetchJobReviewCheckTime(job.id);
        if (time) setReviewCheckTotalLoggedSeconds(time.savedSeconds);
        await qc.invalidateQueries({ queryKey: getGetJobQueryKey(job.id) });
      }
    } catch (err) {
      window.alert(err instanceof Error ? err.message : "Failed to pause checking");
    }
  };

  const timerStorageKey = (jid: string) => `job_timer_v1:${jid}`;
  const readTimerState = readJobTimerState;
  const writeTimerState = (jid: string, state: { running: boolean; startedAt: number | null; accumulated: number; task?: string }) => {
    writeJobTimerState(jid, { ...state, task: state.task ?? "" });
  };
  const readGlobalTimerState = () => {
    try {
      const raw = localStorage.getItem("global_timer_v1");
      if (!raw) return null;
      const data = JSON.parse(raw) as any;
      if (!data || data.v !== 1) return null;
      return {
        running: !!data.running,
        startedAt: typeof data.startedAt === "number" ? data.startedAt : null,
        accumulated: typeof data.accumulated === "number" ? data.accumulated : 0,
        task: typeof data.task === "string" ? data.task : "",
        jobId: typeof data.jobId === "string" ? data.jobId : "",
      };
    } catch {
      return null;
    }
  };

  const writeGlobalTimerState = (state: { running: boolean; startedAt: number | null; accumulated: number; task: string; jobId: string }) => {
    try {
      localStorage.setItem("global_timer_v1", JSON.stringify({ v: 1, ...state }));
    } catch {
    }
  };

  const stopOtherRunningTimersAndSave = async () => {
    const currentJobId = job?.id;

    const serverMine = await fetchMyActiveTimerSession();
    if (serverMine?.segmentStartedAt && serverMine.jobId && serverMine.jobId !== currentJobId) {
      try {
        await stopTimerSession();
      } catch {
        // Server may already have switched sessions.
      }
    }

    const g = readGlobalTimerState();
    if (g?.running) {
      try {
        await stopTimerSession();
      } catch {
        // ignore — local state cleared below
      }
      writeGlobalTimerState({ running: false, startedAt: null, accumulated: 0, task: "", jobId: "" });
    }

    // Server timer session is authoritative — clearing stale local keys avoids duplicate logs.
    clearOtherJobTimerLocalStates(currentJobId);

    qc.invalidateQueries({ queryKey: getGetTimeLogsQueryKey() });
  };

  const requestTask = () => {
    setTaskDialogValue("");
    setTaskDialogError(null);
    setTaskDialogOpen(true);
    return new Promise<string | null>((resolve) => {
      taskDialogResolverRef.current = resolve;
    });
  };

  const resolveTaskDialog = (value: string | null) => {
    const r = taskDialogResolverRef.current;
    taskDialogResolverRef.current = null;
    setTaskDialogOpen(false);
    setTaskDialogValue("");
    setTaskDialogError(null);
    r?.(value);
  };

  const pauseTimer = useCallback(() => {
    if (!job?.id) return;
    void pauseTimerSession()
      .then((session) => {
        dispatchTimerSessionSync(session);
        return refreshServerTimer();
      })
      .catch(() => {});
  }, [job?.id, refreshServerTimer]);

  const {
    showActivityPing,
    autoStopCountdown,
    dismissPing,
  } = useTimerActivityPing({
    running,
    jobLabel: job?.number ?? "this job",
    jobId: job?.id,
    onIdle: pauseTimer,
  });

  const startTimer = async () => {
    if (!job?.id) return;

    const serverMine = await fetchMyActiveTimerSession();
    if (serverMine?.jobId === job.id && isActiveTimerSessionRunning(serverMine)) {
      dispatchTimerSessionSync(serverMine);
      await refreshServerTimer();
      return;
    }

    await stopOtherRunningTimersAndSave();
    const state = readTimerState(job.id) ?? { running: false, startedAt: null, accumulated: 0, task: "" };
    const existingTask = state.task?.trim() ?? "";
    const nextTask = existingTask || (await requestTask())?.trim() || "";
    if (!nextTask) return;

    const session = await startTimerSession({
      jobId: job.id,
      task: nextTask,
    });
    if (!session) return;

    dispatchTimerSessionSync(session);
    await refreshServerTimer();
    await qc.invalidateQueries({ queryKey: getGetJobQueryKey(job.id) });
    await qc.invalidateQueries({ queryKey: getListJobsQueryKey() });
    await qc.invalidateQueries({ queryKey: getGetTimeLogsQueryKey() });
  };

  useEffect(() => {
    if (!job?.id || !job.status) return;
    const autoStop =
      job.status === "completed" ||
      job.status === "cancelled" ||
      job.status === "on_hold" ||
      job.status === "awaiting_supervisor" ||
      job.status === "awaiting_admin" ||
      job.status === "awaiting_super_admin";
    if (!autoStop) return;

    dismissPing();
    void (async () => {
      const session = await fetchMyActiveTimerSession();
      if (!session?.jobId || session.jobId !== job.id) return;
      try {
        await stopTimerSession();
      } catch {
        // Server may have already stopped the session on status change.
      }
      clearJobTimerState(job.id);
      await refreshServerTimer();
      await qc.invalidateQueries({ queryKey: getGetTimeLogsQueryKey() });
    })();
  }, [job?.id, job?.status, qc, refreshServerTimer, dismissPing]);

  // When admin/supervisor assigns rework, server clears active timers — resync from server.
  useEffect(() => {
    if (!canUseJobTimer || !job?.id || job.status !== "rework") return;
    void refreshServerTimer().then(() => {
      dismissPing();
      void qc.invalidateQueries({ queryKey: getGetTimeLogsQueryKey() });
    });
  }, [canUseJobTimer, job?.id, job?.status, qc, refreshServerTimer, dismissPing]);

  const timerWasRunningRef = useRef(false);
  useEffect(() => {
    timerWasRunningRef.current = running;
  }, [running]);

  useEffect(() => {
    if (!running || !canUseJobTimer || !job?.id) return;
    const syncPaused = (session: ActiveTimerSession | null) => {
      const wasRunning = timerWasRunningRef.current;
      dismissPing();
      void refreshServerTimer();
      if (wasRunning && job?.id) {
        void postTimerNotification(
          "Timer paused",
          `Your timer was paused for ${job.number ?? "this job"}. Time so far was saved. Tap Start Work to keep tracking.`,
          job.id,
        );
      }
    };
    const runHeartbeat = () => {
      void heartbeatTimerSession()
        .then((payload) => {
          if (!payload) {
            void refreshServerTimer();
            return;
          }
          return handleTimerHeartbeatSideEffects(payload, {
            onAutoPaused: (session) => {
              syncPaused(session);
              void qc.invalidateQueries({ queryKey: getGetTimeLogsQueryKey() });
            },
            onAutoStopped: () => {
              dismissPing();
              if (job?.id) clearJobTimerState(job.id);
              void refreshServerTimer();
              void qc.invalidateQueries({ queryKey: getGetTimeLogsQueryKey() });
            },
          });
        })
        .catch(() => {});
    };
    const id = window.setInterval(runHeartbeat, TIMER_HEARTBEAT_INTERVAL_MS);
    runHeartbeat();
    return () => window.clearInterval(id);
  }, [running, canUseJobTimer, job?.id, qc, refreshServerTimer]);

  useTimerHeartbeatOnVisible(running && canUseJobTimer, (payload) => {
    void handleTimerHeartbeatSideEffects(payload, {
      onAutoPaused: () => {
        const wasRunning = timerWasRunningRef.current;
        dismissPing();
        void refreshServerTimer();
        void qc.invalidateQueries({ queryKey: getGetTimeLogsQueryKey() });
        if (wasRunning && job?.id) {
          void postTimerNotification(
            "Timer paused",
            `Your timer was paused for ${job.number ?? "this job"}. Time so far was saved. Tap Start Work to keep tracking.`,
            job.id,
          );
        }
      },
      onAutoStopped: () => {
        if (!job?.id) return;
        dismissPing();
        clearJobTimerState(job.id);
        void refreshServerTimer();
        void qc.invalidateQueries({ queryKey: getGetTimeLogsQueryKey() });
      },
    });
  });

  useEffect(() => {
    if (!job?.id) return;

    const fromMeta = meta.checklist;
    const fromAttachments = (() => {
      const byItem = new Map<number, string>();
      for (const a of attachments) {
        if (a.checklistItemId == null) continue;
        const id = Number(a.checklistItemId);
        if (!Number.isFinite(id) || id <= 0) continue;
        if (!byItem.has(id)) byItem.set(id, a.fileName);
      }
      return [...byItem.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([id, fileName]) => ({ id, text: fileName, attachmentRequired: true as boolean | undefined }));
    })();

    const nextChecklist: ChecklistItem[] =
      fromMeta.length > 0
        ? fromMeta.map((t, idx) => ({
            id: idx + 1,
            text: t.text,
            done: false,
            desc: t.desc,
            attachmentRequired: true,
            status: "pending",
          }))
        : fromAttachments.map((t) => ({
            id: t.id,
            text: t.text,
            done: false,
            attachmentRequired: true,
            status: "pending" as const,
          }));

    let cancelled = false;
    (async () => {
      try {
        const url = checklistStateUrl(job.id);
        const res = await fetch(url, { credentials: "include" });
        if (!res.ok) throw new Error("Failed");
        const data = (await res.json()) as unknown;
        const api = Array.isArray(data) ? (data as Array<{
          itemId: number;
          status: ChecklistItem["status"];
          reworkReason: string | null;
          attachmentCount: number;
          files?: ChecklistFileApi[];
        }>) : [];
        const byId = new Map<number, {
          status: ChecklistItem["status"];
          reworkReason?: string;
          attachmentCount: number;
          files: ChecklistFileApi[];
        }>();
        for (const r of api) {
          if (typeof r.itemId !== "number") continue;
          byId.set(r.itemId, {
            status: r.status,
            ...(typeof r.reworkReason === "string" && r.reworkReason.trim() ? { reworkReason: r.reworkReason } : {}),
            attachmentCount: typeof r.attachmentCount === "number" ? r.attachmentCount : 0,
            files: Array.isArray(r.files) ? r.files : [],
          });
        }

        // If still no template, create items from checklist-state file rows
        let base = nextChecklist;
        if (base.length === 0) {
          base = [...byId.entries()]
            .filter(([, v]) => v.files.length > 0)
            .sort((a, b) => a[0] - b[0])
            .map(([id, v]) => ({
              id,
              text: v.files[0]?.fileName ?? `Task ${id}`,
              done: false,
              status: "pending" as const,
              files: v.files,
            }));
        }

        const hydrated = base.map((c) => {
          const saved = byId.get(c.id);
          if (!saved) return c;
          return {
            ...c,
            done: saved.status === "completed",
            status: saved.status,
            files: saved.files.length > 0 ? saved.files : c.files,
            ...(saved.reworkReason ? { reworkReason: saved.reworkReason } : {}),
          };
        });
        const uploads: Record<number, number> = {};
        for (const [id, v] of byId.entries()) uploads[id] = v.attachmentCount ?? 0;
        // Count instruction files (admin uploads) separately from worker completion uploads —
        // show attached instruction files on the item either way.
        for (const a of attachments) {
          if (a.checklistItemId == null) continue;
          const id = Number(a.checklistItemId);
          if (!uploads[id]) uploads[id] = 0;
        }
        if (!cancelled) {
          setChecklist(hydrated);
          setChecklistUploads(uploads);
          setSelectedChecklistItem((prev) => {
            if (!prev) return prev;
            return hydrated.find((item) => item.id === prev.id) ?? prev;
          });
          uploadChecklistIdRef.current = null;
        }
      } catch {
        if (!cancelled) {
          setChecklist(nextChecklist);
          setSelectedChecklistItem(null);
          setChecklistUploads({});
          uploadChecklistIdRef.current = null;
        }
      }
    })();
    return () => { cancelled = true; };
  }, [job?.id, job?.description, checklistTemplateKey, role, job?.assignee?.id, job?.progress, job?.status, attachments, checklistWorkerUserId]);

  // Remind to start timer every 30 minutes while on this job with no timer running yet.
  useEffect(() => {
    if (!canUseJobTimer || !job?.id || running || seconds > 0) {
      setShowStartTimerReminder(false);
      return;
    }
    // Do not nag when another worker is already timing this job.
    if (job.assignee?.id && job.assignee.id !== currentUser?.id) {
      setShowStartTimerReminder(false);
      return;
    }

    const tick = () => {
      setShowStartTimerReminder(true);
      void postTimerNotification(
        "Start your timer",
        timerStartReminderDescription(job.number ?? "this job"),
        job.id,
      );
    };

    const intervalId = window.setInterval(tick, TIMER_START_REMINDER_INTERVAL_S * 1000);
    return () => window.clearInterval(intervalId);
  }, [canUseJobTimer, job?.id, job?.number, job?.assignee?.id, currentUser?.id, running, seconds]);

  const completedCount = checklist.filter((c) => c.status === "completed").length;
  const checklistProgress = checklist.length > 0 ? Math.round((completedCount / checklist.length) * 100) : 0;

  const resolveActiveReworkIdForUpload = (checklistItemId?: number | null): string | null => {
    const active = reworks.filter((r) => isActiveReworkStatus(r.status));
    if (active.length === 0) return null;

    if (checklistItemId != null && checklistItemId > 0) {
      const itemRework = pickLatestRework(active.filter((r) => r.checklistItemId === checklistItemId));
      if (itemRework) return itemRework.id;
    }

    const jobRework = pickLatestRework(active.filter((r) => r.checklistItemId == null));
    if (jobRework) return jobRework.id;

    return pickLatestRework(active)?.id ?? null;
  };

  const activeJobLevelReworkId = useMemo(() => {
    const active = reworks.filter(
      (r) => isActiveReworkStatus(r.status) && r.checklistItemId == null,
    );
    return pickLatestRework(active)?.id ?? null;
  }, [reworks]);

  const jobLevelCompletedFiles = useMemo(
    () =>
      attachments.filter(
        (a) => a.checklistItemId == null && isCompletedAttachment(a),
      ),
    [attachments],
  );
  const hasJobLevelCompletedFiles = useMemo(
    () => jobLevelHasCompletedDeliverables(attachments, { activeJobReworkId: activeJobLevelReworkId }),
    [attachments, activeJobLevelReworkId],
  );
  const allChecklistItemsHaveCompletedUploads = useMemo(
    () =>
      checklist.length > 0 &&
      checklist.every((c) => {
        const activeReworkId =
          c.status === "rework" ? resolveActiveReworkIdForUpload(c.id) : null;
        return checklistItemHasCompletedUpload(c.files, {
          activeReworkId: activeReworkId ?? undefined,
        });
      }),
    [checklist, reworks],
  );
  const workerChecklistProgress = useMemo(() => {
    const rows = (job as ApiJob & {
      workerChecklistProgress?: Array<{
        userId: string;
        name: string;
        completedItems: number;
        totalItems: number;
        blocksSubmit?: boolean;
      }>;
    })?.workerChecklistProgress;
    return Array.isArray(rows) ? rows : [];
  }, [job]);
  const blockingWorkerProgress = useMemo(() => {
    if (workerChecklistProgress.length <= 1) return workerChecklistProgress;
    const me = currentUser?.id;
    if (me && (role === "user" || canUseJobTimer)) {
      return workerChecklistProgress.filter((row) => row.userId === me);
    }
    return workerChecklistProgress.filter((row) => row.blocksSubmit === true);
  }, [workerChecklistProgress, currentUser?.id, role, canUseJobTimer]);
  const allAssignedWorkersChecklistReady =
    blockingWorkerProgress.length === 0 ||
    blockingWorkerProgress.every((row) => row.totalItems > 0 && row.completedItems >= row.totalItems);
  const hasOwnCompletedDeliverables = useMemo(() => {
    if (hasJobLevelCompletedFiles) return true;
    const uid = currentUser?.id;
    if (!uid || (role !== "user" && !canUseJobTimer)) return false;
    return attachments.some(
      (a) =>
        a.checklistItemId == null &&
        isCompletedAttachment(a) &&
        (a.uploadedBy?.id === uid || a.uploadedById === uid) &&
        (!activeJobLevelReworkId || a.reworkId === activeJobLevelReworkId),
    );
  }, [attachments, currentUser?.id, role, canUseJobTimer, hasJobLevelCompletedFiles, activeJobLevelReworkId]);
  const canCompleteChecklistItem = (item: ChecklistItem) => {
    const activeReworkId =
      item.status === "rework" ? resolveActiveReworkIdForUpload(item.id) : null;
    return (
      checklistItemHasInstructionFile(item.files) &&
      hasOwnCompletedDeliverables &&
      checklistItemHasCompletedUpload(item.files, { activeReworkId: activeReworkId ?? undefined })
    );
  };
  const readyToSubmitReview =
    (role === "user" || canUseJobTimer) &&
    (job?.status === "in_progress" || job?.status === "rework") &&
    checklist.length > 0 &&
    completedCount === checklist.length &&
    hasOwnCompletedDeliverables &&
    allChecklistItemsHaveCompletedUploads &&
    allAssignedWorkersChecklistReady;
  const pendingTeammates = blockingWorkerProgress.filter(
    (row) => row.totalItems > 0 && row.completedItems < row.totalItems && row.userId !== currentUser?.id,
  );
  const waitingOnTeammates =
    (role === "user" || canUseJobTimer) &&
    (job?.status === "in_progress" || job?.status === "rework") &&
    checklist.length > 0 &&
    completedCount === checklist.length &&
    hasOwnCompletedDeliverables &&
    allChecklistItemsHaveCompletedUploads &&
    pendingTeammates.length > 0;
  const hasJobSupervisor = !!(job?.supervisor?.id ?? (job as { supervisorId?: string | null })?.supervisorId);
  const adminBypassesSupervisorReview =
    !hasJobSupervisor &&
    (job?.status === "awaiting_supervisor" || job?.status === "in_progress");
  const canAdminReviewAwaitingAdmin =
    (role === "admin" || role === "super-admin") && job?.status === "awaiting_admin";

  const submitJobForReview = async (comment: string, photos: File[]) => {
    if (!job?.id) return;
    setSubmitReviewSubmitting(true);
    setSubmitReviewProgress(null);
    try {
      await submitJobReviewWithPhotos({
        jobId: job.id,
        action: "submit_for_supervisor",
        comment,
        photos,
        onProgress: setSubmitReviewProgress,
      });
      clearJobTimerState(job.id);
      setRunning(false);
      setSeconds(0);
      void stopTimerSession().catch(() => {});
      await Promise.all([
        qc.invalidateQueries({ queryKey: getGetTimeLogsQueryKey() }),
        qc.invalidateQueries({ queryKey: getGetJobQueryKey(job.id) }),
        qc.invalidateQueries({ queryKey: getListJobsQueryKey() }),
        loadReworks(),
      ]);
      setNotesRefreshKey((k) => k + 1);
      setSubmitReviewDone(true);
      setTimeout(() => {
        setSubmitReviewOpen(false);
        setSubmitReviewDone(false);
        setSubmitReviewComment("");
        setSubmitReviewPhotos([]);
        setSubmitReviewProgress(null);
      }, 1400);
    } catch (err) {
      window.alert(err instanceof Error ? err.message : "Failed to submit for review");
    } finally {
      setSubmitReviewSubmitting(false);
      setSubmitReviewProgress(null);
    }
  };

  useEffect(() => {
    if (!approveOpen) {
      setApproveComment("");
      setApprovePhotos([]);
      setApproveSubmitting(false);
    }
  }, [approveOpen]);

  useEffect(() => {
    if (!submitReviewOpen) {
      setSubmitReviewComment("");
      setSubmitReviewPhotos([]);
      setSubmitReviewDone(false);
      setSubmitReviewProgress(null);
    }
  }, [submitReviewOpen]);
  const progress = checklist.length > 0 ? checklistProgress : (job?.progress ?? 0);

  const activeReworks = reworks.filter((r) => isActiveReworkStatus(r.status));
  const reworkOriginSequenceById = useMemo(() => originSequenceByReworkId(reworks), [reworks]);
  const selectedItemRework = selectedChecklistItem
    ? pickLatestRework(activeReworks.filter((r) => r.checklistItemId === selectedChecklistItem.id)) ?? null
    : null;

  const jobTimeLogs = useMemo(() => {
    const all = timeLogsQuery.data ?? [];
    const jid = job?.id;
    if (!jid) return [];
    return all.filter((l) => l.jobId === jid);
  }, [timeLogsQuery.data, job?.id]);

  const totalLoggedSeconds = useMemo(() => {
    return jobTimeLogs.reduce((acc, l) => acc + (typeof l.duration === "number" ? l.duration : 0), 0);
  }, [jobTimeLogs]);

  const myLoggedSeconds = useMemo(() => {
    const uid = currentUser?.id;
    if (!uid) return 0;
    return jobTimeLogs
      .filter((l) => l.userId === uid)
      .reduce((acc, l) => acc + (typeof l.duration === "number" ? l.duration : 0), 0);
  }, [jobTimeLogs, currentUser?.id]);

  const reworksForTimeLogs = useMemo(
    () =>
      reworks.map((r) => ({
        id: r.id,
        userId: r.userId ?? null,
        assignedWorkerId: r.assignedWorkerId ?? r.assignedWorker?.id ?? null,
        cycleNumber: r.cycleNumber,
        reworkOrigin: r.reworkOrigin ?? null,
        assignedAt: r.assignedAt,
        status: r.status,
      })),
    [reworks],
  );

  const timeBreakdown = useMemo(
    () => buildTimeLogCycleBreakdown(jobTimeLogs, reworksForTimeLogs),
    [jobTimeLogs, reworksForTimeLogs],
  );

  const activeReworkCycleLabel = useMemo(() => {
    const open = reworks.filter((r) => isActiveReworkStatus(r.status));
    if (open.length === 0) return null;
    const latest = [...open].sort((a, b) => {
      const at = Date.parse(a.assignedAt) || 0;
      const bt = Date.parse(b.assignedAt) || 0;
      if (bt !== at) return bt - at;
      return b.cycleNumber - a.cycleNumber;
    })[0];
    return reworkSequenceLabel(
      latest.reworkOrigin,
      reworkOriginSequenceById.get(latest.id) ?? latest.cycleNumber,
    );
  }, [reworks, reworkOriginSequenceById]);

  const displaySeconds = totalLoggedSeconds + seconds + juniorTotalSeconds;
  const activeTimerTask = serverTimerTask.trim();

  const timeLogUserNameById = useMemo(() => {
    const map = new Map<string, string>();
    const add = (id: string | null | undefined, name: string | null | undefined) => {
      if (id && name) map.set(id, name);
    };
    add(job?.assignee?.id, job?.assignee?.name);
    add(job?.supervisor?.id, job?.supervisor?.name);
    add(job?.coordinator?.id, job?.coordinator?.name);
    for (const member of job?.assignees ?? []) {
      add(member?.id, member?.name);
    }
    for (const u of assignablesQuery.data ?? []) {
      add(u.id, u.name);
    }
    add(currentUser?.id, currentUser?.name);
    return map;
  }, [job?.assignee, job?.supervisor, job?.coordinator, job?.assignees, assignablesQuery.data, currentUser?.id, currentUser?.name]);

  const missingTimePeople = useMemo(() => {
    const map = new Map<string, { id: string; name: string }>();
    const add = (id?: string | null, name?: string | null) => {
      if (!id) return;
      map.set(id, { id, name: name?.trim() || "User" });
    };
    for (const worker of jobWorkers) add(worker.id, worker.name);
    add(job?.supervisor?.id, job?.supervisor?.name);
    for (const user of assignablesQuery.data ?? []) {
      if (user.role === "user" || user.role === "supervisor") add(user.id, user.name);
    }
    for (const log of jobTimeLogs) {
      add(log.userId, timeLogUserNameById.get(log.userId) ?? null);
    }
    return Array.from(map.values());
  }, [jobWorkers, job?.supervisor, assignablesQuery.data, jobTimeLogs, timeLogUserNameById]);

  const jobLogRows = useMemo(() => {
    return jobTimeLogs.map((l) => {
      const userName = timeLogUserNameById.get(l.userId) ?? `${l.userId.slice(0, 8)}…`;
      return {
        id: l.id,
        user: userName,
        duration: formatTime(l.duration ?? 0),
        cycleLabel: timeLogReworkLabel(l, reworksForTimeLogs, reworkOriginSequenceById),
        task: l.task ?? "Work",
        date: l.createdAt ? new Date(l.createdAt as any).toLocaleString() : "—",
      };
    });
  }, [jobTimeLogs, timeLogUserNameById, reworksForTimeLogs, reworkOriginSequenceById]);

  const jobLogsP = usePagination(jobLogRows, 20);

  useEffect(() => {
    if (!job?.id || tab !== "communication") return;
    let cancelled = false;

    const formatMsgTime = (iso: string) => {
      try {
        return new Date(iso).toLocaleString();
      } catch {
        return "—";
      }
    };

    const loadCliqChannel = async () => {
      try {
        const res = await fetch(`/api/jobs/${job.id}/cliq/channel`, { credentials: "include" });
        if (!res.ok) return;
        const data = (await res.json()) as unknown;
        if (!data || typeof data !== "object") return;
        const obj = data as Partial<JobCliqChannelApi>;
        if (!obj.channelName || typeof obj.channelName !== "string") return;
        if (!cancelled) {
          setCliqChannel({
            channelName: obj.channelName,
            channelUrl: typeof obj.channelUrl === "string" ? obj.channelUrl : null,
            chatId: typeof obj.chatId === "string" ? obj.chatId : null,
            status: typeof obj.status === "string" ? obj.status : "pending",
          });
        }
      } catch {
      }
    };

    const loadMessages = async () => {
      try {
        const res = await fetch(`/api/jobs/${job.id}/messages`, { credentials: "include" });
        if (!res.ok) return;
        const data = (await res.json()) as unknown;
        if (!Array.isArray(data)) return;
        const next = (data as JobMessageApi[])
          .filter((m) => m && typeof m === "object" && typeof m.id === "string" && typeof m.text === "string" && typeof m.createdAt === "string" && m.user && typeof m.user.name === "string")
          .map((m) => ({
            id: m.id,
            user: m.isMe ? "You" : m.user.name,
            avatar: initialsOf(m.user.name),
            text: m.text,
            time: formatMsgTime(m.createdAt),
            isMe: !!m.isMe,
          }));
        if (!cancelled) {
          setMessages(next);
          void fetch(`/api/jobs/${job.id}/messages/read`, {
            method: "POST",
            credentials: "include",
          })
            .then(() => refreshSidebarBadges())
            .catch(() => {});
        }
      } catch {
      }
    };

    void loadCliqChannel();
    void loadMessages();
    const poll = window.setInterval(() => {
      void loadMessages();
    }, 10000);

    return () => {
      cancelled = true;
      window.clearInterval(poll);
    };
  }, [job?.id, tab]);

  const persistLocalChecklist = (nextChecklist: ChecklistItem[], nextUploads: Record<number, number>) => {
    if (!job?.id) return;
    writeChecklistState(job.id, {
      v: 1,
      items: nextChecklist.map((c) => ({ id: c.id, done: c.done, status: c.status, ...(c.reworkReason ? { reworkReason: c.reworkReason } : {}) })),
      uploads: Object.fromEntries(Object.entries(nextUploads).map(([k, v]) => [String(k), v])),
    }, currentUser?.id);
  };

  const toggleCheck = (id: number) => {
    const next = checklist.map((c) => c.id === id ? { ...c, done: !c.done } : c);
    setChecklist(next);
    persistLocalChecklist(next, checklistUploads);
  };
  const sendMessage = async () => {
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    if (!job?.id) return;
    try {
      const res = await fetch(`/api/jobs/${job.id}/messages`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, pushToCliq: true }),
      });
      if (!res.ok) return;
      const created = (await res.json()) as unknown;
      if (!created || typeof created !== "object") return;
      const m = created as JobMessageApi;
      if (typeof m.id !== "string" || typeof m.text !== "string" || typeof m.createdAt !== "string" || !m.user || typeof m.user.name !== "string") return;
      setMessages((prev) => [
        ...prev,
        {
          id: m.id,
          user: "You",
          avatar: initialsOf(m.user.name),
          text: m.text,
          time: (() => { try { return new Date(m.createdAt).toLocaleString(); } catch { return "—"; } })(),
          isMe: true,
        },
      ]);
    } catch {
    }
  };
  const inputPickerRef = useRef<HTMLInputElement>(null);
  const outputPickerRef = useRef<HTMLInputElement>(null);
  const reuploadPickerRef = useRef<HTMLInputElement>(null);
  const reuploadGroupRef = useRef<string | null>(null);
  const fileActionInFlightRef = useRef(new Set<string>());
  const formatSize = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  const detectType = (name: string): FileItem["type"] => {
    const ext = attachmentExtension(name);
    if (["png", "jpg", "jpeg", "gif", "svg", "webp"].includes(ext)) return "image";
    if (ext === "pdf") return "pdf";
    return "doc";
  };
  const attachmentViewUrl = (attachmentId: string, asAttachment = false) =>
    asAttachment
      ? jobAttachmentDownloadUrl(job?.id ?? "", attachmentId)
      : jobAttachmentPreviewUrl(job?.id ?? "", attachmentId);
  const downloadAttachment = (attachment: AttachmentApi) => {
    if (!job?.id) return;
    void downloadNamedFile(
      jobAttachmentDownloadUrl(job.id, attachment.id),
      attachment.fileName,
    ).catch(() => {
      window.alert("Download failed. Please try again.");
    });
  };
  const downloadSelectedJobFilesZip = (attachmentIds: string[]) => {
    if (!job?.id || attachmentIds.length === 0) return;
    setJobFilesZipLoading(true);
    void downloadJobAttachmentsZip(
      job.id,
      jobAddressZipFileName({ address: job.address, number: job.number, title: job.title }),
      attachmentIds,
    )
      .catch(() => {
        window.alert("Download failed. Please try again.");
      })
      .finally(() => {
        setJobFilesZipLoading(false);
      });
  };
  const refreshJobAttachments = async () => {
    if (!job?.id) return;
    const [liveRes, deletedRes] = await Promise.all([
      fetch(`/api/jobs/${job.id}/attachments`, { credentials: "include" }),
      canRestoreDeletedFiles
        ? fetch(`/api/jobs/${job.id}/attachments?deleted=1`, { credentials: "include" })
        : Promise.resolve(null),
    ]);
    if (liveRes.ok) setAttachments(parseAttachmentList(await liveRes.json()));
    if (deletedRes?.ok) setDeletedAttachments(parseAttachmentList(await deletedRes.json()));
    else if (!canRestoreDeletedFiles) setDeletedAttachments([]);
  };
  const deleteAttachment = async (attachment: AttachmentApi) => {
    if (!job?.id) return;
    if (!canDeleteAttachment(attachment)) {
      window.alert("You can only delete files you uploaded.");
      return;
    }
    if (fileActionInFlightRef.current.has(attachment.id)) return;
    if (!window.confirm(hideJobFileConfirm(attachment.fileName))) return;
    fileActionInFlightRef.current.add(attachment.id);
    try {
      const res = await fetch(`/api/jobs/${job.id}/attachments/${attachment.id}`, {
        method: "DELETE",
        credentials: "include",
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(data.message || "Failed to delete file");
      }
      setAttachments((prev) => prev.filter((a) => a.id !== attachment.id));
      setSelectedJobFileIds((prev) => prev.filter((id) => id !== attachment.id));
      setPreviewAttachment((prev) => (prev?.id === attachment.id ? null : prev));
      if (canRestoreDeletedFiles) {
        setDeletedAttachments((prev) =>
          prev.some((a) => a.id === attachment.id)
            ? prev
            : [{
                ...attachment,
                deletedAt: new Date().toISOString(),
                deletedById: currentUser?.id ?? null,
                deletedBy: currentUser
                  ? { id: currentUser.id, name: currentUser.name, role: currentUser.role as Role }
                  : null,
              }, ...prev],
        );
      }
      await refreshJobAttachments();
      await refreshChecklistFiles();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : "Failed to delete file");
    } finally {
      fileActionInFlightRef.current.delete(attachment.id);
    }
  };
  const restoreAttachment = async (attachment: AttachmentApi) => {
    if (!job?.id || !canRestoreDeletedFiles) return;
    if (fileActionInFlightRef.current.has(attachment.id)) return;
    fileActionInFlightRef.current.add(attachment.id);
    try {
      const res = await fetch(`/api/jobs/${job.id}/attachments/${attachment.id}/restore`, {
        method: "POST",
        credentials: "include",
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(data.message || "Failed to restore file");
      }
      const restored = (await res.json().catch(() => null)) as AttachmentApi | null;
      setDeletedAttachments((prev) => prev.filter((a) => a.id !== attachment.id));
      setAttachments((prev) => {
        if (prev.some((a) => a.id === attachment.id)) return prev;
        return [
          {
            ...attachment,
            ...(restored ?? {}),
            deletedAt: null,
            checklistItemId: restored?.checklistItemId ?? attachment.checklistItemId ?? null,
            uploadedBy: restored?.uploadedBy ?? attachment.uploadedBy,
          },
          ...prev,
        ];
      });
      await refreshJobAttachments();
      await refreshChecklistFiles();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : "Failed to restore file");
    } finally {
      fileActionInFlightRef.current.delete(attachment.id);
    }
  };
  const openAttachmentPreview = (attachment: AttachmentApi) => {
    if (!job?.id) return;
    if (!canOpenAttachmentPreview(attachment.fileName, attachment.fileType)) {
      window.alert("This file type cannot be previewed in the browser. Please use Download.");
      return;
    }
    setPreviewAttachment(attachment);
  };
  const warmAttachmentPreview = (attachment: Pick<AttachmentApi, "id" | "fileName" | "fileType">) => {
    if (!job?.id) return;
    prefetchImagePreview(
      jobAttachmentPreviewUrl(job.id, attachment.id),
      attachment.fileName,
      attachment.fileType,
    );
  };
  const handleUpload = (tag: FileItem["tag"]) => {
    if (tag === "input") inputPickerRef.current?.click();
    else outputPickerRef.current?.click();
  };
  const refreshChecklistFiles = async () => {
    if (!job?.id) return;
    try {
      const url = checklistStateUrl(job.id);
      const sres = await fetch(url, { credentials: "include" });
      if (!sres.ok) return;
      const sdata = (await sres.json()) as unknown;
      const api = Array.isArray(sdata) ? (sdata as Array<{
        itemId: number;
        status: ChecklistItem["status"];
        reworkReason: string | null;
        attachmentCount: number;
        files?: ChecklistFileApi[];
      }>) : [];
      const byId = new Map(api.map((r) => [r.itemId, r]));
      setChecklist((prev) =>
        prev.map((c) => {
          const saved = byId.get(c.id);
          if (!saved) return c;
          return {
            ...c,
            done: saved.status === "completed",
            status: saved.status,
            files: Array.isArray(saved.files) ? saved.files : [],
            ...(typeof saved.reworkReason === "string" && saved.reworkReason.trim()
              ? { reworkReason: saved.reworkReason }
              : {}),
          };
        }),
      );
      setSelectedChecklistItem((prev) => {
        if (!prev) return prev;
        const saved = byId.get(prev.id);
        if (!saved) return prev;
        return {
          ...prev,
          done: saved.status === "completed",
          status: saved.status,
          files: Array.isArray(saved.files) ? saved.files : [],
          ...(typeof saved.reworkReason === "string" && saved.reworkReason.trim()
            ? { reworkReason: saved.reworkReason }
            : {}),
        };
      });
      const uploads: Record<number, number> = {};
      for (const r of api) uploads[r.itemId] = r.attachmentCount ?? 0;
      setChecklistUploads((prev) => ({ ...prev, ...uploads }));
    } catch {
    }
  };
  const uploadPickedFiles = async (
    picked: File[],
    tag: FileItem["tag"] = "output",
    checklistItemIdOverride?: number | null,
    opts?: { checklistWordPdfOnly?: boolean },
  ) => {
    if (picked.length === 0) return;
    const checklistItemId =
      checklistItemIdOverride !== undefined ? checklistItemIdOverride : uploadChecklistIdRef.current;
    const isChecklistWordPdfOnly =
      opts?.checklistWordPdfOnly === true ||
      (checklistItemId != null && !canUseJobTimer && tag === "input");
    const allowed = isChecklistWordPdfOnly
      ? filterChecklistInstructionFiles(picked)
      : filterJobFiles(picked);
    if (allowed.length === 0) {
      window.alert(isChecklistWordPdfOnly ? CHECKLIST_FILE_REJECTED_MESSAGE : JOB_FILE_REJECTED_MESSAGE);
      return;
    }
    if (allowed.length < picked.length) {
      window.alert(
        isChecklistWordPdfOnly ? CHECKLIST_FILE_REJECTED_MESSAGE : `${picked.length - allowed.length} file(s) skipped — unsupported type.`,
      );
    }
    const toUpload = allowed;
    if (checklistItemId != null) {
      setChecklistUploads((prev) => {
        const next = { ...prev, [checklistItemId]: (prev[checklistItemId] ?? 0) + toUpload.length };
        persistLocalChecklist(checklist, next);
        return next;
      });
    }

    if (job?.id) {
      const itemIds = uploadProgress.startBatch(toUpload);
      let uploadFailed = false;
      try {
        for (let i = 0; i < toUpload.length; i++) {
          const f = toUpload[i];
          const itemId = itemIds[i];
          uploadProgress.setItemUploading(itemId);
          try {
            await uploadJobAttachmentWithProgress(
              job.id,
              f,
              {
                fileCategory: fileCategoryFromUploadTag(tag),
                checklistItemId: checklistItemId ?? undefined,
                uploadKind: opts?.checklistWordPdfOnly ? "checklist-completed" : undefined,
                reworkId:
                  tag === "output"
                    ? resolveActiveReworkIdForUpload(checklistItemId ?? null) ?? undefined
                    : undefined,
              },
              (percent) => uploadProgress.updateItemProgress(itemId, percent),
            );
            uploadProgress.completeItem(itemId);
          } catch (err) {
            uploadProgress.failItem(itemId, err instanceof Error ? err.message : "Upload failed");
            uploadFailed = true;
            break;
          }
        }
        uploadChecklistIdRef.current = null;
        if (uploadFailed) {
          window.alert("One or more files failed to upload. Please try again.");
          return;
        }
        const res = await fetch(`/api/jobs/${job.id}/attachments`, { credentials: "include" });
        if (res.ok) {
          const data = (await res.json()) as unknown;
          if (Array.isArray(data)) setAttachments(data as AttachmentApi[]);
        }
        if (checklistItemId != null) {
          await refreshChecklistFiles();
        }
        return;
      } catch {
        uploadChecklistIdRef.current = null;
      }
    }
    uploadChecklistIdRef.current = null;

    const me = role === "user" ? "Jordan Reed" : role === "supervisor" ? "Sam Carter" : "Admin";
    const newItems: FileItem[] = toUpload.map((f) => {
      const id = Date.now() + Math.random();
      if (tag === "output") {
        const group = `deliverable_${Math.floor(id)}`;
        return {
          id,
          name: f.name,
          size: `${Math.max(1, Math.round(f.size / 1024))} KB`,
          type: (f.type.includes("pdf") ? "pdf" : f.type.startsWith("image/") ? "image" : "doc") as FileItem["type"],
          uploadedBy: me,
          uploadedAt: "Just now",
          tag,
          version: 1,
          group,
        };
      }
      return {
        id,
        name: f.name,
        size: `${Math.max(1, Math.round(f.size / 1024))} KB`,
        type: (f.type.includes("pdf") ? "pdf" : f.type.startsWith("image/") ? "image" : "doc") as FileItem["type"],
        uploadedBy: me,
        uploadedAt: "Just now",
        tag,
      };
    });
    setFiles((prev) => [...newItems, ...prev]);
  };

  const refreshAttachments = async () => {
    if (!job?.id) return;
    const res = await fetch(`/api/jobs/${job.id}/attachments`, { credentials: "include" });
    if (!res.ok) return;
    const data = (await res.json()) as unknown;
    if (Array.isArray(data)) setAttachments(data as AttachmentApi[]);
  };

  const uploadReworkAttachmentFiles = async (
    files: File[],
    reworkId: string,
    origin: ReworkOrigin | null,
  ) => {
    if (!job?.id || files.length === 0) return;
    const allowed = filterJobFiles(files);
    if (allowed.length === 0) {
      window.alert(JOB_FILE_REJECTED_MESSAGE);
      return;
    }
    if (allowed.length < files.length) {
      window.alert(`${files.length - allowed.length} file(s) skipped — unsupported type.`);
    }
    const itemIds = uploadProgress.startBatch(allowed);
    let uploadFailed = false;
    for (let i = 0; i < allowed.length; i++) {
      const f = allowed[i];
      const itemId = itemIds[i];
      uploadProgress.setItemUploading(itemId);
      try {
        await uploadJobAttachmentWithProgress(
          job.id,
          f,
          {
            fileCategory: origin === "external" ? "job" : "rework",
            reworkId,
          },
          (percent) => uploadProgress.updateItemProgress(itemId, percent),
        );
        uploadProgress.completeItem(itemId);
      } catch (err) {
        uploadProgress.failItem(itemId, err instanceof Error ? err.message : "Upload failed");
        uploadFailed = true;
        break;
      }
    }
    if (uploadFailed) {
      throw new Error("One or more rework files failed to upload.");
    }
    await refreshAttachments();
  };
  const onPickerChange = (tag: FileItem["tag"]) => async (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files ?? []);
    e.target.value = "";
    await uploadPickedFiles(picked, tag);
  };
  const reuploadVersion = (group: string) => {
    reuploadGroupRef.current = group;
    reuploadPickerRef.current?.click();
  };
  const onReuploadChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files ?? []);
    e.target.value = "";
    const group = reuploadGroupRef.current;
    if (picked.length === 0 || !group) return;
    const lastVer = files.filter((f) => f.group === group).reduce((m, f) => Math.max(m, f.version ?? 0), 0);
    const me = role === "user" ? "Jordan Reed" : role === "supervisor" ? "Sam Carter" : "Admin";
    const sample = files.find((f) => f.group === group);
    const newVersions: FileItem[] = picked.map((f, idx) => ({
      id: Date.now() + idx,
      name: sample?.name ?? f.name,
      size: formatSize(f.size),
      type: sample?.type ?? detectType(f.name),
      uploadedBy: me,
      uploadedAt: "Just now",
      tag: "output",
      version: lastVer + 1 + idx,
      group,
    }));
    setFiles([...files, ...newVersions]);
    reuploadGroupRef.current = null;
  };

  const persistProgress = async (nextChecklist: ChecklistItem[]) => {
    if (!job?.id) return;
    if (job.status === "on_hold") return;
    const total = nextChecklist.length;
    const done = nextChecklist.filter((c) => c.status === "completed").length;
    const allHaveChecklistUploads =
      total > 0 &&
      nextChecklist.every((c) => checklistItemHasCompletedUpload(c.files));
    const shouldSubmitReview =
      total > 0 &&
      done === total &&
      hasOwnCompletedDeliverables &&
      allHaveChecklistUploads &&
      allAssignedWorkersChecklistReady;
    const shouldAutoStart = job.status === "pending" && total > 0 && done > 0;
    if (shouldSubmitReview) {
      setSubmitReviewOpen(true);
    }
    if (!shouldAutoStart) return;
    try {
      await updateJobMutation.mutateAsync({
        id: job.id,
        data: { status: "in_progress" as any },
      });
      await qc.invalidateQueries({ queryKey: getGetJobQueryKey(job.id) });
      await qc.invalidateQueries({ queryKey: getListJobsQueryKey() });
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : err instanceof Error ? err.message : "Failed to update progress";
      console.error(msg);
    }
  };

  const stopAndSaveTimeLog = async (_task: string) => {
    if (!job?.id) return;

    dismissPing();

    try {
      await stopTimerSession();
    } catch {
      // Server may have already stopped the session on status change.
    }
    clearJobTimerState(job.id);
    await refreshServerTimer();
    await qc.invalidateQueries({ queryKey: getGetTimeLogsQueryKey() });
  };

  const putJobOnHold = async (holdReason: string) => {
    if (!job?.id) return;
    setHoldSubmitting(true);
    try {
      await updateJobMutation.mutateAsync({
        id: job.id,
        data: { status: "on_hold" as any, holdReason },
      });
      await qc.invalidateQueries({ queryKey: getGetJobQueryKey(job.id) });
      await qc.invalidateQueries({ queryKey: getListJobsQueryKey() });
      setHoldDialogOpen(false);
    } catch (err) {
      alert(err instanceof ApiError ? err.message : err instanceof Error ? err.message : "Failed to put job on hold");
    } finally {
      setHoldSubmitting(false);
    }
  };

  return (
    <DashboardLayout title="Job Details" role={role} headerSearch={tab === "files" ? filesHeaderSearch : undefined}>
      <input ref={inputPickerRef} type="file" multiple accept={JOB_FILE_ACCEPT} className="hidden" onChange={onPickerChange("input")} />
      <input ref={outputPickerRef} type="file" multiple accept={JOB_FILE_ACCEPT} className="hidden" onChange={onPickerChange("output")} />
      {/* Back link */}
      <Link
        href={
          role === "supervisor"
            ? "/supervisor/jobs"
            : role === "coordinator"
            ? "/coordinator/jobs"
            : role === "admin"
            ? "/admin/jobs"
            : role === "super-admin"
            ? "/super-admin/jobs"
            : "/user/jobs"
        }
      >
        <motion.button whileHover={{ x: -3 }} className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-primary mb-4">
          <ArrowLeft size={14} /> Back to jobs
        </motion.button>
      </Link>

      {/* Job header card */}
      <motion.div
        initial={{ opacity: 0, y: -10 }}
        animate={{ opacity: 1, y: 0 }}
        className="relative bg-white rounded-2xl border border-gray-100 p-6 mb-6 overflow-hidden"
      >
        <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-primary via-sky-400 to-primary" />
        <div className="flex items-start justify-between flex-wrap gap-4 mb-4">
          <div>
            <div className="flex items-center gap-2 mb-1">
              <span className="text-xs font-bold text-primary tracking-wider">{job?.number ?? jobId}</span>
              <span className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-primary/10 text-primary border border-primary/20`}>
                {job ? statusToUi(job) : jobQuery.isLoading ? "Loading" : "—"}
              </span>
              <span className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-red-50 text-red-700 border border-red-200`}>
                {job ? priorityToUi(job.priority) : "—"} Priority
              </span>
            </div>
            <h2 className="text-2xl font-bold text-gray-900">{job?.title ?? (jobQuery.isLoading ? "Loading…" : "Job")}</h2>
            <div className="text-sm text-gray-500 mt-1">{job?.client ?? "—"}</div>
          </div>
          <div className="flex gap-2 flex-wrap justify-end max-md:flex-nowrap max-md:overflow-x-auto max-md:max-w-[calc(100vw-2rem)] max-md:pb-1 max-md:scrollbar-thin">
            {canEditOrReassignJob && (
              <motion.button
                whileHover={{ scale: 1.05 }}
                whileTap={{ scale: 0.95 }}
                onClick={openEditModal}
                className="flex items-center gap-2 px-3 py-2 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-xl text-xs font-semibold"
              >
                <Edit2 size={12} /> Edit
              </motion.button>
            )}
            {canEditOrReassignJob && (
              <motion.button
                whileHover={{ scale: 1.05 }}
                whileTap={{ scale: 0.95 }}
                onClick={openReassignModal}
                className="flex items-center gap-2 px-3 py-2 bg-primary hover:bg-primary/90 text-white rounded-xl text-xs font-semibold shadow-md shadow-primary/30"
              >
                <Users size={12} /> Reassign
              </motion.button>
            )}
            {canResumeFromHold && (
              <motion.button
                whileHover={{ scale: 1.05 }}
                whileTap={{ scale: 0.95 }}
                onClick={async () => {
                  if (!job?.id) return;
                  try {
                    const res = await fetch(`/api/jobs/${job.id}/review`, {
                      method: "POST",
                      credentials: "include",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ action: "resume_from_hold" }),
                    });
                    if (!res.ok) {
                      const data = await res.json().catch(() => ({}));
                      throw new Error((data as any).error || "Failed to resume job");
                    }
                    await qc.invalidateQueries({ queryKey: getGetJobQueryKey(job.id) });
                    await qc.invalidateQueries({ queryKey: getListJobsQueryKey() });
                  } catch (err) {
                    alert(err instanceof Error ? err.message : "Failed to resume job");
                  }
                }}
                className="flex items-center gap-2 px-3 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-semibold shadow-md shadow-emerald-600/30"
              >
                <Play size={12} /> Resume Job
              </motion.button>
            )}
            {canPutJobOnHold && (
              <motion.button
                whileHover={{ scale: 1.05 }}
                whileTap={{ scale: 0.95 }}
                onClick={() => setHoldDialogOpen(true)}
                className="flex items-center gap-2 px-3 py-2 bg-orange-50 hover:bg-orange-100 text-orange-700 border border-orange-200 rounded-xl text-xs font-semibold"
              >
                <Pause size={12} /> Put on Hold
              </motion.button>
            )}
            {canMarkJobForRework && (
              <motion.button
                whileHover={{ scale: 1.05 }}
                whileTap={{ scale: 0.95 }}
                onClick={() => openCreateReworkModal()}
                className="flex items-center gap-2 px-3 py-2 bg-amber-50 hover:bg-amber-100 text-amber-700 border border-amber-200 rounded-xl text-xs font-semibold"
              >
                <RefreshCw size={12} /> Mark for Rework
              </motion.button>
            )}
            {showActiveJobReviewActions && (role === "supervisor" || role === "admin" || role === "super-admin") && (
              <>
                {(role === "admin" || role === "super-admin") && (
                <>
                <motion.button
                  whileHover={{ scale: 1.05 }}
                  whileTap={{ scale: 0.95 }}
                  onClick={() => {
                    setTab("mistakes");
                    setMistakesLogToken((t) => t + 1);
                  }}
                  className="flex items-center gap-2 px-3 py-2 bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 rounded-xl text-xs font-semibold"
                >
                  <AlertTriangle size={12} /> Log Mistake
                </motion.button>
                <motion.button
                  whileHover={{ scale: 1.05 }}
                  whileTap={{ scale: 0.95 }}
                  onClick={() => {
                    setTab("appreciation");
                    setAppreciationLogToken((t) => t + 1);
                  }}
                  className="flex items-center gap-2 px-3 py-2 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 rounded-xl text-xs font-semibold"
                >
                  <Award size={12} /> Log Appreciation
                </motion.button>
                </>
                )}
                {role === "supervisor" && (job?.status === "awaiting_supervisor" || job?.status === "in_progress") && (
                  <motion.button
                    whileHover={{ scale: 1.05 }}
                    whileTap={{ scale: 0.95 }}
                    onClick={() => openApproveModal("escalate")}
                    className="flex items-center gap-2 px-3 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-semibold shadow-md shadow-emerald-600/30"
                  >
                    <CheckCircle2 size={12} /> Approve for Admin
                  </motion.button>
                )}
                {(role === "admin" || role === "super-admin") && adminBypassesSupervisorReview && (
                  <motion.button
                    whileHover={{ scale: 1.05 }}
                    whileTap={{ scale: 0.95 }}
                    onClick={() => openApproveModal("escalate")}
                    className="flex items-center gap-2 px-3 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-semibold shadow-md shadow-emerald-600/30"
                  >
                    <CheckCircle2 size={12} /> Approve for Admin
                  </motion.button>
                )}
                {canAdminReviewAwaitingAdmin && (
                  <>
                    {role === "admin" && (
                    <motion.button
                      whileHover={{ scale: 1.05 }}
                      whileTap={{ scale: 0.95 }}
                      onClick={() => openApproveModal("escalate")}
                      className="flex items-center gap-2 px-3 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-semibold shadow-md shadow-indigo-600/30"
                    >
                      <CheckCircle2 size={12} /> Send to Super Admin
                    </motion.button>
                    )}
                    <motion.button
                      whileHover={{ scale: 1.05 }}
                      whileTap={{ scale: 0.95 }}
                      onClick={() => openApproveModal("finalize")}
                      className="flex items-center gap-2 px-3 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-semibold shadow-md shadow-emerald-600/30"
                    >
                      <CheckCircle2 size={12} /> Complete Job
                    </motion.button>
                  </>
                )}
                {(role === "super-admin" && job?.status === "awaiting_super_admin") && (
                  <motion.button
                    whileHover={{ scale: 1.05 }}
                    whileTap={{ scale: 0.95 }}
                    onClick={() => openApproveModal("finalize")}
                    className="flex items-center gap-2 px-3 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-semibold shadow-md shadow-emerald-600/30"
                  >
                    <CheckCircle2 size={12} /> Complete Job
                  </motion.button>
                )}
              </>
            )}
          </div>
        </div>

        <div className="grid sm:grid-cols-2 lg:grid-cols-5 gap-4 pt-4 border-t border-gray-100">
          <div className="flex items-start gap-2.5"><MapPin size={14} className="text-gray-400 mt-0.5" />
            <div><div className="text-[10px] text-gray-500 uppercase font-semibold">Location</div><div className="text-sm text-gray-900 font-medium">{job?.address ?? "—"}</div></div>
          </div>
          <div className="flex items-start gap-2.5"><Calendar size={14} className="text-gray-400 mt-0.5" />
            <div><div className="text-[10px] text-gray-500 uppercase font-semibold">Date Created</div><div className="text-sm text-gray-900 font-medium">{job?.createdAt ? formatShortDate(job.createdAt as any) : "—"}</div></div>
          </div>
          <div className="flex items-start gap-2.5"><Clock size={14} className="text-amber-500 mt-0.5" />
            <div><div className="text-[10px] text-gray-500 uppercase font-semibold">Due On</div><div className="text-sm text-gray-900 font-medium">{job?.dueDate ? new Date(job.dueDate as any).toLocaleDateString() : "TBD"}</div></div>
          </div>
          <div className="flex items-start gap-2.5"><CheckCircle2 size={14} className={`mt-0.5 ${job?.completedAt ? "text-emerald-500" : "text-gray-300"}`} />
            <div><div className="text-[10px] text-gray-500 uppercase font-semibold">Date Completed</div><div className={`text-sm font-medium ${job?.completedAt ? "text-gray-900" : "text-gray-400 italic"}`}>{job?.completedAt ? new Date(job.completedAt as any).toLocaleString() : "Not yet completed"}</div></div>
          </div>
          <div className="flex items-start gap-2.5"><User size={14} className="text-gray-400 mt-0.5" />
            <div><div className="text-[10px] text-gray-500 uppercase font-semibold">{assignedUserHeading}</div><div className="text-sm text-gray-900 font-medium leading-snug">{assignedUserNames}</div></div>
          </div>
        </div>

        <div className="grid sm:grid-cols-2 lg:grid-cols-5 gap-4 mt-4">
          <div>
            <div className="text-[10px] text-gray-500 uppercase font-semibold">Est. Time</div>
            <div className="text-sm text-gray-900 font-medium">{(job as any)?.estimatedTime || "—"}</div>
          </div>
          <div>
            <div className="text-[10px] text-gray-500 uppercase font-semibold">Start Date</div>
            <div className="text-sm text-gray-900 font-medium">{(job as any)?.startDate ? formatShortDate((job as any).startDate) : "—"}</div>
          </div>
          <div>
            <div className="text-[10px] text-gray-500 uppercase font-semibold">Incoming Date</div>
            <div className="text-sm text-gray-900 font-medium">{(job as any)?.incomingDate ? formatShortDate((job as any).incomingDate) : "—"}</div>
          </div>
          <div>
            <div className="text-[10px] text-gray-500 uppercase font-semibold">ETA</div>
            <div className="text-sm text-gray-900 font-medium">{(job as any)?.eta ? formatShortDate((job as any).eta) : "—"}</div>
          </div>
          <div>
            <div className="text-[10px] text-gray-500 uppercase font-semibold">Actual Time</div>
            <div className="text-sm text-gray-900 font-medium">{displaySeconds > 0 ? formatTime(displaySeconds) : "—"}</div>
            {canAddMissingTime && (
              <button
                type="button"
                onClick={() => setMissingTimeOpen(true)}
                className="mt-1 text-[11px] font-semibold text-primary hover:underline"
              >
                Add missing time
              </button>
            )}
            {(running || anyJuniorRunning) && displaySeconds > totalLoggedSeconds && (
              <div className="text-[10px] text-sky-600 font-medium mt-0.5">Includes active timer</div>
            )}
            {namedJuniorTimes.length > 0 && (
              <div className="mt-1.5 space-y-0.5">
                {namedJuniorTimes.length > 1 && (
                  <div className="text-[11px] text-gray-500">
                    Junior trainees:{" "}
                    <span className="font-medium text-gray-700 tabular-nums">{formatTime(juniorTotalSeconds)}</span>
                  </div>
                )}
                {namedJuniorTimes.map((junior) => (
                  <div key={junior.id} className="text-[11px] text-gray-500">
                    {junior.name}:{" "}
                    <span className="font-medium text-gray-700 tabular-nums">{formatTime(junior.seconds)}</span>
                  </div>
                ))}
              </div>
            )}
            {timeBreakdown.length > 1 && !showFieldWorkTimer && !canShowReviewCheck && (
              <div className="mt-1.5 space-y-0.5">
                {timeBreakdown.map((row) => (
                  <div key={String(row.key)} className="text-[11px] text-gray-500">
                    {row.label}:{" "}
                    <span className="font-medium text-gray-700 tabular-nums">{formatTime(row.seconds)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="grid sm:grid-cols-2 lg:grid-cols-5 gap-4 mt-4">
          <div>
            <div className="text-[10px] text-gray-500 uppercase font-semibold">Wind</div>
            <div className="text-sm text-gray-900 font-medium">{(job as any)?.wind || "—"}</div>
          </div>
        </div>

        <div className="grid sm:grid-cols-2 lg:grid-cols-5 gap-4 mt-3 items-start">
          <div className="lg:col-span-2">
            <div className="text-[10px] text-gray-500 uppercase font-semibold mb-1.5">Remarks</div>
            {canEditJobNotes ? (
              <textarea
                value={remarksDraft}
                onChange={(e) => setRemarksDraft(e.target.value)}
                placeholder="Short remarks…"
                rows={3}
                className="w-full px-3 py-2.5 bg-gray-50 border-2 border-gray-200 rounded-xl text-sm !text-gray-900 !placeholder:text-gray-400 focus:outline-none focus:border-primary focus:bg-white transition-colors resize-none"
              />
            ) : (
              <div className="text-sm text-gray-900 font-medium whitespace-pre-wrap">{(job as any)?.remarks || "—"}</div>
            )}
            {canEditJobNotes && (
              <div className="flex items-center gap-3 flex-wrap mt-3">
                <button
                  type="button"
                  disabled={!jobNotesDirty || savingNotes}
                  onClick={() => void saveJobNotes()}
                  className="px-4 py-2 rounded-xl text-xs font-semibold bg-primary text-white disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {savingNotes ? "Saving…" : "Save remarks"}
                </button>
                {notesSaveError && <span className="text-xs text-red-600">{notesSaveError}</span>}
              </div>
            )}
          </div>
          <div className="lg:col-span-2 lg:col-start-3">
            <div className="text-[10px] text-gray-500 uppercase font-semibold mb-1.5">Comments</div>
            {canEditJobNotes ? (
              <textarea
                value={commentsDraft}
                onChange={(e) => setCommentsDraft(e.target.value)}
                placeholder="Additional comments…"
                rows={3}
                className="w-full px-3 py-2.5 bg-gray-50 border-2 border-gray-200 rounded-xl text-sm !text-gray-900 !placeholder:text-gray-400 focus:outline-none focus:border-primary focus:bg-white transition-colors resize-none"
              />
            ) : (
              <div className="text-sm text-gray-900 font-medium whitespace-pre-wrap">{(job as any)?.comments || "—"}</div>
            )}
          </div>
        </div>

        {(job as ApiJob & { checkedByLabel?: string | null; checkedAt?: string | null })?.checkedByLabel && (
          <div className="mt-4 flex items-center gap-2 rounded-xl border border-sky-100 bg-sky-50 px-3 py-2 text-xs text-sky-800">
            <CheckCircle2 size={14} className="text-sky-600 shrink-0" />
            <span>
              Checked by <span className="font-semibold">{(job as any).checkedByLabel}</span>
              {(job as any).checkedAt ? ` · ${new Date((job as any).checkedAt).toLocaleString()}` : ""}
            </span>
          </div>
        )}

        {job?.status === "on_hold" && (
          <div className="mt-4 rounded-xl border border-orange-200 bg-orange-50 px-3 py-2 text-xs text-orange-800">
            <div className="flex items-start gap-2">
              <Pause size={14} className="text-orange-600 shrink-0 mt-0.5" />
              <div>
                <p>
                  This job is <span className="font-semibold">on hold</span>. Work is paused until a supervisor, admin, or super admin resumes it.
                </p>
                {job?.holdReason?.trim() ? (
                  <p className="mt-1.5 text-orange-900">
                    <span className="font-semibold">Reason:</span> {job.holdReason}
                  </p>
                ) : null}
              </div>
            </div>
          </div>
        )}

        {/* Progress */}
        <div className="mt-5 pt-4 border-t border-gray-100">
          <div className="flex justify-between text-xs mb-1.5">
            <span className="font-semibold text-gray-700">Job progress</span>
            <span className="font-bold text-primary">{progress}% · {completedCount}/{checklist.length} tasks</span>
          </div>
          <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
            <motion.div className="h-full bg-primary rounded-full" initial={{ width: 0 }} animate={{ width: `${progress}%` }} transition={{ duration: 0.8, ease: "easeOut" }} />
          </div>
        </div>
      </motion.div>

      {job?.id ? <JobBuilderSpecsCard jobId={job.id} clientName={job.client} /> : null}

      {activeReworks.length > 0 && (
        <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} className="mb-6 rounded-2xl border border-amber-200 bg-amber-50 p-5">
          <div className="flex items-start justify-between gap-4 mb-3">
            <div>
              <div className="flex items-center gap-2 text-amber-800 font-bold">
                <AlertTriangle size={16} /> Rework Required
              </div>
              <p className="text-xs text-amber-800/80 mt-1">
                Fix the issues below, upload corrected files, start/stop the timer for the correction work, then mark the checklist complete again.
              </p>
            </div>
            <span className="text-xs font-bold text-amber-900 bg-white/70 border border-amber-200 rounded-full px-3 py-1">
              {activeReworks.length} active
            </span>
          </div>
          <div className="grid md:grid-cols-2 gap-3">
            {activeReworks.map((rw) => (
              <div key={rw.id} className="rounded-xl bg-white border border-amber-100 p-3">
                <div className="flex items-center justify-between gap-2 mb-1">
                  <span className="text-xs font-bold text-gray-900">{reworkSequenceLabel(rw.reworkOrigin, reworkOriginSequenceById.get(rw.id) ?? rw.cycleNumber)}{rw.checklistItemId ? ` · Item ${rw.checklistItemId}` : ""}</span>
                  <div className="flex items-center gap-2">
                    {canEditRework && (
                      <button
                        type="button"
                        onClick={() => openEditReworkModal(rw)}
                        className="text-[10px] font-bold uppercase text-indigo-700 hover:text-indigo-900 flex items-center gap-1"
                      >
                        <Edit2 size={11} /> Edit
                      </button>
                    )}
                    {canEditRework && (
                      <button
                        type="button"
                        disabled={cancellingReworkId === rw.id}
                        onClick={() => void cancelActiveRework(rw)}
                        className="text-[10px] font-bold uppercase text-rose-700 hover:text-rose-900 disabled:opacity-50 flex items-center gap-1"
                      >
                        <X size={11} /> {cancellingReworkId === rw.id ? "Cancelling…" : "Cancel"}
                      </button>
                    )}
                    <span className="text-[10px] uppercase font-bold text-amber-700">{rw.status.replace("_", " ")}</span>
                  </div>
                </div>
                <p className="text-xs text-gray-700">{rw.reason}</p>
                {rw.comments && <p className="text-[11px] text-gray-500 mt-1">Instructions: {rw.comments}</p>}
                <div className="flex flex-wrap gap-2 mt-2 text-[10px] font-bold uppercase">
                  <span className="text-purple-700 bg-purple-50 rounded-full px-2 py-0.5">{formatMistakeCategory(rw.category)}</span>
                  <span className="text-red-700 bg-red-50 rounded-full px-2 py-0.5">{rw.severity}</span>
                  {rw.dueAt && <span className="text-amber-700 bg-amber-50 rounded-full px-2 py-0.5">Due {new Date(rw.dueAt).toLocaleDateString()}</span>}
                </div>
              </div>
            ))}
          </div>
        </motion.div>
      )}

      {reworks.length > 0 && <JobReworkHistory reworks={reworks} />}

      {/* Job timer banner — review check OR field work, never both */}
      {canShowReviewCheck ? (
        <motion.div
          key={`review-check-${job?.id}`}
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.1 }}
          className="relative mb-6 rounded-2xl bg-gradient-to-br from-sky-600 via-indigo-600 to-sky-700 p-6 overflow-hidden shadow-xl shadow-sky-600/20 min-h-[8.5rem]"
        >
          <motion.div
            className="pointer-events-none absolute -top-10 -right-10 h-48 w-48 rounded-full bg-white/10 blur-2xl"
            animate={{ scale: reviewCheckRunning ? [1, 1.2, 1] : 1, opacity: reviewCheckRunning ? [0.3, 0.5, 0.3] : 0.3 }}
            transition={{ duration: 2, repeat: Infinity }}
          />
          <div className="relative flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 flex-1">
              <div className="mb-2 flex items-center gap-2">
                <div className={`h-2 w-2 shrink-0 rounded-full ${reviewCheckRunning ? "bg-amber-300 animate-pulse" : "bg-white/40"}`} />
                <span className="text-xs font-bold uppercase tracking-wider text-white/80">
                  {reviewCheckRunning
                    ? "Checking in progress"
                    : reviewCheckPausedOnJob
                      ? "Review check paused"
                      : role === "supervisor"
                        ? "Ready to check this job"
                        : "Awaiting supervisor check"}
                </span>
              </div>
              <div className="font-mono text-4xl font-bold tabular-nums leading-none text-white md:text-5xl">
                {formatTime(reviewCheckDisplaySeconds)}
              </div>
              <p className="mt-2 text-xs text-white/70">
                {role === "supervisor"
                  ? reviewCheckRunning
                    ? "Admins are notified and can monitor this check live."
                    : "Start checking to track review time on this job."
                  : "Supervisor check time — live while reviewing."}
                {reviewCheckTotalLoggedSeconds > 0
                  ? ` · Total logged review time: ${formatTime(reviewCheckTotalLoggedSeconds)}`
                  : ""}
                {job?.reviewStartedAt && reviewCheckRunning
                  ? ` · Started ${new Date(job.reviewStartedAt).toLocaleString()}`
                  : ""}
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap gap-2">
              {role === "supervisor" && (
                <motion.button
                  whileHover={{ scale: 1.05 }}
                  whileTap={{ scale: 0.95 }}
                  onClick={() => {
                    if (reviewCheckRunning) void pauseReviewCheck();
                    else void startReviewCheck();
                  }}
                  className="flex items-center gap-2 rounded-xl bg-white px-5 py-2.5 text-sm font-bold text-indigo-700 shadow-lg"
                >
                  {reviewCheckRunning ? (
                    <>
                      <Pause size={14} /> Pause Check
                    </>
                  ) : reviewCheckPausedOnJob ? (
                    <>
                      <Play size={14} fill="currentColor" /> Resume Check
                    </>
                  ) : (
                    <>
                      <Play size={14} fill="currentColor" /> Start Checking
                    </>
                  )}
                </motion.button>
              )}
              <div className="flex items-center gap-2 rounded-xl border border-white/20 bg-white/10 px-4 py-2 text-sm font-semibold text-white">
                <Clock size={16} />
                {reviewCheckRunning ? "Live" : reviewCheckPausedOnJob ? "Paused" : "Not started"}
              </div>
            </div>
          </div>
        </motion.div>
      ) : showFieldWorkTimer ? (
        <motion.div
          key={`field-work-${job?.id}`}
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.1 }}
          className="relative mb-6 rounded-2xl bg-gradient-to-br from-primary via-sky-700 to-primary p-6 overflow-hidden shadow-xl shadow-primary/20 min-h-[8.5rem]"
        >
          <motion.div
            className="pointer-events-none absolute -top-10 -right-10 h-48 w-48 rounded-full bg-white/10 blur-2xl"
            animate={{ scale: running ? [1, 1.3, 1] : 1, opacity: running ? [0.3, 0.6, 0.3] : 0.3 }}
            transition={{ duration: 2, repeat: Infinity }}
          />
          <div className="relative flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 flex-1">
              <div className="mb-2 flex items-center gap-2">
                <div className={`h-2 w-2 shrink-0 rounded-full ${running ? "bg-emerald-300 animate-pulse" : "bg-white/40"}`} />
                <span className="text-xs font-bold uppercase tracking-wider text-white/80">
                  {running ? "Tracking time" : seconds > 0 ? "Paused" : "Ready to work"}
                  {activeReworkCycleLabel ? ` · ${activeReworkCycleLabel}` : ""}
                </span>
              </div>
              <div className="font-mono text-4xl font-bold tabular-nums leading-none text-white md:text-5xl">
                {formatTime(seconds)}
              </div>
              {(activeTimerTask || myLoggedSeconds > 0) && (
                <div className="mt-2 space-y-1 text-xs text-white/75">
                  {activeTimerTask ? (
                    <div className="truncate">
                      Task: <span className="font-semibold text-white/90">{activeTimerTask}</span>
                    </div>
                  ) : null}
                  {myLoggedSeconds > 0 ? (
                    <div>
                      Your logged time:{" "}
                      <span className="font-semibold tabular-nums text-white/90">{formatTime(myLoggedSeconds)}</span>
                    </div>
                  ) : null}
                </div>
              )}
            </div>
            <div className="flex shrink-0 gap-2">
              <motion.button
                whileHover={{ scale: 1.05 }}
                whileTap={{ scale: 0.95 }}
                onClick={() => {
                  if (job?.status === "completed") return;
                  if (running) pauseTimer();
                  else void startTimer();
                }}
                disabled={job?.status === "completed"}
                className="flex items-center gap-2 rounded-xl bg-white px-5 py-2.5 text-sm font-bold text-primary shadow-lg disabled:cursor-not-allowed disabled:opacity-60"
              >
                {running ? (
                  <><Pause size={14} /> Pause</>
                ) : seconds > 0 ? (
                  <><Play size={14} fill="currentColor" /> Resume</>
                ) : (
                  <><Play size={14} fill="currentColor" /> Start Work</>
                )}
              </motion.button>
              {seconds > 0 && (
                <motion.button
                  initial={{ opacity: 0, scale: 0.8 }}
                  animate={{ opacity: 1, scale: 1 }}
                  whileHover={{ scale: 1.05 }}
                  whileTap={{ scale: 0.95 }}
                  onClick={() => { void stopAndSaveTimeLog("Manually stopped"); }}
                  className="flex items-center gap-2 rounded-xl border border-white/20 bg-white/10 px-5 py-2.5 text-sm font-semibold text-white hover:bg-white/20"
                >
                  <Square size={12} /> Stop
                </motion.button>
              )}
            </div>
          </div>
        </motion.div>
      ) : null}

      {waitingOnTeammates && (
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          className="mb-6 rounded-2xl border border-amber-200 bg-amber-50 p-5"
        >
          <div className="text-sm font-bold text-amber-900">Your work is done — teammates still working this job</div>
          <p className="text-xs text-amber-800/90 mt-1">
            Submit waits only on people who are still working this job, not someone only listed from earlier. Waiting on{" "}
            {pendingTeammates
              .map((row) => `${row.name} (${row.completedItems}/${row.totalItems})`)
              .join(", ")}
            .
          </p>
        </motion.div>
      )}

      {readyToSubmitReview && (
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          className="mb-6 rounded-2xl border border-emerald-200 bg-gradient-to-r from-emerald-50 to-teal-50 p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4"
        >
          <div>
            <div className="text-sm font-bold text-emerald-900">All checklist tasks are complete</div>
            <p className="text-xs text-emerald-800/80 mt-1">
              {hasJobSupervisor
                ? "Add a short note for your supervisor, then submit this job for review."
                : "Add a short note about the work, then submit this job for admin review."}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setSubmitReviewOpen(true)}
            className="shrink-0 inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-emerald-600 text-white rounded-xl text-sm font-bold shadow-lg shadow-emerald-600/20 hover:bg-emerald-700"
          >
            <Send size={14} /> Submit for Review
          </button>
        </motion.div>
      )}

      {job?.id && (role === "user" || canUseJobTimer || role === "admin" || role === "super-admin" || role === "supervisor") && (
        <div className="mb-5">
          <JobJuniorsPanel
            jobId={job.id}
            canEdit={canEditJuniors}
            onChanged={() => {
              void loadJobJuniors();
              void qc.invalidateQueries({ queryKey: getGetJobQueryKey(job.id) });
              void qc.invalidateQueries({ queryKey: getListJobsQueryKey() });
            }}
          />
        </div>
      )}

      {/* Tabs */}
      <div className="flex gap-1 bg-gray-100 p-1 rounded-xl mb-5 overflow-x-auto">
        {TABS.map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          const hasAlert = unreadTabs.has(t.id);
          return (
            <motion.button
              key={t.id}
              whileTap={{ scale: 0.97 }}
              onClick={() => setTab(t.id)}
              className={`relative flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold whitespace-nowrap transition-colors ${active ? "text-white" : "text-gray-600 hover:text-gray-900"}`}
            >
              {active && <motion.div layoutId="jobTab" className="absolute inset-0 bg-primary rounded-lg pointer-events-none" transition={{ type: "spring", stiffness: 300, damping: 25 }} />}
              <span className="relative flex items-center gap-2"><Icon size={14} /> {t.label}</span>
              {hasAlert && (
                <span className="absolute top-1 right-1 z-10 h-2 w-2 rounded-full bg-red-500" />
              )}
            </motion.button>
          );
        })}
      </div>

      <AnimatePresence mode="wait">
        {tab === "overview" && (
          <motion.div key="ov" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -12 }} className="space-y-5">
            {hasWorkerNotes && (
              <button
                type="button"
                onClick={() => setTab("notes")}
                className="w-full text-left bg-sky-50 border border-sky-100 rounded-2xl px-4 py-3 flex items-start gap-3 hover:bg-sky-100/70 transition-colors"
              >
                <StickyNote size={16} className="text-sky-700 shrink-0 mt-0.5" />
                <div>
                  <div className="text-sm font-semibold text-sky-900">Instructions in Notes</div>
                  <p className="text-xs text-sky-800 mt-0.5">
                    Open the Notes tab to see comments, screenshots, and files added for this job.
                  </p>
                </div>
              </button>
            )}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
            <div className="lg:col-span-2 bg-white rounded-2xl border border-gray-100 p-6">
              <h3 className="font-bold text-gray-900 mb-2">Description</h3>
              <p className="text-sm text-gray-600 leading-relaxed whitespace-pre-wrap">
                {meta.descriptionText ? <LinkifiedText text={meta.descriptionText} /> : "—"}
              </p>
            </div>
            <div className="bg-white rounded-2xl border border-gray-100 p-5">
              <h3 className="font-bold text-gray-900 mb-3 flex items-center gap-2"><Users size={16} className="text-primary" /> People</h3>
              {jobMembers.length === 0 ? (
                <div className="text-xs text-gray-400 py-6 text-center">No people assigned yet</div>
              ) : (
                jobMembers.map((w, i) => {
                  const liveStatus = jobMemberLiveStatus(w);
                  return (
                  <motion.div key={w.id} initial={{ opacity: 0, x: 10 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: i * 0.05 }} className="flex items-center gap-3 p-2 rounded-lg hover:bg-gray-50">
                    <div className="relative">
                      <div className="w-9 h-9 rounded-full bg-gradient-to-br from-primary to-sky-700 text-white text-xs font-bold flex items-center justify-center">{initialsOf(w.name)}</div>
                      <span className={`absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full ring-2 ring-white ${liveStatusDotClass(liveStatus)}`} />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-semibold text-gray-900 truncate">{w.name}</div>
                      <div className="text-[11px] text-gray-500">
                        {jobMemberRoleLabel(w, job)}
                        <span className="mx-1">·</span>
                        <span className={liveStatusTextClass(liveStatus)}>{formatLiveStatusLabel(liveStatus)}</span>
                        {(() => {
                          const progress = workerChecklistProgress.find((row) => row.userId === w.id);
                          if (!progress || progress.totalItems <= 0 || w.role !== "user") return null;
                          return (
                            <span className="ml-1 text-gray-400">
                              · Checklist {progress.completedItems}/{progress.totalItems}
                            </span>
                          );
                        })()}
                      </div>
                    </div>
                  </motion.div>
                  );
                })
              )}
            </div>
            </div>
            {job?.id && role === "coordinator" && (
              <JobJuniorsPanel
                jobId={job.id}
                canEdit={canEditJuniors}
                onChanged={() => {
                  void loadJobJuniors();
                  void qc.invalidateQueries({ queryKey: getGetJobQueryKey(job.id) });
                  void qc.invalidateQueries({ queryKey: getListJobsQueryKey() });
                }}
              />
            )}
          </motion.div>
        )}

        {tab === "files" && (() => {
          const q = fileSearch.toLowerCase();
          // Keep checklist-linked files in the checklist panel — hide them from Job Files tables
          const nonChecklist = attachments.filter(
            (a) => a.checklistItemId == null && !isNoteAttachment(a),
          );
          const reworkFiles = nonChecklist.filter((a) => isReworkAttachment(a));
          const inputFiles = nonChecklist.filter((a) => isJobAttachment(a));
          const outputFiles = nonChecklist.filter((a) => isCompletedAttachment(a));
          const filteredInput = inputFiles.filter((a) => a.fileName.toLowerCase().includes(q));
          const filteredRework = reworkFiles.filter((a) => a.fileName.toLowerCase().includes(q));
          const filteredOutputServer = outputFiles.filter((a) => a.fileName.toLowerCase().includes(q));
          const filteredDeleted = deletedAttachments.filter((a) => a.fileName.toLowerCase().includes(q));
          const reworkMetaById = new Map(reworks.map((r) => [r.id, r]));
          const completedStatusGroups = groupCompletedFilesByStatus(
            filteredOutputServer,
            reworkOriginSequenceById,
            reworkMetaById,
          );
          const latestCompletedIds = latestCompletedFileIds(filteredOutputServer);
          const searchingCompletedFiles = q.length > 0;
          const isCompletedGroupOpen = (key: string, index: number) => {
            if (searchingCompletedFiles) return true;
            if (completedFileGroupsOpen[key] !== undefined) return completedFileGroupsOpen[key];
            return index === 0;
          };
          const allCompletedGroupsOpen = completedStatusGroups.every((g, i) => isCompletedGroupOpen(g.key, i));
          const inputFileIds = filteredInput.map((a) => a.id);
          const allInputSelected =
            filteredInput.length > 0 && filteredInput.every((a) => selectedJobFileIds.includes(a.id));
          const selectedInputCount = filteredInput.filter((a) => selectedJobFileIds.includes(a.id)).length;
          const toggleSelectAllInput = () => {
            if (allInputSelected) {
              setSelectedJobFileIds((prev) => prev.filter((id) => !inputFileIds.includes(id)));
              return;
            }
            setSelectedJobFileIds((prev) => [...new Set([...prev, ...inputFileIds])]);
          };
          const toggleSelectInput = (id: string) => {
            setSelectedJobFileIds((prev) =>
              prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
            );
          };

          const canUploadInput = canUploadJobReferenceFiles;
          const canUploadOutput = canUploadCompletedFiles;

          const checklistSection = (
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
            {canUseJobTimer && !hasJobLevelCompletedFiles && (
              <div className="lg:col-span-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <div className="text-xs text-amber-900">
                  <span className="font-bold">Completed files required.</span> Upload your deliverables in{" "}
                  <span className="font-semibold">Completed Files</span> above before marking checklist items complete.
                </div>
                <button
                  type="button"
                  onClick={scrollToCompletedFiles}
                  className="shrink-0 px-3 py-1.5 rounded-lg bg-amber-600 text-white text-xs font-bold hover:bg-amber-700"
                >
                  Go to Completed Files
                </button>
              </div>
            )}
            <div className="lg:col-span-2 bg-white rounded-2xl border border-gray-100 overflow-hidden h-fit">
              <div className="p-5 border-b border-gray-100 flex items-center justify-between">
                <div>
                  <h3 className="font-bold text-gray-900">Task Checklist</h3>
                  <p className="text-xs text-gray-500 mt-0.5">
                    {checklist.length === 0
                      ? "No checklist set for this job. Supervisor/Admin creates the checklist in Job Management (Create/Edit Job)."
                      : `${completedCount} of ${checklist.length} tasks completed`}
                  </p>
                </div>
                <div className="text-2xl font-bold text-primary">{progress}%</div>
              </div>
              <div className="divide-y divide-gray-50">
                {checklist.length === 0 ? (
                  <div className="px-6 py-12 text-center text-xs text-gray-400">Checklist will appear here once the job is configured.</div>
                ) : (
                  checklist.map((c, i) => (
                    <motion.button
                      key={c.id}
                      initial={{ opacity: 0, x: -10 }}
                      animate={{ opacity: 1, x: 0 }}
                      transition={{ delay: i * 0.04 }}
                      whileHover={{ backgroundColor: "rgb(249,250,251)" }}
                      onClick={() => setSelectedChecklistItem(c)}
                      className={`w-full flex items-center gap-4 px-5 py-4 text-left group transition-colors ${selectedChecklistItem?.id === c.id ? "bg-primary/5 border-l-4 border-l-primary" : "border-l-4 border-l-transparent"}`}
                    >
                      <div className={`w-6 h-6 rounded-lg border-2 flex items-center justify-center shrink-0 transition-colors ${c.status === "completed" ? "bg-emerald-500 border-emerald-500" : c.status === "rework" ? "bg-purple-500 border-purple-500" : c.status === "in_progress" ? "bg-primary/10 border-primary" : "border-gray-300"}`}>
                        {c.status === "completed" ? <CheckCircle2 size={14} className="text-white" /> : c.status === "rework" ? <RefreshCw size={14} className="text-white" /> : c.status === "in_progress" ? <div className="w-2 h-2 rounded-full bg-primary animate-pulse" /> : null}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className={`text-sm font-bold transition-colors ${c.status === "completed" ? "text-gray-400 line-through" : "text-gray-900"}`}>{c.text}</div>
                        <div className="text-[10px] font-bold uppercase tracking-wider mt-0.5 flex items-center gap-2">
                          <span className={`${c.status === "completed" ? "text-emerald-600" : c.status === "rework" ? "text-purple-600" : c.status === "in_progress" ? "text-primary" : "text-gray-400"}`}>
                            {c.status.replace("_", " ")}
                          </span>
                          {c.attachmentRequired && <span className="text-gray-400 flex items-center gap-1"><Upload size={10} /> File required</span>}
                        </div>
                        {(c.files ?? []).length > 0 && (
                          <div className="mt-2 space-y-1" onClick={(e) => e.stopPropagation()}>
                            {(c.files ?? []).map((f) => (
                              <div key={f.id} className="flex items-start gap-2 rounded-lg bg-gray-50 border border-gray-100 px-2.5 py-1.5">
                                <FileExtensionIcon fileName={f.fileName} size="sm" />
                                <span className="text-[11px] font-medium text-gray-700 break-words whitespace-normal flex-1 min-w-0">{f.fileName}</span>
                                <button
                                  type="button"
                                  onMouseEnter={() => warmAttachmentPreview({ id: f.id, fileName: f.fileName, fileType: f.fileType })}
                                  onClick={() => openAttachmentPreview({
                                    id: f.id,
                                    jobId: job?.id ?? "",
                                    fileName: f.fileName,
                                    fileKey: "",
                                    fileUrl: f.fileUrl,
                                    fileType: f.fileType,
                                    fileSize: f.fileSize,
                                    uploadedById: f.uploadedBy?.id ?? "",
                                    createdAt: f.createdAt,
                                    uploadedBy: f.uploadedBy,
                                  })}
                                  className="p-1 text-gray-400 hover:text-primary rounded"
                                  title="Preview"
                                >
                                  <Eye size={12} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => downloadAttachment({
                                    id: f.id,
                                    jobId: job?.id ?? "",
                                    fileName: f.fileName,
                                    fileKey: "",
                                    fileUrl: f.fileUrl,
                                    fileType: f.fileType,
                                    fileSize: f.fileSize,
                                    uploadedById: f.uploadedBy?.id ?? "",
                                    createdAt: f.createdAt,
                                    uploadedBy: f.uploadedBy,
                                  })}
                                  className="p-1 text-gray-400 hover:text-primary rounded"
                                  title="Download"
                                >
                                  <Download size={12} />
                                </button>
                                {canDeleteAttachment({ uploadedById: f.uploadedBy?.id }) && (
                                  <button
                                    type="button"
                                    onClick={() => void deleteAttachment({
                                      id: f.id,
                                      jobId: job?.id ?? "",
                                      fileName: f.fileName,
                                      fileKey: "",
                                      fileUrl: f.fileUrl,
                                      fileType: f.fileType,
                                      fileSize: f.fileSize,
                                      uploadedById: f.uploadedBy?.id ?? "",
                                      createdAt: f.createdAt,
                                      uploadedBy: f.uploadedBy,
                                    })}
                                    className="p-1 text-gray-400 hover:text-red-600 rounded"
                                    title="Delete"
                                  >
                                    <Trash2 size={12} />
                                  </button>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                      <ChevronDown size={16} className="-rotate-90 text-gray-300 group-hover:text-gray-400" />
                    </motion.button>
                  ))
                )}
              </div>
            </div>

            <AnimatePresence mode="wait">
              {selectedChecklistItem ? (
                <motion.div
                  key={selectedChecklistItem.id}
                  initial={{ opacity: 0, x: 20 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: 20 }}
                  className="bg-white rounded-2xl border border-gray-100 overflow-hidden flex flex-col h-fit sticky top-6"
                >
                  <div className="p-5 border-b border-gray-100 bg-gray-50/50">
                    <div className="flex items-center justify-between mb-2">
                      <span className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded-full ${selectedChecklistItem.status === "completed" ? "bg-emerald-50 text-emerald-700" : selectedChecklistItem.status === "rework" ? "bg-purple-50 text-purple-700" : "bg-primary/10 text-primary"}`}>
                        {selectedChecklistItem.status.replace("_", " ")}
                      </span>
                      <button onClick={() => setSelectedChecklistItem(null)} className="text-gray-400 hover:text-gray-600"><X size={16} /></button>
                    </div>
                    <h4 className="font-bold text-gray-900">{selectedChecklistItem.text}</h4>
                    <p className="text-xs text-gray-500 mt-1">{selectedChecklistItem.desc}</p>
                  </div>
                  
                  <div className="p-5 space-y-5">
                    {(() => {
                      const itemReworkHistory = reworks
                        .filter(
                          (r) =>
                            r.checklistItemId === selectedChecklistItem.id ||
                            (r.checklistItemId == null && !isActiveReworkStatus(r.status)),
                        )
                        .sort((a, b) => (Date.parse(b.assignedAt) || 0) - (Date.parse(a.assignedAt) || 0));
                      const pastItemReworks = itemReworkHistory.filter((r) => r.id !== selectedItemRework?.id);
                      if (!selectedItemRework && pastItemReworks.length === 0) return null;
                      return (
                    <div className="space-y-3">
                    {selectedChecklistItem.status === "rework" && (
                      <div className="p-3 rounded-xl bg-purple-50 border border-purple-100">
                        <div className="flex items-center justify-between gap-2 mb-1">
                          <div className="flex items-center gap-2 text-purple-700 font-bold text-[10px] uppercase">
                            <AlertTriangle size={12} /> Rework Reason
                          </div>
                          {canEditRework && selectedItemRework && (
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => openEditReworkModal(selectedItemRework)}
                                className="text-[10px] font-bold uppercase text-indigo-700 hover:text-indigo-900 flex items-center gap-1"
                              >
                                <Edit2 size={11} /> Edit
                              </button>
                              <button
                                type="button"
                                disabled={cancellingReworkId === selectedItemRework.id}
                                onClick={() => void cancelActiveRework(selectedItemRework)}
                                className="text-[10px] font-bold uppercase text-rose-700 hover:text-rose-900 disabled:opacity-50 flex items-center gap-1"
                              >
                                <X size={11} /> {cancellingReworkId === selectedItemRework.id ? "Cancelling…" : "Cancel"}
                              </button>
                            </div>
                          )}
                        </div>
                        <p className="text-xs text-purple-900 mb-2">{selectedItemRework?.reason ?? selectedChecklistItem.reworkReason ?? "Please review the requirements and resubmit."}</p>
                        {selectedItemRework && (
                          <div className="space-y-1 text-[11px] text-purple-900/80">
                            <div><span className="font-bold">Error type:</span> {formatMistakeCategory(selectedItemRework.category)}</div>
                            <div><span className="font-bold">Severity:</span> {selectedItemRework.severity}</div>
                            {selectedItemRework.comments && <div><span className="font-bold">Instructions:</span> {selectedItemRework.comments}</div>}
                            {selectedItemRework.dueAt && <div><span className="font-bold">Due:</span> {new Date(selectedItemRework.dueAt).toLocaleString()}</div>}
                          </div>
                        )}
                        <p className="mt-3 text-[11px] text-purple-800/90 border-t border-purple-100 pt-2">
                          Upload corrected deliverables on the{" "}
                          <button type="button" onClick={() => setTab("files")} className="font-bold underline hover:text-purple-950">
                            Files
                          </button>{" "}
                          tab (<span className="font-semibold">Browse Completed</span>), then add the updated Word/PDF checklist in{" "}
                          <span className="font-semibold">Completed uploads</span> below.
                        </p>
                      </div>
                    )}
                    {pastItemReworks.length > 0 && (
                      <div className="p-3 rounded-xl bg-gray-50 border border-gray-100">
                        <div className="text-[10px] font-bold uppercase text-gray-500 mb-2">Previous rework on this task</div>
                        <div className="space-y-2">
                          {pastItemReworks.map((rw) => (
                            <div key={rw.id} className="text-xs text-gray-700">
                              <div className="font-semibold text-gray-900">
                                {reworkSequenceLabel(rw.reworkOrigin, reworkOriginSequenceById.get(rw.id) ?? rw.cycleNumber)}
                                <span className="ml-2 text-[10px] font-bold uppercase text-gray-400">{rw.status.replace(/_/g, " ")}</span>
                              </div>
                              <p className="mt-0.5 whitespace-pre-wrap">{rw.reason}</p>
                              {rw.comments ? <p className="mt-0.5 text-gray-500">Instructions: {rw.comments}</p> : null}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    </div>
                      );
                    })()}

                    <div>
                      <div className="text-[10px] font-bold text-gray-500 uppercase tracking-wider mb-3">Task Details</div>
                      <div className="space-y-3">
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-gray-500">{assignedUserHeading}</span>
                          <span className="font-bold text-gray-900 text-right">{assignedUserNames}</span>
                        </div>
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-gray-500">Due Date</span>
                          <span className="font-bold text-gray-900">{job?.dueDate ? formatShortDate(job.dueDate as any) : "TBD"}</span>
                        </div>
                      </div>
                    </div>

                    <div>
                      {(() => {
                        const allFiles = selectedChecklistItem.files ?? [];
                        const instructionFiles = allFiles.filter(
                          (f) => !isCompletedAttachment({ fileCategory: f.fileCategory, uploadedBy: f.uploadedBy }),
                        );
                        const completedFiles = allFiles.filter(
                          (f) => isCompletedAttachment({ fileCategory: f.fileCategory, uploadedBy: f.uploadedBy }),
                        );
                        const renderFileRow = (f: ChecklistFileApi) => {
                          const meta = f.reworkId ? reworks.find((r) => r.id === f.reworkId) : undefined;
                          const status = completedAttachmentStatusLabel(
                            f,
                            f.reworkId ? reworkOriginSequenceById.get(f.reworkId) ?? meta?.cycleNumber : meta?.cycleNumber,
                            meta?.reworkOrigin,
                          );
                          const isCompletedRow = isCompletedAttachment({ fileCategory: f.fileCategory, uploadedBy: f.uploadedBy });
                          return (
                          <div key={f.id} className="flex items-start gap-2 rounded-xl border border-gray-100 bg-gray-50 px-3 py-2">
                            <FileExtensionIcon fileName={f.fileName} size="sm" />
                            <div className="flex-1 min-w-0">
                              <div className="text-xs font-semibold text-gray-900 break-words whitespace-normal leading-snug">{f.fileName}</div>
                              <div className="flex flex-wrap items-center gap-2 mt-0.5">
                                <span className="text-[10px] text-gray-500">{f.uploadedBy?.name ?? "—"}</span>
                                {isCompletedRow && (
                                  <span className={`text-[9px] font-bold uppercase px-1.5 py-0.5 rounded border ${
                                    status.tone === "rework"
                                      ? "bg-purple-50 text-purple-700 border-purple-100"
                                      : "bg-emerald-50 text-emerald-600 border-emerald-100"
                                  }`}>{status.label}</span>
                                )}
                              </div>
                            </div>
                            <button
                              type="button"
                              onMouseEnter={() => warmAttachmentPreview({ id: f.id, fileName: f.fileName, fileType: f.fileType })}
                              onClick={() => openAttachmentPreview({
                                id: f.id,
                                jobId: job?.id ?? "",
                                fileName: f.fileName,
                                fileKey: "",
                                fileUrl: f.fileUrl,
                                fileType: f.fileType,
                                fileSize: f.fileSize,
                                uploadedById: f.uploadedBy?.id ?? "",
                                createdAt: f.createdAt,
                                uploadedBy: f.uploadedBy,
                              })}
                              className="p-1.5 text-gray-400 hover:text-primary rounded-lg"
                              title="Preview"
                            >
                              <Eye size={14} />
                            </button>
                            <button
                              type="button"
                              onClick={() => downloadAttachment({
                                id: f.id,
                                jobId: job?.id ?? "",
                                fileName: f.fileName,
                                fileKey: "",
                                fileUrl: f.fileUrl,
                                fileType: f.fileType,
                                fileSize: f.fileSize,
                                uploadedById: f.uploadedBy?.id ?? "",
                                createdAt: f.createdAt,
                                uploadedBy: f.uploadedBy,
                              })}
                              className="p-1.5 text-gray-400 hover:text-primary rounded-lg"
                              title="Download"
                            >
                              <Download size={14} />
                            </button>
                            {canDeleteAttachment({ uploadedById: f.uploadedBy?.id }) && (
                              <button
                                type="button"
                                onClick={() => void deleteAttachment({
                                  id: f.id,
                                  jobId: job?.id ?? "",
                                  fileName: f.fileName,
                                  fileKey: "",
                                  fileUrl: f.fileUrl,
                                  fileType: f.fileType,
                                  fileSize: f.fileSize,
                                  uploadedById: f.uploadedBy?.id ?? "",
                                  createdAt: f.createdAt,
                                  uploadedBy: f.uploadedBy,
                                })}
                                className="p-1.5 text-gray-400 hover:text-red-600 rounded-lg"
                                title="Delete"
                              >
                                <Trash2 size={14} />
                              </button>
                            )}
                          </div>
                          );
                        };
                        return (
                          <>
                            <div className="text-[10px] font-bold text-gray-500 uppercase tracking-wider mb-2">Checklist files (Word / PDF)</div>
                            {instructionFiles.length === 0 ? (
                              <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2 mb-3">
                                Admin instruction file is missing. Worker uploads below do not count as the template.
                                Drop the checklist Word/PDF here, or open Edit Job and use Upload instruction file on this task.
                              </p>
                            ) : (
                              <div className="space-y-2 mb-4">{instructionFiles.map(renderFileRow)}</div>
                            )}

                            <div className="text-[10px] font-bold text-emerald-700 uppercase tracking-wider mb-2">Completed uploads</div>
                            {completedFiles.length === 0 ? (
                              <p className="text-[11px] text-gray-400 mb-3">No worker completion files yet.</p>
                            ) : (
                              <div className="space-y-2 mb-3">{completedFiles.map(renderFileRow)}</div>
                            )}

                            {canUseJobTimer && (
                              <FileDropzone
                                compact
                                multiple
                                allowFolders={false}
                                accept={CHECKLIST_FILE_ACCEPT}
                                label="Upload completed checklist (Word / PDF)"
                                hint="Word (.doc, .docx) and PDF only"
                                onFiles={async (files) => {
                                  uploadChecklistIdRef.current = selectedChecklistItem.id;
                                  await uploadPickedFiles(files, "output", selectedChecklistItem.id, {
                                    checklistWordPdfOnly: true,
                                  });
                                }}
                              />
                            )}

                            {canManageChecklistAsSupervisor && (
                              <FileDropzone
                                compact
                                multiple
                                allowFolders={false}
                                accept={CHECKLIST_FILE_ACCEPT}
                                label="Drop checklist Word/PDF files"
                                hint="Word (.doc, .docx) and PDF only"
                                onFiles={async (files) => {
                                  uploadChecklistIdRef.current = selectedChecklistItem.id;
                                  await uploadPickedFiles(files, "input", selectedChecklistItem.id);
                                }}
                              />
                            )}
                          </>
                        );
                      })()}
                    </div>

                    <div>
                      <div className="text-[10px] font-bold text-gray-500 uppercase tracking-wider mb-2">Comments</div>
                      <textarea className="w-full bg-gray-50 border-2 border-gray-100 rounded-xl p-3 text-xs !text-gray-900 !placeholder:text-gray-400 focus:outline-none focus:border-primary resize-none h-24" placeholder="Add notes about this task..." />
                    </div>

                    <div className="flex flex-wrap gap-2 pt-2">
                      {selectedChecklistItem.status !== "completed" && canUseJobTimer && (() => {
                        const canMarkComplete = canCompleteChecklistItem(selectedChecklistItem);
                        const hasChecklistFile = checklistItemHasInstructionFile(selectedChecklistItem.files);
                        const itemActiveReworkId =
                          selectedChecklistItem.status === "rework"
                            ? resolveActiveReworkIdForUpload(selectedChecklistItem.id)
                            : null;
                        const requiresReworkUpload = selectedChecklistItem.status === "rework";
                        const hasCompletedChecklistUpload = checklistItemHasCompletedUpload(
                          selectedChecklistItem.files,
                          { activeReworkId: itemActiveReworkId ?? undefined },
                        );
                        return (
                          <>
                            <button 
                              onClick={async () => {
                                if (!hasJobLevelCompletedFiles) {
                                  alert(
                                    requiresReworkUpload && activeJobLevelReworkId
                                      ? "Upload new completed files on the Files tab for this rework cycle before marking this task complete."
                                      : "Please upload completed files in the Completed Files section above before marking checklist items complete.",
                                  );
                                  scrollToCompletedFiles();
                                  return;
                                }
                                if (!hasChecklistFile) {
                                  alert("Checklist file not uploaded. A Word/PDF checklist file is required before marking this item complete.");
                                  return;
                                }
                                if (!hasCompletedChecklistUpload) {
                                  alert(
                                    requiresReworkUpload
                                      ? "Upload a new completed checklist file for this rework cycle before marking this task complete."
                                      : "Please upload your completed Word/PDF checklist above before marking this item complete.",
                                  );
                                  return;
                                }
                                if (!job?.id) return;
                                try {
                                  const res = await fetch(`/api/jobs/${job.id}/checklist-state`, {
                                    method: "PATCH",
                                    credentials: "include",
                                    headers: { "Content-Type": "application/json" },
                                    body: JSON.stringify(checklistPatchBody({ itemId: selectedChecklistItem.id, status: "completed" })),
                                  });
                                  if (!res.ok) {
                                    const data = await res.json().catch(() => ({}));
                                    throw new Error((data as any).error || "Failed to mark complete");
                                  }
                                  const next = checklist.map((i) =>
                                    i.id === selectedChecklistItem.id ? { ...i, status: "completed" as const, done: true } : i
                                  );
                                  setChecklist(next);
                                  persistLocalChecklist(next, checklistUploads);
                                  await persistProgress(next);
                                  await loadReworks();
                                  await qc.invalidateQueries({ queryKey: getGetJobQueryKey(job.id) });
                                  await qc.invalidateQueries({ queryKey: getListJobsQueryKey() });
                                  setSelectedChecklistItem(null);
                                } catch (err) {
                                  alert(err instanceof Error ? err.message : "Failed to mark complete");
                                }
                              }}
                              className={`flex-1 py-2.5 text-white text-xs font-bold rounded-xl shadow-lg flex items-center justify-center gap-2 transition-colors ${
                                canMarkComplete
                                  ? "bg-emerald-600 hover:bg-emerald-700 shadow-emerald-600/20"
                                  : "bg-gray-400 cursor-not-allowed shadow-none"
                              }`}
                              disabled={!canMarkComplete}
                            >
                              <CheckCircle2 size={14} /> Mark Complete
                            </button>
                            {!hasJobLevelCompletedFiles && (
                              <p className="basis-full text-[11px] text-amber-700 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">
                                {requiresReworkUpload && activeJobLevelReworkId
                                  ? "Upload new completed files in "
                                  : "Upload completed files in "}
                                <button type="button" onClick={scrollToCompletedFiles} className="font-bold underline">Completed Files</button>
                                {requiresReworkUpload && activeJobLevelReworkId
                                  ? " for this rework cycle first."
                                  : " above first, then return here to mark this task complete."}
                              </p>
                            )}
                            {hasJobLevelCompletedFiles && !hasChecklistFile && (
                              <p className="basis-full text-[11px] text-amber-700 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">
                                Checklist file (Word/PDF) is missing for this task.
                              </p>
                            )}
                            {hasJobLevelCompletedFiles && hasChecklistFile && !hasCompletedChecklistUpload && (
                              <p className="basis-full text-[11px] text-amber-700 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">
                                {requiresReworkUpload
                                  ? "Upload a new completed Word/PDF checklist in "
                                  : "Upload your completed Word/PDF checklist in "}
                                <span className="font-bold">Completed uploads</span>
                                {requiresReworkUpload
                                  ? " for this rework cycle before marking this task complete."
                                  : " above before marking this task complete."}
                              </p>
                            )}
                          </>
                        );
                      })()}
                      {selectedChecklistItem.status !== "completed" && canManageChecklistAsSupervisor && (() => {
                        const canMarkComplete = canCompleteChecklistItem(selectedChecklistItem);
                        const hasChecklistFile = checklistItemHasInstructionFile(selectedChecklistItem.files);
                        const itemActiveReworkId =
                          selectedChecklistItem.status === "rework"
                            ? resolveActiveReworkIdForUpload(selectedChecklistItem.id)
                            : null;
                        const requiresReworkUpload = selectedChecklistItem.status === "rework";
                        const hasCompletedChecklistUpload = checklistItemHasCompletedUpload(
                          selectedChecklistItem.files,
                          { activeReworkId: itemActiveReworkId ?? undefined },
                        );
                        return (
                          <>
                            <button 
                              onClick={async () => {
                                if (!canMarkComplete) {
                                  if (!hasJobLevelCompletedFiles) {
                                    alert(
                                      requiresReworkUpload && activeJobLevelReworkId
                                        ? "Upload new completed files on the Files tab for this rework cycle before marking this task complete."
                                        : "Completed files must be uploaded before marking checklist items complete.",
                                    );
                                    scrollToCompletedFiles();
                                    return;
                                  }
                                  if (!hasChecklistFile) {
                                    alert("Checklist file not uploaded. A Word/PDF checklist file is required before marking this item complete.");
                                    return;
                                  }
                                  alert(
                                    requiresReworkUpload
                                      ? "Upload a new completed checklist file for this rework cycle before marking this item complete."
                                      : "Please upload the completed Word/PDF checklist before marking this item complete.",
                                  );
                                  return;
                                }
                                const next = checklist.map((i) =>
                                  i.id === selectedChecklistItem.id ? { ...i, status: "completed" as const, done: true } : i
                                );
                                setChecklist(next);
                                setSelectedChecklistItem({ ...selectedChecklistItem, status: "completed" as const, done: true });
                                persistLocalChecklist(next, checklistUploads);
                                if (job?.id) {
                                  try {
                                    const res = await fetch(`/api/jobs/${job.id}/checklist-state`, {
                                      method: "PATCH",
                                      credentials: "include",
                                      headers: { "Content-Type": "application/json" },
                                      body: JSON.stringify(checklistPatchBody({ itemId: selectedChecklistItem.id, status: "completed" })),
                                    });
                                    if (!res.ok) {
                                      const data = await res.json().catch(() => ({}));
                                      throw new Error((data as any).error || "Failed to mark complete");
                                    }
                                    await persistProgress(next);
                                    await qc.invalidateQueries({ queryKey: getGetJobQueryKey(job.id) });
                                    await qc.invalidateQueries({ queryKey: getListJobsQueryKey() });
                                  } catch (err) {
                                    alert(err instanceof Error ? err.message : "Failed to mark complete");
                                  }
                                }
                              }}
                              className={`flex-1 py-2.5 text-white text-xs font-bold rounded-xl shadow-lg flex items-center justify-center gap-2 transition-colors ${
                                canMarkComplete
                                  ? "bg-emerald-600 hover:bg-emerald-700 shadow-emerald-600/20"
                                  : "bg-gray-400 cursor-not-allowed shadow-none"
                              }`}
                              disabled={!canMarkComplete}
                            >
                              <CheckCircle2 size={14} /> Mark Complete
                            </button>
                            {!hasJobLevelCompletedFiles && (
                              <p className="basis-full text-[11px] text-amber-700 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">
                                {requiresReworkUpload && activeJobLevelReworkId
                                  ? "Upload new completed files in "
                                  : "Upload completed files in "}
                                <button type="button" onClick={scrollToCompletedFiles} className="font-bold underline">Completed Files</button>
                                {requiresReworkUpload && activeJobLevelReworkId
                                  ? " for this rework cycle first."
                                  : " above first, then return here to mark this task complete."}
                              </p>
                            )}
                            {hasJobLevelCompletedFiles && !hasChecklistFile && (
                              <p className="basis-full text-[11px] text-amber-700 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">
                                Checklist file (Word/PDF) is missing for this task.
                              </p>
                            )}
                            {hasJobLevelCompletedFiles && hasChecklistFile && !hasCompletedChecklistUpload && (
                              <p className="basis-full text-[11px] text-amber-700 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">
                                {requiresReworkUpload
                                  ? "Upload a new completed Word/PDF checklist in "
                                  : "Upload your completed Word/PDF checklist in "}
                                <span className="font-bold">Completed uploads</span>
                                {requiresReworkUpload
                                  ? " for this rework cycle before marking this task complete."
                                  : " above before marking this task complete."}
                              </p>
                            )}
                          </>
                        );
                      })()}
                      {(((role === "admin" || role === "super-admin") &&
                        (selectedChecklistItem.status === "completed" ||
                          selectedChecklistItem.status === "in_progress")) ||
                        (role === "supervisor" && selectedChecklistItem.status === "completed")) && (
                        <button 
                          onClick={() => openCreateReworkModal(selectedChecklistItem)}
                          className="flex-1 py-2.5 bg-purple-600 text-white text-xs font-bold rounded-xl shadow-lg shadow-purple-600/20 flex items-center justify-center gap-2 hover:bg-purple-700 transition-colors"
                        >
                          <RefreshCw size={14} /> Reject & Rework
                        </button>
                      )}
                    </div>
                  </div>
                </motion.div>
              ) : (
                <div className="bg-gray-50/50 rounded-2xl border-2 border-dashed border-gray-100 p-8 text-center flex flex-col items-center justify-center h-[400px]">
                  <div className="w-16 h-16 rounded-full bg-white shadow-sm flex items-center justify-center text-gray-300 mb-4">
                    <ListChecks size={32} />
                  </div>
                  <h4 className="font-bold text-gray-900">Task Details</h4>
                  <p className="text-xs text-gray-500 mt-1 max-w-[200px]">Select a task from the checklist to view its requirements and mark it complete.</p>
                </div>
              )}
            </AnimatePresence>
              </div>
          );

          return (
            <motion.div key="fl" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -12 }} className="space-y-6">
              {/* File upload actions */}
              <div className="flex flex-col sm:flex-row gap-4 items-center justify-end bg-white p-4 rounded-2xl border border-gray-100">
                <div className="flex gap-2 w-full sm:w-auto">
                  {canUploadOutput && (
                    <button onClick={() => handleUpload("output")} className="flex-1 sm:flex-none flex items-center justify-center gap-2 px-4 py-2 bg-emerald-600 text-white rounded-xl text-sm font-bold shadow-lg shadow-emerald-600/20 hover:bg-emerald-700">
                      <Upload size={14} /> Browse Completed
                    </button>
                  )}
                  {canUploadInput && (
                    <button onClick={() => handleUpload("input")} className="flex-1 sm:flex-none flex items-center justify-center gap-2 px-4 py-2 bg-primary text-white rounded-xl text-sm font-bold shadow-lg shadow-primary/20 hover:bg-primary/90">
                      <Upload size={14} /> Browse Job File
                    </button>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-6">
                {/* Job Files Section (Input) */}
                <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
                  <div className="px-6 py-4 border-b border-gray-100 bg-gray-50/50 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                    <div>
                      <h3 className="font-bold text-gray-900">Job Files</h3>
                      <p className="text-[11px] text-gray-500 mt-0.5">Files uploaded when the job was assigned</p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-primary/10 text-primary uppercase">{filteredInput.length} Files</span>
                      {filteredInput.length > 0 && (
                        <button
                          type="button"
                          disabled={selectedInputCount === 0 || jobFilesZipLoading}
                          onClick={() =>
                            downloadSelectedJobFilesZip(
                              filteredInput.filter((a) => selectedJobFileIds.includes(a.id)).map((a) => a.id),
                            )
                          }
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-primary text-white text-xs font-bold shadow-sm hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          {jobFilesZipLoading ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
                          Download ZIP{selectedInputCount > 0 ? ` (${selectedInputCount})` : ""}
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-gray-50">
                          <th className="px-4 py-3 w-10">
                            {filteredInput.length > 0 && (
                              <Checkbox
                                checked={allInputSelected}
                                onCheckedChange={() => toggleSelectAllInput()}
                                aria-label="Select all job files"
                              />
                            )}
                          </th>
                          <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider min-w-[280px]">File Name</th>
                          <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider">Uploaded By</th>
                          <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider">Upload Date</th>
                          <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider">Type</th>
                          <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-50">
                        {filteredInput.length === 0 ? (
                          <tr><td colSpan={6} className="px-6 py-10 text-center text-xs text-gray-400">No job files found</td></tr>
                        ) : filteredInput.map((a) => {
                          const who = a.uploadedBy?.name ?? "—";
                          const when = a.createdAt ? new Date(a.createdAt).toLocaleString() : "—";
                          const meta = a.reworkId ? reworkMetaById.get(a.reworkId) : undefined;
                          const reworkBadges = renderReworkInstructionBadges(a, meta);
                          return (
                          <tr key={a.id} className="hover:bg-gray-50/50 transition-colors">
                            <td className="px-4 py-2.5 align-top">
                              <Checkbox
                                checked={selectedJobFileIds.includes(a.id)}
                                onCheckedChange={() => toggleSelectInput(a.id)}
                                aria-label={`Select ${a.fileName}`}
                              />
                            </td>
                            <td className="px-6 py-2.5 align-top">
                              <div className="flex items-start gap-2 min-w-0">
                                <FileExtensionIcon fileName={a.fileName} size="sm" className="mt-0.5" />
                                <div className="min-w-0">
                                  <span className="text-sm font-medium text-gray-900 break-words whitespace-normal leading-snug">{a.fileName}</span>
                                  {reworkBadges && <div className="mt-1">{reworkBadges}</div>}
                                </div>
                              </div>
                            </td>
                            <td className="px-6 py-2.5 text-xs text-gray-600">{who}</td>
                            <td className="px-6 py-2.5 text-xs text-gray-600">{when}</td>
                            <td className="px-6 py-2.5">
                              {reworkBadges ? (
                                <span className="text-[10px] text-gray-500">External</span>
                              ) : (
                                <span className="text-xs uppercase font-bold text-gray-400">{fileTypeLabel(a.fileName)}</span>
                              )}
                            </td>
                            <td className="px-6 py-2.5 text-right">
                              <div className="flex items-center justify-end gap-2">
                                <button onMouseEnter={() => warmAttachmentPreview(a)} onClick={() => openAttachmentPreview(a)} className="p-2 text-gray-400 hover:text-primary hover:bg-primary/5 rounded-lg transition-colors" title="Preview"><Eye size={14} /></button>
                                <button onClick={() => downloadAttachment(a)} className="p-2 text-gray-400 hover:text-primary hover:bg-primary/5 rounded-lg transition-colors" title="Download"><Download size={14} /></button>
                                {canDeleteAttachment(a) && (
                                  <button onClick={() => void deleteAttachment(a)} className="p-2 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors" title="Delete"><Trash2 size={14} /></button>
                                )}
                              </div>
                            </td>
                          </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Rework Files Section */}
                <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
                  <div className="px-6 py-4 border-b border-gray-100 bg-amber-50/40 flex items-center justify-between">
                    <div>
                      <h3 className="font-bold text-gray-900">Rework</h3>
                      <p className="text-[11px] text-gray-500 mt-0.5">Supervisor rework instructions and reference files for the worker</p>
                    </div>
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-700 uppercase">{filteredRework.length} Files</span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-gray-50">
                          <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider min-w-[280px]">File Name</th>
                          <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider">Uploaded By</th>
                          <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider">Rework Cycle</th>
                          <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider">Labels</th>
                          <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider">Upload Date</th>
                          <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-50">
                        {filteredRework.length === 0 ? (
                          <tr><td colSpan={6} className="px-6 py-10 text-center text-xs text-gray-400">No rework files yet. Attach files when marking a job for rework.</td></tr>
                        ) : (
                          filteredRework.map((a) => {
                            const meta = a.reworkId ? reworkMetaById.get(a.reworkId) : undefined;
                            const who = a.uploadedBy?.name ?? "—";
                            const when = a.createdAt ? new Date(a.createdAt).toLocaleString() : "—";
                            const reworkBadges = renderReworkInstructionBadges(a, meta);
                            return (
                              <tr key={a.id} className="hover:bg-gray-50/50 transition-colors">
                                <td className="px-6 py-2.5 align-top">
                                  <div className="flex items-start gap-2 min-w-0">
                                    <FileExtensionIcon fileName={a.fileName} size="sm" className="mt-0.5" />
                                    <span className="text-sm font-medium text-gray-900 break-words whitespace-normal leading-snug min-w-0">{a.fileName}</span>
                                  </div>
                                </td>
                                <td className="px-6 py-2.5 text-xs text-gray-600">{who}</td>
                                <td className="px-6 py-2.5 text-xs text-gray-600">
                                  {meta ? reworkSequenceLabel(meta.reworkOrigin, reworkOriginSequenceById.get(a.reworkId ?? "") ?? meta.cycleNumber) : "—"}
                                </td>
                                <td className="px-6 py-2.5">
                                  {reworkBadges}
                                </td>
                                <td className="px-6 py-2.5 text-xs text-gray-600">{when}</td>
                                <td className="px-6 py-2.5 text-right">
                                  <div className="flex items-center justify-end gap-2">
                                    <button onMouseEnter={() => warmAttachmentPreview(a)} onClick={() => openAttachmentPreview(a)} className="p-2 text-gray-400 hover:text-primary hover:bg-primary/5 rounded-lg transition-colors" title="Preview"><Eye size={14} /></button>
                                    <button onClick={() => downloadAttachment(a)} className="p-2 text-gray-400 hover:text-primary hover:bg-primary/5 rounded-lg transition-colors" title="Download"><Download size={14} /></button>
                                    {canDeleteAttachment(a) && (
                                      <button onClick={() => void deleteAttachment(a)} className="p-2 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors" title="Delete"><Trash2 size={14} /></button>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Completed Files Section (Output) */}
                <div ref={completedFilesSectionRef} id="completed-files-section" className="bg-white rounded-2xl border border-gray-100 overflow-hidden scroll-mt-6">
                  <div className="px-6 py-4 border-b border-gray-100 bg-emerald-50/30 flex items-center justify-between gap-3">
                    <div>
                      <h3 className="font-bold text-gray-900">Completed Files</h3>
                      <p className="text-[11px] text-gray-500 mt-0.5">Grouped by status so each cycle stays together. The latest upload is highlighted so older same-day files are easy to skip.</p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {completedStatusGroups.length > 1 && (
                        <button
                          type="button"
                          onClick={() => {
                            const next: Record<string, boolean> = {};
                            for (const group of completedStatusGroups) next[group.key] = !allCompletedGroupsOpen;
                            setCompletedFileGroupsOpen(next);
                          }}
                          className="text-[10px] font-bold uppercase tracking-wider text-emerald-700 hover:text-emerald-900 px-2 py-1 rounded-lg hover:bg-emerald-100/80 transition-colors"
                        >
                          {allCompletedGroupsOpen ? "Collapse all" : "Expand all"}
                        </button>
                      )}
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700 uppercase">{filteredOutputServer.length} Files</span>
                    </div>
                  </div>
                  {filteredOutputServer.length === 0 ? (
                    <div className="px-6 py-10 text-center text-xs text-gray-400">No completed files found</div>
                  ) : (
                    <div className="divide-y divide-gray-100">
                      {completedStatusGroups.map((group, groupIndex) => {
                        const open = isCompletedGroupOpen(group.key, groupIndex);
                        const isRework = group.tone === "rework";
                        const hasLatest = group.files.some((file) => latestCompletedIds.has(file.id));
                        const sortedFiles = [...group.files].sort((a, b) => {
                          const aLatest = latestCompletedIds.has(a.id) ? 1 : 0;
                          const bLatest = latestCompletedIds.has(b.id) ? 1 : 0;
                          if (aLatest !== bLatest) return bLatest - aLatest;
                          return (b.createdAt ? Date.parse(b.createdAt) : 0) - (a.createdAt ? Date.parse(a.createdAt) : 0);
                        });
                        return (
                          <div key={group.key} className={hasLatest ? "bg-emerald-50/70 ring-1 ring-inset ring-emerald-200" : isRework ? "bg-purple-50/25" : "bg-emerald-50/20"}>
                            <button
                              type="button"
                              onClick={() => setCompletedFileGroupsOpen((prev) => ({ ...prev, [group.key]: !open }))}
                              className="w-full px-5 py-3.5 flex items-center gap-3 text-left hover:bg-white/80 transition-colors"
                              aria-expanded={open}
                            >
                              <span className={`flex h-8 w-8 items-center justify-center rounded-xl border shrink-0 ${
                                isRework
                                  ? "bg-purple-50 border-purple-100 text-purple-600"
                                  : "bg-emerald-50 border-emerald-100 text-emerald-600"
                              }`}>
                                <ChevronDown size={16} className={`transition-transform duration-200 ${open ? "rotate-180" : ""}`} />
                              </span>
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className={`text-[10px] font-bold uppercase tracking-wide px-2 py-0.5 rounded-full border ${
                                    isRework
                                      ? "bg-purple-50 text-purple-700 border-purple-100"
                                      : "bg-emerald-50 text-emerald-700 border-emerald-100"
                                  }`}>{group.label}</span>
                                  {hasLatest && (
                                    <span className="text-[10px] font-bold uppercase tracking-wide px-2 py-0.5 rounded-full bg-emerald-600 text-white">
                                      Latest
                                    </span>
                                  )}
                                  <span className="text-[11px] text-gray-500">
                                    {group.files.length} {group.files.length === 1 ? "file" : "files"}
                                  </span>
                                </div>
                              </div>
                            </button>
                            {open && (
                              <div className="overflow-x-auto bg-white border-t border-gray-50">
                                <table className="w-full text-left border-collapse">
                                  <thead>
                                    <tr className="border-b border-gray-50">
                                      <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider min-w-[280px]">File Name</th>
                                      <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider">Uploaded By</th>
                                      <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider">Completion Date</th>
                                      <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider text-right">Actions</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-gray-50">
                                    {sortedFiles.map((a) => {
                                      const who = a.uploadedBy?.name ?? "—";
                                      const when = a.createdAt ? new Date(a.createdAt).toLocaleString() : "—";
                                      const isLatest = latestCompletedIds.has(a.id);
                                      return (
                                        <tr key={a.id} className={isLatest ? "bg-emerald-50/80 hover:bg-emerald-50" : "hover:bg-gray-50/50 transition-colors"}>
                                          <td className={`px-6 py-2.5 align-top ${isLatest ? "border-l-4 border-l-emerald-500" : ""}`}>
                                            <div className="flex items-start gap-2 min-w-0">
                                              <FileExtensionIcon fileName={a.fileName} size="sm" className="mt-0.5" />
                                              <div className="min-w-0">
                                                <span className="text-sm font-medium text-gray-900 break-words whitespace-normal leading-snug">{a.fileName}</span>
                                                {isLatest && (
                                                  <span className="ml-2 align-middle text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded-full bg-emerald-600 text-white">
                                                    Latest
                                                  </span>
                                                )}
                                              </div>
                                            </div>
                                          </td>
                                          <td className="px-6 py-2.5 text-xs text-gray-600">{who}</td>
                                          <td className="px-6 py-2.5 text-xs text-gray-600">{when}</td>
                                          <td className="px-6 py-2.5 text-right">
                                            <div className="flex items-center justify-end gap-2">
                                              <button onMouseEnter={() => warmAttachmentPreview(a)} onClick={() => openAttachmentPreview(a)} className="p-2 text-gray-400 hover:text-primary hover:bg-primary/5 rounded-lg transition-colors" title="Preview"><Eye size={14} /></button>
                                              <button onClick={() => downloadAttachment(a)} className="p-2 text-gray-400 hover:text-primary hover:bg-primary/5 rounded-lg transition-colors" title="Download"><Download size={14} /></button>
                                              {canDeleteAttachment(a) && (
                                                <button onClick={() => void deleteAttachment(a)} className="p-2 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors" title="Delete"><Trash2 size={14} /></button>
                                              )}
                                            </div>
                                          </td>
                                        </tr>
                                      );
                                    })}
                                  </tbody>
                                </table>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              {canRestoreDeletedFiles && (
                <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setDeletedFilesOpen((open) => !open)}
                    className={`w-full px-6 py-4 bg-rose-50/40 flex items-center justify-between gap-3 text-left hover:bg-rose-50/70 transition-colors ${deletedFilesOpen ? "border-b border-gray-100" : ""}`}
                    aria-expanded={deletedFilesOpen}
                  >
                    <div className="min-w-0">
                      <h3 className="font-bold text-gray-900">Deleted Files</h3>
                      {deletedFilesOpen && (
                        <p className="text-[11px] text-gray-500 mt-0.5">Hidden from the job. Restore to put a file back in its original section. Files are permanently deleted after 1 week. Only admin and super-admin can see this.</p>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-100 text-rose-700 uppercase">{filteredDeleted.length} Files</span>
                      <ChevronDown size={16} className={`text-gray-400 transition-transform ${deletedFilesOpen ? "rotate-180" : ""}`} />
                    </div>
                  </button>
                  {deletedFilesOpen && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-gray-50">
                          <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider min-w-[280px]">File Name</th>
                          <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider">Section</th>
                          <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider">Uploaded By</th>
                          <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider">Removed</th>
                          <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider">Deleted By</th>
                          <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-wider text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-50">
                        {filteredDeleted.length === 0 ? (
                          <tr><td colSpan={6} className="px-6 py-10 text-center text-xs text-gray-400">No deleted files</td></tr>
                        ) : (
                          filteredDeleted.map((a) => {
                            const who = a.uploadedBy?.name ?? "—";
                            const deletedBy = a.deletedBy?.name ?? "—";
                            const when = a.deletedAt ? new Date(a.deletedAt).toLocaleString() : "—";
                            return (
                              <tr key={a.id} className="hover:bg-gray-50/50 transition-colors">
                                <td className="px-6 py-2.5 align-top">
                                  <div className="flex items-start gap-2 min-w-0">
                                    <FileExtensionIcon fileName={a.fileName} size="sm" className="mt-0.5" />
                                    <span className="text-sm font-medium text-gray-900 break-words whitespace-normal leading-snug min-w-0">{a.fileName}</span>
                                  </div>
                                </td>
                                <td className="px-6 py-2.5 text-xs text-gray-600">{deletedFileSectionLabel(a)}</td>
                                <td className="px-6 py-2.5 text-xs text-gray-600">{who}</td>
                                <td className="px-6 py-2.5 text-xs text-gray-600">{when}</td>
                                <td className="px-6 py-2.5 text-xs text-gray-600">{deletedBy}</td>
                                <td className="px-6 py-2.5 text-right">
                                  <div className="flex items-center justify-end gap-2">
                                    <button onMouseEnter={() => warmAttachmentPreview(a)} onClick={() => openAttachmentPreview(a)} className="p-2 text-gray-400 hover:text-primary hover:bg-primary/5 rounded-lg transition-colors" title="Preview"><Eye size={14} /></button>
                                    <button onClick={() => downloadAttachment(a)} className="p-2 text-gray-400 hover:text-primary hover:bg-primary/5 rounded-lg transition-colors" title="Download"><Download size={14} /></button>
                                    <button onClick={() => void restoreAttachment(a)} className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-bold uppercase rounded-lg text-emerald-700 bg-emerald-50 hover:bg-emerald-100 transition-colors" title="Restore"><RotateCcw size={12} /> Restore</button>
                                  </div>
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                  )}
                </div>
              )}

              {checklistSection}
            </motion.div>
          );
        })()}

        {tab === "communication" && (() => {
          const fallbackChannelName = buildFallbackCliqChannelName(job, jobId);
          const channelName = cliqChannel?.channelName ?? fallbackChannelName;
          const channelDisplayName = buildCliqChannelDisplayName(job, channelName);
          const cliqUrl =
            cliqChatUrl(cliqChannel?.chatId) ??
            cliqChannel?.channelUrl ??
            `${CLIQ_WEB_ROOT}/channels/${channelName}`;
          const openCliq = async () => {
            let url = cliqUrl;
            try {
              if (job?.id) {
                const res = await fetch(`/api/jobs/${job.id}/cliq/join`, { method: "POST", credentials: "include" });
                if (res.ok) {
                  const data = (await res.json()) as Partial<JobCliqChannelApi>;
                  if (typeof data.channelName === "string") {
                    const next = {
                      channelName: data.channelName,
                      channelUrl: typeof data.channelUrl === "string" ? data.channelUrl : null,
                      chatId: typeof data.chatId === "string" ? data.chatId : null,
                      status: typeof data.status === "string" ? data.status : (cliqChannel?.status ?? "active"),
                    };
                    setCliqChannel(next);
                    url =
                      cliqChatUrl(next.chatId) ??
                      next.channelUrl ??
                      `${CLIQ_WEB_ROOT}/channels/${next.channelName}`;
                  }
                }
              }
            } catch {
            }
            window.open(url, "_blank", "noopener,noreferrer");
          };
          const members = (jobMembers.length > 0 ? jobMembers : [
            job?.supervisor?.name ? { id: job.supervisor.id, name: job.supervisor.name, role: "supervisor" as Role } : null,
            job?.coordinator?.name ? { id: job.coordinator.id, name: job.coordinator.name, role: "coordinator" as Role } : null,
            job?.assignee?.name ? { id: job.assignee.id, name: job.assignee.name, role: "user" as Role } : null,
          ].filter(Boolean) as Array<{ id: string; name: string; role: Role }>)
            .map((m) => {
              const r = jobMemberRoleLabel(m, job);
              const liveStatus = jobMemberLiveStatus(m);
              return {
                name: m.name,
                avatar: initialsOf(m.name),
                role: r,
                status: liveStatus,
                hours: 0,
              };
            });
          return (
          <motion.div key="cm" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -12 }} className="space-y-5">
            {/* Channel hero card */}
            <div className="bg-gradient-to-br from-primary via-sky-700 to-indigo-900 rounded-2xl overflow-hidden text-white shadow-xl">
              <div className="p-6 flex flex-col md:flex-row md:items-center gap-5">
                <div className="w-16 h-16 rounded-2xl bg-white/15 backdrop-blur flex items-center justify-center shrink-0 border border-white/20">
                  <MessageCircle size={28} />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-1">
                    <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-emerald-400/25 text-emerald-50 border border-emerald-300/40 flex items-center gap-1">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-300 animate-pulse" /> Channel active
                    </span>
                    <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-white/15 text-white/90">Zoho Cliq</span>
                  </div>
                  <h3 className="text-xl font-bold flex items-center gap-2 truncate">
                    <span className="opacity-70">#</span>{channelDisplayName}
                  </h3>
                  <p className="text-xs text-white/70 mt-1">
                    Dedicated job channel · {members.length} members · {channelDisplayName}
                  </p>
                </div>
                <div className="flex flex-col gap-2 shrink-0">
                  <motion.button whileHover={{ scale: 1.04 }} whileTap={{ scale: 0.97 }} onClick={openCliq} className="flex items-center justify-center gap-2 px-5 py-2.5 bg-white text-primary rounded-xl font-bold text-sm shadow-lg">
                    <MessageCircle size={14} /> Open in Zoho Cliq
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><path d="M7 17L17 7M7 7h10v10"/></svg>
                  </motion.button>
                  <button onClick={() => navigator.clipboard?.writeText(cliqUrl)} className="text-[11px] text-white/80 hover:text-white text-center underline-offset-2 hover:underline">
                    Copy channel link
                  </button>
                </div>
              </div>
            </div>

            <div className="grid lg:grid-cols-3 gap-5">
              {/* LEFT — Channel info / how it works */}
              <div className="lg:col-span-2 space-y-5">
                {/* Members */}
                <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
                  <div className="p-5 border-b border-gray-100 flex items-center justify-between">
                    <div>
                      <h3 className="font-bold text-gray-900 flex items-center gap-2"><Users size={16} className="text-primary" /> Channel Members</h3>
                      <p className="text-[11px] text-gray-500 mt-0.5">Auto-added when assigned to the job. They see all messages in Cliq.</p>
                    </div>
                    <span className="text-[10px] font-bold uppercase tracking-wider px-2.5 py-1 rounded-full bg-primary/10 text-primary">{members.length}</span>
                  </div>
                  <div className="divide-y divide-gray-50">
                    {members.map((w, i) => (
                      <motion.div key={w.name} initial={{ opacity: 0, x: -8 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: i * 0.04 }} className="flex items-center gap-3 px-5 py-3">
                        <div className="relative">
                          <div className="w-9 h-9 rounded-full bg-gradient-to-br from-primary to-sky-700 text-white text-xs font-bold flex items-center justify-center">{w.avatar}</div>
                          <span className={`absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full border-2 border-white ${liveStatusDotClass(w.status)}`} />
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="text-sm font-semibold text-gray-900 truncate">{w.name}</div>
                          <div className="text-[11px] text-gray-500">{w.role} · {formatLiveStatusLabel(w.status)}</div>
                        </div>
                        {w.role === "Supervisor" && <span className="text-[9px] font-bold uppercase px-1.5 py-0.5 rounded bg-amber-100 text-amber-700">Owner</span>}
                        {w.role === "Coordinator" && <span className="text-[9px] font-bold uppercase px-1.5 py-0.5 rounded bg-teal-100 text-teal-700">Coordinator</span>}
                      </motion.div>
                    ))}
                  </div>
                </div>

                {/* Recent messages preview (read-only mirror) */}
                <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
                  <div className="p-5 border-b border-gray-100 flex items-center justify-between">
                    <div>
                      <h3 className="font-bold text-gray-900 flex items-center gap-2"><MessageCircle size={16} className="text-primary" /> Recent Activity</h3>
                      <p className="text-[11px] text-gray-500 mt-0.5">Mirrored OPS history from the live Zoho Cliq job channel.</p>
                    </div>
                    <span className="text-[10px] font-medium text-gray-500 flex items-center gap-1.5">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" /> Live
                    </span>
                  </div>
                  <div className="p-4 space-y-3 max-h-[340px] overflow-y-auto bg-gray-50/40">
                    {messages.slice(-6).map((m, i) => (
                      <motion.div key={m.id} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.04 }} className="flex gap-3 bg-white px-3 py-2.5 rounded-xl border border-gray-100">
                        <div className={`w-8 h-8 rounded-full text-white text-[11px] font-bold flex items-center justify-center shrink-0 ${m.isMe ? "bg-gradient-to-br from-primary to-sky-700" : "bg-gradient-to-br from-gray-700 to-gray-900"}`}>{m.avatar}</div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 mb-0.5">
                            <span className="text-xs font-bold text-gray-900">{m.user}</span>
                            <span className="text-[10px] text-gray-400">{m.time}</span>
                          </div>
                          <div className="text-sm text-gray-700 break-words">
                            {renderMessageBody(m.text, { isMe: m.isMe, variant: "activity" })}
                          </div>
                        </div>
                      </motion.div>
                    ))}
                  </div>
                  <div className="p-4 border-t border-gray-100 bg-blue-50/40 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2 text-[11px] text-gray-600">
                      <Lock size={11} className="text-gray-400" />
                      <span>Replying happens inside Zoho Cliq — keeps message history, search and notifications in one place.</span>
                    </div>
                    <motion.button whileHover={{ scale: 1.04 }} whileTap={{ scale: 0.97 }} onClick={openCliq} className="shrink-0 flex items-center gap-1.5 px-3 py-1.5 bg-primary text-white rounded-lg text-[11px] font-bold shadow-md shadow-primary/30">
                      <Send size={11} /> Reply in Cliq
                    </motion.button>
                  </div>
                </div>
              </div>

              {/* RIGHT — How it works + actions */}
              <div className="space-y-5">
                <div className="bg-white rounded-2xl border border-gray-100 p-5">
                  <h3 className="font-bold text-gray-900 text-sm mb-3 flex items-center gap-2"><AlertTriangle size={14} className="text-primary" /> How job channels work</h3>
                  <ol className="space-y-3">
                    {[
                      "When a job is created, Vivid OPS auto-creates a dedicated private Cliq channel.",
                      "Assigned workers, the supervisor, and optional coordinator are added as members.",
                      "Conversation, files and @mentions live inside Zoho Cliq.",
                      "When the job is completed, the channel is archived (kept for audit).",
                    ].map((step, i) => (
                      <li key={i} className="flex gap-3 text-xs text-gray-700">
                        <span className="w-5 h-5 rounded-full bg-primary text-white text-[10px] font-bold flex items-center justify-center shrink-0">{i + 1}</span>
                        <span className="leading-relaxed">{step}</span>
                      </li>
                    ))}
                  </ol>
                </div>

                <div className="bg-white rounded-2xl border border-gray-100 p-5 space-y-2">
                  <h3 className="font-bold text-gray-900 text-sm mb-2">Quick actions</h3>
                  <button onClick={openCliq} className="w-full flex items-center justify-between px-3 py-2.5 rounded-xl border border-gray-200 hover:border-primary hover:bg-primary/5 text-xs font-semibold text-gray-700 hover:text-primary transition-colors group">
                    <span className="flex items-center gap-2"><MessageCircle size={13} /> Open channel</span>
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" className="opacity-50 group-hover:opacity-100"><path d="M7 17L17 7M7 7h10v10"/></svg>
                  </button>
                  <button onClick={openCliq} className="w-full flex items-center justify-between px-3 py-2.5 rounded-xl border border-gray-200 hover:border-primary hover:bg-primary/5 text-xs font-semibold text-gray-700 hover:text-primary transition-colors group">
                    <span className="flex items-center gap-2"><Users size={13} /> Manage members</span>
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" className="opacity-50 group-hover:opacity-100"><path d="M7 17L17 7M7 7h10v10"/></svg>
                  </button>
                  <button onClick={() => navigator.clipboard?.writeText(cliqUrl)} className="w-full flex items-center justify-between px-3 py-2.5 rounded-xl border border-gray-200 hover:border-primary hover:bg-primary/5 text-xs font-semibold text-gray-700 hover:text-primary transition-colors">
                    <span className="flex items-center gap-2"><FileText size={13} /> Copy invite link</span>
                  </button>
                </div>

                {/* Quick-send fallback inline (optional) */}
                <div className="bg-gradient-to-br from-amber-50 to-orange-50 rounded-2xl border border-amber-200 p-4">
                  <h4 className="text-xs font-bold text-amber-900 mb-1">Quick message</h4>
                  <p className="text-[11px] text-amber-800/80 mb-3">Send a one-off note to the channel without leaving Vivid OPS.</p>
                  <form onSubmit={(e) => { e.preventDefault(); sendMessage(); }} className="space-y-2">
                    <textarea
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      placeholder="Type a quick update..."
                      rows={2}
                      className="w-full bg-white rounded-xl px-3 py-2 text-xs !text-gray-900 !placeholder:text-gray-400 border border-amber-200 focus:outline-none focus:ring-2 focus:ring-amber-300 resize-none"
                    />
                    <motion.button type="submit" whileHover={{ scale: 1.02 }} whileTap={{ scale: 0.98 }} className="w-full flex items-center justify-center gap-1.5 px-3 py-2 bg-amber-500 text-white rounded-xl text-xs font-bold hover:bg-amber-600">
                      <Send size={11} /> Post to channel
                    </motion.button>
                  </form>
                </div>
              </div>
            </div>
          </motion.div>
          );
        })()}

        {tab === "notes" && job?.id && (
          <JobNotesTab jobId={job.id} role={role} currentUserId={currentUser?.id} refreshKey={notesRefreshKey} />
        )}

        {tab === "completion" && job?.id && (
          <JobCompletionCommentsTab jobId={job.id} refreshKey={notesRefreshKey} reworks={reworks} />
        )}

        {tab === "mistakes" && job?.id && (
          <JobMistakesTab
            jobId={job.id}
            role={role}
            currentUserId={currentUser?.id}
            workers={mistakePeople}
            defaultUserId={job.assignee?.id}
            logRequestToken={mistakesLogToken}
          />
        )}

        {tab === "appreciation" && job?.id && (
          <JobAppreciationTab
            jobId={job.id}
            role={role}
            currentUserId={currentUser?.id}
            workers={mistakePeople}
            defaultUserId={job.assignee?.id}
            logRequestToken={appreciationLogToken}
          />
        )}

        {tab === "logs" && (
          <motion.div key="lg" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -12 }} className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
            <div className="p-5 border-b border-gray-100 flex items-center justify-between gap-4 flex-wrap">
              <div>
                <h3 className="font-bold text-gray-900">Timer Logs</h3>
                <p className="text-xs text-gray-500 mt-0.5">All time tracked on this job, grouped by rework cycle</p>
              </div>
              <div className="flex items-center gap-3">
                {canAddMissingTime && (
                  <button
                    type="button"
                    onClick={() => setMissingTimeOpen(true)}
                    className="px-3 py-2 rounded-xl text-xs font-semibold bg-primary text-white hover:bg-primary/90"
                  >
                    Add missing time
                  </button>
                )}
                <div className="text-right">
                  <div className="text-2xl font-bold text-gray-900 font-mono">{formatHoursMinutes(totalLoggedSeconds + juniorTotalSeconds)}</div>
                  <div className="text-[10px] text-gray-500 uppercase tracking-wide">Total</div>
                </div>
              </div>
            </div>
            {(timeBreakdown.length > 0 || namedJuniorTimes.length > 0) && (
              <div className="px-5 py-4 border-b border-gray-100 bg-gray-50/80 grid sm:grid-cols-2 lg:grid-cols-3 gap-3">
                {timeBreakdown.map((row) => (
                  <div key={String(row.key)} className="rounded-xl border border-gray-200 bg-white px-3 py-2.5">
                    <div className="text-[10px] font-bold uppercase tracking-wide text-gray-500">{row.label}</div>
                    <div className="text-lg font-bold text-gray-900 font-mono tabular-nums mt-0.5">{formatHoursMinutes(row.seconds)}</div>
                  </div>
                ))}
                {namedJuniorTimes.map((junior) => (
                  <div key={junior.id} className="rounded-xl border border-amber-200 bg-white px-3 py-2.5">
                    <div className="text-[10px] font-bold uppercase tracking-wide text-amber-700 truncate" title={junior.name}>
                      Junior · {junior.name}
                    </div>
                    <div className="text-lg font-bold text-gray-900 font-mono tabular-nums mt-0.5">{formatHoursMinutes(junior.seconds)}</div>
                  </div>
                ))}
              </div>
            )}
            {namedJuniorTimes.map((junior, i) => (
              <motion.div
                key={junior.id}
                initial={{ opacity: 0, x: -10 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ delay: i * 0.05 }}
                className="flex items-center gap-4 px-5 py-3.5 border-b border-gray-50"
              >
                <div className="w-9 h-9 rounded-full bg-gradient-to-br from-amber-500 to-orange-600 text-white text-xs font-bold flex items-center justify-center">
                  {initialsOf(junior.name)}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <div className="text-sm font-semibold text-gray-900">{junior.name}</div>
                    <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-100">
                      Junior trainee
                    </span>
                  </div>
                  <div className="text-xs text-gray-500">{junior.running ? "Timer running" : "Junior trainee time"}</div>
                </div>
                <div className="text-xs text-gray-500 hidden sm:block">
                  {junior.updatedAt ? new Date(junior.updatedAt).toLocaleString() : "—"}
                </div>
                <div className="font-mono text-sm font-bold text-gray-900 tabular-nums w-20 text-right">{formatTime(junior.seconds)}</div>
              </motion.div>
            ))}
            {jobLogsP.pageItems.map((l, i) => (
              <motion.div
                key={l.id}
                initial={{ opacity: 0, x: -10 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ delay: i * 0.05 }}
                whileHover={{ backgroundColor: "rgb(249,250,251)" }}
                className="flex items-center gap-4 px-5 py-3.5 border-b border-gray-50 last:border-0"
              >
                <div className="w-9 h-9 rounded-full bg-gradient-to-br from-primary to-sky-700 text-white text-xs font-bold flex items-center justify-center">
                  {l.user.split(" ").map((s) => s[0]).join("")}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <div className="text-sm font-semibold text-gray-900">{l.user}</div>
                    <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-purple-50 text-purple-700 border border-purple-100">
                      {l.cycleLabel}
                    </span>
                  </div>
                  <div className="text-xs text-gray-500">{l.task}</div>
                </div>
                <div className="text-xs text-gray-500 hidden sm:block">{l.date}</div>
                <div className="font-mono text-sm font-bold text-gray-900 tabular-nums w-20 text-right">{l.duration}</div>
              </motion.div>
            ))}
            <Pagination page={jobLogsP.page} totalPages={jobLogsP.totalPages} total={jobLogsP.total} pageSize={jobLogsP.pageSize} onChange={jobLogsP.setPage} label="entries" />
          </motion.div>
        )}
      </AnimatePresence>

      {/* Start timer reminder */}
      <AnimatePresence>
        {showStartTimerReminder && canUseJobTimer && !running && seconds === 0 && (
          <motion.div
            initial={{ opacity: 0, y: 50, scale: 0.9 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 50, scale: 0.9 }}
            transition={{ type: "spring", stiffness: 300, damping: 25 }}
            className="fixed bottom-6 right-6 bg-white border border-primary/20 rounded-2xl shadow-2xl p-5 max-w-sm z-50"
          >
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
                <Play size={18} fill="currentColor" />
              </div>
              <div className="flex-1">
                <div className="font-bold text-gray-900 text-sm">Start your timer</div>
                <p className="text-xs text-gray-500 mt-1">
                  {timerStartReminderDescription(job?.number ?? "this job")} Reminder repeats every 30 minutes while the timer is off.
                </p>
                <div className="flex gap-2 mt-3">
                  <button
                    type="button"
                    onClick={() => {
                      setShowStartTimerReminder(false);
                      void startTimer();
                    }}
                    className="flex-1 py-1.5 bg-primary text-white rounded-lg text-xs font-bold hover:bg-primary/90"
                  >
                    Start Work
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowStartTimerReminder(false)}
                    className="flex-1 py-1.5 bg-gray-100 text-gray-700 rounded-lg text-xs font-bold hover:bg-gray-200"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Activity check-in popup */}
      <AnimatePresence>
        {showActivityPing && (
          <motion.div
            initial={{ opacity: 0, y: 50, scale: 0.9 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 50, scale: 0.9 }}
            transition={{ type: "spring", stiffness: 300, damping: 25 }}
            className="fixed bottom-6 right-6 bg-white border border-gray-200 rounded-2xl shadow-2xl p-5 max-w-sm z-50"
          >
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center shrink-0">
                <Clock size={18} />
              </div>
              <div className="flex-1">
                <div className="flex items-center justify-between mb-1">
                  <div className="font-bold text-gray-900 text-sm">Still working?</div>
                  <span className="text-[10px] font-bold text-red-600 bg-red-50 px-2 py-0.5 rounded-full">Auto-pause in {autoStopCountdown}s</span>
                </div>
                <p className="text-xs text-gray-500 mt-1">If this tab is open and you don't answer, the timer pauses so you can Resume. It will not stop while you are working in another window.</p>
                <div className="h-1 bg-gray-100 rounded-full overflow-hidden mt-2">
                  <motion.div
                    key={autoStopCountdown}
                    className="h-full bg-red-500"
                    initial={{ width: "100%" }}
                    animate={{ width: `${(autoStopCountdown / AUTO_STOP_S) * 100}%` }}
                    transition={{ duration: 1, ease: "linear" }}
                  />
                </div>
                <div className="flex gap-2 mt-3">
                  <button
                    onClick={() => dismissPing()}
                    className="flex-1 py-1.5 bg-primary text-white rounded-lg text-xs font-bold hover:bg-primary/90"
                  >
                    Yes, continue
                  </button>
                  <button
                    onClick={() => {
                      void stopAndSaveTimeLog("Manually stopped");
                    }}
                    className="flex-1 py-1.5 bg-gray-100 text-gray-700 rounded-lg text-xs font-bold hover:bg-gray-200"
                  >
                    Stop & save
                  </button>
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <JobFormModal
        open={editOpen}
        onClose={() => setEditOpen(false)}
        role={role}
        jobId={job?.id ?? null}
        jobNumberLabel={job?.number ?? jobId}
        onSaved={async () => {
          if (!job?.id) return;
          await qc.invalidateQueries({ queryKey: getGetJobQueryKey(job.id) });
          await qc.invalidateQueries({ queryKey: getListJobsQueryKey() });
        }}
      />

      {/* Reassign modal */}
      <AnimatePresence>
        {reassignOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => !reassignSaving && setReassignOpen(false)} className="absolute inset-0 bg-black/50" />
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              className="relative w-full max-w-md max-h-[90vh] bg-white rounded-2xl shadow-2xl flex flex-col overflow-hidden"
            >
              <div className="px-6 py-5 border-b border-gray-100 flex items-center justify-between shrink-0">
                <div>
                  <h3 className="font-bold text-gray-900 text-base">Reassign Job</h3>
                  <p className="text-xs text-gray-500 mt-0.5">{job?.number ?? jobId} · {job?.title ?? "Job"}</p>
                </div>
                <button onClick={() => !reassignSaving && setReassignOpen(false)} className="p-1.5 rounded-lg hover:bg-gray-100"><X size={16} /></button>
              </div>
              <div className="px-6 py-5 space-y-3 overflow-y-auto">
                <label className="block text-xs font-semibold text-gray-700">Assign to</label>
                <select value={reassignTo} onChange={(e) => setReassignTo(e.target.value)} className="w-full px-3 py-2.5 bg-gray-50 border-2 border-gray-200 rounded-xl text-sm !text-gray-900 focus:outline-none focus:border-primary focus:bg-white">
                  <option value="">Unassigned</option>
                  {workers.map((u) => (
                    <option key={u.id} value={u.id}>{u.name}</option>
                  ))}
                </select>
              </div>
              <div className="px-6 py-4 border-t border-gray-100 flex justify-end gap-2 bg-gray-50 shrink-0">
                <button disabled={reassignSaving} onClick={() => setReassignOpen(false)} className="px-4 py-2 rounded-xl text-sm font-medium text-gray-700 hover:bg-gray-100 disabled:opacity-50">Cancel</button>
                <button disabled={reassignSaving} onClick={() => void saveReassign()} className="px-5 py-2 bg-primary hover:bg-primary/90 disabled:opacity-60 text-white rounded-xl text-sm font-semibold shadow-md shadow-primary/30 flex items-center gap-2">
                  {reassignSaving ? <><Loader2 size={14} className="animate-spin" /> Saving…</> : "Reassign"}
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Rework modal */}
      <AnimatePresence>
        {reworkOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => {
              resetReworkForm();
              setReworkOpen(false);
            }}
            className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4"
          >
            <motion.div
              initial={{ scale: 0.9, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.9, opacity: 0 }}
              transition={{ type: "spring", stiffness: 300, damping: 30 }}
              onClick={(e) => e.stopPropagation()}
              className="bg-white rounded-2xl p-6 max-w-lg w-full max-h-[90vh] overflow-y-auto"
            >
              <div className="flex items-center justify-between mb-2">
                <div className="flex items-center gap-2">
                  <div className="w-9 h-9 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center">
                    <AlertTriangle size={18} />
                  </div>
                  <h3 className="text-lg font-bold text-gray-900">{editingRework ? "Edit Rework" : "Mark for Rework"}</h3>
                </div>
                <button
                  onClick={() => {
                    resetReworkForm();
                    setReworkOpen(false);
                  }}
                  className="text-gray-400 hover:text-gray-600"
                ><X size={18} /></button>
              </div>
              <p className="text-sm text-gray-500 mb-4">
                {editingRework
                  ? "Update the rework instructions. Changes sync to the checklist and rework panel."
                  : reworkTargetItem
                    ? `The assigned worker will redo checklist item #${reworkTargetItem.id}.`
                    : "The assigned worker will be notified to redo the work."}
              </p>
              {canPickReworkOrigin && (
                <div className="mb-4">
                  <label className="text-xs font-semibold text-gray-700 mb-1.5 block">Rework type *</label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setReworkOrigin("internal")}
                      className={`py-2.5 px-3 rounded-xl text-xs font-bold border-2 transition-colors ${
                        reworkOrigin === "internal"
                          ? "border-indigo-500 bg-indigo-50 text-indigo-800"
                          : "border-gray-200 bg-white text-gray-600 hover:border-indigo-200"
                      }`}
                    >
                      Internal Rework
                    </button>
                    <button
                      type="button"
                      onClick={() => setReworkOrigin("external")}
                      className={`py-2.5 px-3 rounded-xl text-xs font-bold border-2 transition-colors ${
                        reworkOrigin === "external"
                          ? "border-sky-500 bg-sky-50 text-sky-800"
                          : "border-gray-200 bg-white text-gray-600 hover:border-sky-200"
                      }`}
                    >
                      External Rework
                    </button>
                  </div>
                </div>
              )}
              <label className="text-xs font-semibold text-gray-700 mb-1.5 block">Reason</label>
              <textarea
                value={reworkReason}
                onChange={(e) => setReworkReason(e.target.value)}
                rows={4}
                placeholder="What needs to be redone?"
                className="w-full bg-white border-2 border-gray-200 rounded-xl px-3 py-2.5 text-sm !text-gray-900 !placeholder:text-gray-400 focus:outline-none focus:border-primary resize-none mb-4"
              />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-4">
                <div>
                  <label className="text-xs font-semibold text-gray-700 mb-1.5 block">Error Type</label>
                  <select
                    value={reworkCategory}
                    onChange={(e) => setReworkCategory(e.target.value)}
                    className="w-full bg-white border-2 border-gray-200 rounded-xl px-3 py-2.5 text-sm text-gray-900 focus:outline-none focus:border-primary"
                  >
                    {MISTAKE_CATEGORIES.map((c) => (
                      <option key={c} value={c}>{formatMistakeCategory(c)}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="text-xs font-semibold text-gray-700 mb-1.5 block">Severity</label>
                  <select
                    value={reworkSeverity}
                    onChange={(e) => setReworkSeverity(e.target.value as "low" | "medium" | "high")}
                    className="w-full bg-white border-2 border-gray-200 rounded-xl px-3 py-2.5 text-sm text-gray-900 focus:outline-none focus:border-primary"
                  >
                    <option value="low">Low</option>
                    <option value="medium">Medium</option>
                    <option value="high">High</option>
                  </select>
                </div>
              </div>
              <label className="text-xs font-semibold text-gray-700 mb-1.5 block">Supervisor Comments / Instructions</label>
              <textarea
                value={reworkComments}
                onChange={(e) => setReworkComments(e.target.value)}
                rows={3}
                placeholder="Add correction instructions for the worker..."
                className="w-full bg-white border-2 border-gray-200 rounded-xl px-3 py-2.5 text-sm !text-gray-900 !placeholder:text-gray-400 focus:outline-none focus:border-primary resize-none mb-4"
              />
              <label className="text-xs font-semibold text-gray-700 mb-1.5 block">Rework Due Date</label>
              <input
                type="datetime-local"
                value={reworkDueAt}
                onChange={(e) => setReworkDueAt(e.target.value)}
                className="w-full bg-white border-2 border-gray-200 rounded-xl px-3 py-2.5 text-sm text-gray-900 focus:outline-none focus:border-primary mb-4"
              />
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <label className="text-xs font-semibold text-gray-700">Attach rework files (optional)</label>
                {reworkPendingFiles.length > 0 ? (
                  <span className="shrink-0 rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-bold text-amber-800">
                    {reworkPendingFiles.length} file{reworkPendingFiles.length === 1 ? "" : "s"} attached
                  </span>
                ) : null}
              </div>
              <FileDropzone
                accept={JOB_FILE_ACCEPT}
                label="Drop rework instruction files or folders"
                hint="Paste a screenshot (Ctrl+V), click to browse, or use Upload folder"
                capturePaste
                onFiles={(files) => appendReworkPendingFiles(files)}
                className="mb-3"
              />
              {reworkPendingFiles.length > 0 && (
                <div className="mb-4 rounded-xl border border-amber-100 bg-amber-50/50 p-2">
                  <div className="mb-2 px-1 text-[10px] font-semibold uppercase tracking-wide text-amber-800">
                    {reworkPendingFiles.length} file{reworkPendingFiles.length === 1 ? "" : "s"} ready to upload
                    {" · "}
                    {formatSize(reworkPendingFiles.reduce((sum, f) => sum + f.size, 0))} total
                  </div>
                  <div className="space-y-2 max-h-40 overflow-y-auto">
                    {reworkPendingFiles.map((file, idx) => (
                      <div
                        key={`${file.name}-${file.size}-${file.lastModified}-${idx}`}
                        className="flex items-center gap-2 rounded-lg border border-amber-100 bg-white px-3 py-2"
                      >
                        <FileExtensionIcon fileName={file.name} size="sm" className="shrink-0" />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium text-gray-800">{file.name}</div>
                          <div className="text-[10px] text-gray-500">{formatSize(file.size)}</div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setReworkPendingFiles((prev) => prev.filter((_, i) => i !== idx))}
                          className="shrink-0 text-xs font-semibold text-amber-700 hover:text-amber-900"
                        >
                          Remove
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              <div className="flex gap-2">
                <button
                  onClick={() => {
                    resetReworkForm();
                    setReworkOpen(false);
                  }}
                  className="flex-1 py-2.5 bg-gray-100 text-gray-700 rounded-xl text-sm font-semibold hover:bg-gray-200"
                  disabled={reworkSubmitting}
                >
                  Cancel
                </button>
                <button
                  disabled={reworkSubmitting}
                  onClick={async () => {
                    if (!job?.id) return;
                    if (!reworkReason.trim()) {
                      alert("Rework reason is required.");
                      return;
                    }
                    if (canPickReworkOrigin && !editingRework && !reworkOrigin) {
                      alert("Select Internal Rework or External Rework before submitting.");
                      return;
                    }
                    setReworkSubmitting(true);
                    try {
                      const payload = {
                        reason: reworkReason,
                        category: reworkCategory,
                        severity: reworkSeverity,
                        comments: reworkComments,
                        dueAt: reworkDueAt || null,
                        ...(canPickReworkOrigin && reworkOrigin ? { reworkOrigin } : {}),
                      };
                      let reworkId: string | null = editingRework?.id ?? null;

                      if (editingRework) {
                        const res = await fetch(`/api/jobs/${job.id}/reworks/${editingRework.id}`, {
                          method: "PATCH",
                          credentials: "include",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify(payload),
                        });
                        const data = (await res.json().catch(() => ({}))) as { error?: string; id?: string };
                        if (!res.ok) {
                          throw new Error(data.error || "Failed to update rework");
                        }
                      } else {
                        const res = reworkTargetItem
                          ? await fetch(`/api/jobs/${job.id}/checklist-state`, {
                              method: "PATCH",
                              credentials: "include",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({
                                itemId: reworkTargetItem.id,
                                status: "rework",
                                reworkReason,
                                userId: job.assignee?.id ?? undefined,
                                ...payload,
                              }),
                            })
                          : await fetch(`/api/jobs/${job.id}/review`, {
                              method: "POST",
                              credentials: "include",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({ action: "rework", ...payload }),
                            });
                        const data = (await res.json().catch(() => ({}))) as { error?: string; reworkId?: string };
                        if (!res.ok) {
                          throw new Error(data.error || "Failed to mark for rework");
                        }
                        reworkId = typeof data.reworkId === "string" ? data.reworkId : null;
                      }

                      if (reworkPendingFiles.length > 0) {
                        if (!reworkId) {
                          throw new Error("Rework was saved but file attachments could not be linked.");
                        }
                        await uploadReworkAttachmentFiles(reworkPendingFiles, reworkId, reworkOrigin);
                      }

                      if (editingRework?.checklistItemId != null) {
                        const itemId = editingRework.checklistItemId;
                        const next = checklist.map((i) =>
                          i.id === itemId ? { ...i, reworkReason } : i,
                        );
                        setChecklist(next);
                        if (selectedChecklistItem?.id === itemId) {
                          setSelectedChecklistItem((prev) =>
                            prev ? { ...prev, reworkReason } : prev,
                          );
                        }
                        persistLocalChecklist(next, checklistUploads);
                        await refreshChecklistFiles();
                      } else if (!editingRework && reworkTargetItem) {
                        const next = checklist.map((i) =>
                          i.id === reworkTargetItem.id
                            ? { ...i, status: "rework" as const, done: false, reworkReason }
                            : i,
                        );
                        setChecklist(next);
                        if (selectedChecklistItem?.id === reworkTargetItem.id) {
                          setSelectedChecklistItem({
                            ...reworkTargetItem,
                            status: "rework" as const,
                            done: false,
                            reworkReason,
                          });
                        }
                        persistLocalChecklist(next, checklistUploads);
                      }

                      await qc.invalidateQueries({ queryKey: getGetJobQueryKey(job.id) });
                      await qc.invalidateQueries({ queryKey: getListJobsQueryKey() });
                      await loadReworks();
                      resetReworkForm();
                      setReworkOpen(false);
                    } catch (err) {
                      alert(err instanceof Error ? err.message : "Failed to save rework");
                    } finally {
                      setReworkSubmitting(false);
                    }
                  }}
                  className="flex-1 py-2.5 bg-amber-500 text-white rounded-xl text-sm font-semibold hover:bg-amber-600 flex items-center justify-center gap-2 disabled:opacity-60"
                >
                  <RefreshCw size={14} />{" "}
                  {reworkSubmitting
                    ? "Saving…"
                    : editingRework
                      ? "Save Changes"
                      : reworkPendingFiles.length > 0
                        ? `Submit (${reworkPendingFiles.length} file${reworkPendingFiles.length === 1 ? "" : "s"})`
                        : "Submit"}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
        {approveOpen && (
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => setApproveOpen(false)}>
            <motion.div initial={{ scale: 0.9, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.9, opacity: 0 }} onClick={(e) => e.stopPropagation()} className="bg-white rounded-2xl w-full max-w-lg p-6 shadow-2xl max-h-[90vh] overflow-y-auto">
              <div className="flex items-center justify-between mb-4">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-emerald-500 text-white flex items-center justify-center"><CheckCircle2 size={18} /></div>
                  <h3 className="text-lg font-bold text-gray-900">
                    {role === "supervisor"
                      ? "Approve for Admin Review"
                      : role === "admin" && approveMode === "finalize"
                        ? "Complete Job"
                        : role === "admin"
                          ? "Send to Super Admin"
                          : "Complete Job"}
                  </h3>
                </div>
                <button onClick={() => setApproveOpen(false)} className="text-gray-400 hover:text-gray-600"><X size={18} /></button>
              </div>
              {jobApproved ? (
                <div className="py-6 text-center">
                  <div className="w-14 h-14 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center mx-auto mb-3"><CheckCircle2 size={28} /></div>
                  <div className="text-base font-bold text-gray-900">
                    {role === "supervisor"
                      ? "Sent to admin for completion"
                      : role === "admin" && approveMode === "finalize"
                        ? "Job completed"
                        : role === "admin"
                          ? "Sent to super admin for final completion"
                          : "Job completed"}
                  </div>
                  <div className="text-xs text-gray-500 mt-1">
                    {role === "supervisor"
                      ? "Admins have been notified."
                      : role === "admin" && approveMode === "finalize"
                        ? "Worker and supervisor have been notified."
                        : role === "admin"
                          ? "Super admins have been notified."
                          : "Worker and supervisor have been notified."}
                  </div>
                </div>
              ) : (
                <>
                  <p className="text-sm text-gray-600 mb-4">
                    {role === "supervisor"
                      ? "Confirm the deliverables look good. The job will move to admin for review."
                      : role === "admin" && approveMode === "finalize"
                        ? "Confirm that everything looks good. The job will be marked Completed and the worker notified."
                        : role === "admin"
                          ? "Confirm that the deliverables, checklist, and time logs look good. The job will be sent to super admin for final completion."
                          : "Confirm that everything looks good. The job will be marked Completed and the worker notified."}
                  </p>
                  <div className="space-y-2 mb-5 text-xs">
                    <div className="flex items-center gap-2 text-gray-700"><CheckCircle2 size={14} className="text-emerald-500" /> Checklist reviewed ({checklist.filter((c) => c.status === "completed").length}/{checklist.length} done)</div>
                    <div className="flex items-center gap-2 text-gray-700"><CheckCircle2 size={14} className="text-emerald-500" /> {attachments.filter((a) => isCompletedAttachment(a)).length} completed file(s) submitted</div>
                    <div className="flex items-center gap-2 text-gray-700"><CheckCircle2 size={14} className="text-emerald-500" /> Time logs verified</div>
                  </div>
                  <div className="mb-5">
                    <ReviewCompletionForm
                      comment={approveComment}
                      onCommentChange={setApproveComment}
                      photos={approvePhotos}
                      onPhotosChange={setApprovePhotos}
                      disabled={approveSubmitting}
                      labels={{
                        comment:
                          role === "supervisor"
                            ? "Supervisor review comment"
                            : role === "admin"
                              ? "Admin review comment"
                              : "Completion comment",
                        commentPlaceholder:
                          role === "supervisor"
                            ? "Summarize your review, quality notes, or instructions for admin…"
                            : role === "admin"
                              ? approveMode === "finalize"
                                ? "Summarize your final check, quality notes, or handover details…"
                                : "Summarize your check and any notes for super admin…"
                              : "Summarize your final check, quality notes, or handover details…",
                        photos:
                          role === "supervisor"
                            ? "Review photos (optional)"
                            : role === "admin"
                              ? "Review photos (optional)"
                              : "Completion photos (optional)",
                      }}
                    />
                  </div>
                  <div className="flex gap-2">
                    <button onClick={() => setApproveOpen(false)} disabled={approveSubmitting} className="flex-1 py-2.5 bg-gray-100 text-gray-700 rounded-xl text-sm font-semibold hover:bg-gray-200 disabled:opacity-50">Cancel</button>
                    <button
                      disabled={approveSubmitting}
                      onClick={async () => {
                        if (!job?.id) return;
                        setApproveSubmitting(true);
                        setApproveProgress(null);
                        try {
                          const action =
                            role === "supervisor" ||
                            ((role === "admin" || role === "super-admin") &&
                              approveMode === "escalate" &&
                              (job?.status === "awaiting_supervisor" || job?.status === "in_progress"))
                              ? "supervisor_approve"
                              : role === "admin" && approveMode === "finalize"
                                ? "admin_finalize"
                                : role === "super-admin" && approveMode === "finalize"
                                  ? "admin_finalize"
                                  : "admin_complete";
                          await submitJobReviewWithPhotos({
                            jobId: job.id,
                            action,
                            comment: approveComment,
                            photos: approvePhotos,
                            onProgress: setApproveProgress,
                          });
                          await Promise.all([
                            qc.invalidateQueries({ queryKey: getGetJobQueryKey(job.id) }),
                            qc.invalidateQueries({ queryKey: getListJobsQueryKey() }),
                            loadReworks(),
                          ]);
                          setNotesRefreshKey((k) => k + 1);
                          setJobApproved(true);
                          setTimeout(() => {
                            setApproveOpen(false);
                            setJobApproved(false);
                            setApprovePhotos([]);
                            setApproveProgress(null);
                          }, 1400);
                        } catch (err) {
                          const msg = err instanceof Error ? err.message : "Failed to approve job";
                          window.alert(msg);
                        } finally {
                          setApproveSubmitting(false);
                          setApproveProgress(null);
                        }
                      }}
                      className="flex-1 py-2.5 bg-emerald-600 text-white rounded-xl text-sm font-semibold hover:bg-emerald-700 flex items-center justify-center gap-2 disabled:opacity-50"
                    >
                      {approveSubmitting ? (
                        <>
                          <Loader2 size={14} className="animate-spin" /> {approveProgress ?? "Submitting…"}
                        </>
                      ) : (
                        <>
                          <CheckCircle2 size={14} />{" "}
                          {role === "supervisor"
                            ? "Approve"
                            : role === "admin"
                              ? approveMode === "finalize"
                                ? "Complete Job"
                                : "Send to Super Admin"
                              : "Complete Job"}
                        </>
                      )}
                    </button>
                  </div>
                </>
              )}
            </motion.div>
          </motion.div>
        )}
        {submitReviewOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm flex items-center justify-center p-4"
            onClick={() => !submitReviewSubmitting && setSubmitReviewOpen(false)}
          >
            <motion.div
              initial={{ scale: 0.9, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.9, opacity: 0 }}
              onClick={(e) => e.stopPropagation()}
              className="bg-white rounded-2xl w-full max-w-lg p-6 shadow-2xl max-h-[90vh] overflow-y-auto"
            >
              <div className="flex items-center justify-between mb-4">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-primary text-white flex items-center justify-center">
                    <Send size={18} />
                  </div>
                  <h3 className="text-lg font-bold text-gray-900">Submit for Review</h3>
                </div>
                <button
                  type="button"
                  onClick={() => !submitReviewSubmitting && setSubmitReviewOpen(false)}
                  className="text-gray-400 hover:text-gray-600"
                >
                  <X size={18} />
                </button>
              </div>
              {submitReviewDone ? (
                <div className="py-6 text-center">
                  <div className="w-14 h-14 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center mx-auto mb-3">
                    <CheckCircle2 size={28} />
                  </div>
                  <div className="text-base font-bold text-gray-900">
                    {hasJobSupervisor ? "Submitted for supervisor review" : "Submitted for admin review"}
                  </div>
                  <div className="text-xs text-gray-500 mt-1">
                    {hasJobSupervisor
                      ? "Your supervisor and admins have been notified."
                      : "Admins have been notified."}
                  </div>
                </div>
              ) : (
                <>
                  <p className="text-sm text-gray-600 mb-4">
                    {hasJobSupervisor
                      ? "All checklist items are done. Add a note about the work, then send this job to your supervisor."
                      : "All checklist items are done. Add a note about the work, then send this job to admin review."}
                  </p>
                  <ReviewCompletionForm
                    comment={submitReviewComment}
                    onCommentChange={setSubmitReviewComment}
                    photos={submitReviewPhotos}
                    onPhotosChange={setSubmitReviewPhotos}
                    disabled={submitReviewSubmitting}
                    commentFocusClass="focus:border-primary"
                    labels={{
                      comment: "Submission comment",
                      commentPlaceholder: hasJobSupervisor
                        ? "What was completed, anything to highlight, or questions for your supervisor…"
                        : "What was completed, anything to highlight, or notes for admin review…",
                      photos: "Photos of completed work (optional)",
                    }}
                  />
                  <div className="flex gap-2 mt-5">
                    <button
                      type="button"
                      disabled={submitReviewSubmitting}
                      onClick={() => setSubmitReviewOpen(false)}
                      className="flex-1 py-2.5 bg-gray-100 text-gray-700 rounded-xl text-sm font-semibold hover:bg-gray-200 disabled:opacity-50"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={submitReviewSubmitting}
                      onClick={() => void submitJobForReview(submitReviewComment, submitReviewPhotos)}
                      className="flex-1 py-2.5 bg-primary text-white rounded-xl text-sm font-semibold hover:bg-primary/90 flex items-center justify-center gap-2 disabled:opacity-50"
                    >
                      {submitReviewSubmitting ? (
                        <>
                          <Loader2 size={14} className="animate-spin" /> {submitReviewProgress ?? "Submitting…"}
                        </>
                      ) : (
                        <>
                          <Send size={14} /> Submit for Review
                        </>
                      )}
                    </button>
                  </div>
                </>
              )}
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
      <Dialog
        open={taskDialogOpen}
        onOpenChange={(open) => {
          if (open) setTaskDialogOpen(true);
          else resolveTaskDialog(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Start timer</DialogTitle>
            <DialogDescription>
              Enter the task you are starting.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <input
              value={taskDialogValue}
              onChange={(e) => {
                setTaskDialogValue(e.target.value);
                setTaskDialogError(null);
              }}
              placeholder="e.g. Checklist + photos"
              className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-primary"
              autoFocus
            />
            {taskDialogError && (
              <div className="text-xs text-red-600">{taskDialogError}</div>
            )}
          </div>
          <DialogFooter>
            <button
              type="button"
              className="rounded-lg border border-gray-200 bg-white px-4 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50"
              onClick={() => resolveTaskDialog(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-white hover:bg-primary/90"
              onClick={() => {
                const t = taskDialogValue.trim();
                if (!t) {
                  setTaskDialogError("Task is required");
                  return;
                }
                resolveTaskDialog(t);
              }}
            >
              Start
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {previewAttachment && job?.id && (
        <AttachmentPreviewDialog
          open={!!previewAttachment}
          onOpenChange={(open) => !open && setPreviewAttachment(null)}
          fileName={previewAttachment.fileName}
          fileType={previewAttachment.fileType}
          previewUrl={attachmentViewUrl(previewAttachment.id, false)}
          onDownload={() => downloadAttachment(previewAttachment)}
        />
      )}
      {uploadProgress.batch && (
        <UploadProgressPanel
          batch={uploadProgress.batch}
          onDismiss={uploadProgress.dismiss}
          onToggleCollapsed={uploadProgress.toggleCollapsed}
        />
      )}
      <PutJobOnHoldDialog
        open={holdDialogOpen}
        onOpenChange={setHoldDialogOpen}
        jobLabel={job?.number ? `${job.number} · ${job.title}` : job?.title}
        submitting={holdSubmitting}
        onConfirm={putJobOnHold}
      />
      {canAddMissingTime ? (
      <AddMissingTimeDialog
        open={missingTimeOpen}
        onOpenChange={setMissingTimeOpen}
        jobLabel={job?.number ? `${job.number} · ${job.title}` : job?.title}
        people={missingTimePeople}
        defaultUserId={job?.assignee?.id}
        submitting={missingTimeSaving}
        onConfirm={async ({ userId, hours, minutes, task }) => {
          if (!job?.id) return;
          setMissingTimeSaving(true);
          try {
            const res = await fetch(`/api/jobs/${job.id}/missing-time`, {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ userId, hours, minutes, task }),
            });
            const data = (await res.json().catch(() => null)) as { error?: string } | null;
            if (!res.ok) {
              throw new Error(data?.error || "Failed to add missing time");
            }
            await qc.invalidateQueries({ queryKey: getGetTimeLogsQueryKey() });
            setMissingTimeOpen(false);
          } catch (err) {
            window.alert(err instanceof Error ? err.message : "Failed to add missing time");
          } finally {
            setMissingTimeSaving(false);
          }
        }}
      />
      ) : null}
    </DashboardLayout>
  );
}
