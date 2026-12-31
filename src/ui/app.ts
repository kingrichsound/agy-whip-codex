import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { DIFF_TRUNCATION_PREFIX, fileStatusClass, LIVE_DIFF_HEADER, renderDiff } from "./diff.ts";
import { nextDiffState, type DiffState } from "./diff-state.ts";
import {
  batchMessage, batchSummary, cancelBatch, cleanupControls, cleanupSelection, historySnapshotAction,
  receiveBatch, resetBatch, startBatch,
  type BatchResult, type BatchState, type HistoryCounts,
} from "./cleanup-state.ts";
import { escapeHtml } from "./html.ts";
import { setRichText } from "./markdown.ts";

declare const __APP_VERSION__: string;

type DragonSpeakLevel = "L0" | "L1" | "L2" | "L3";

interface Settings {
  model: string;
  reasoningEffort: string;
  serviceTier?: string;
  sandbox: string;
  approvalPolicy: string;
  maxWaitSeconds: number;
  dragonSpeakLevel: DragonSpeakLevel;
  renderMarkdown: boolean;
  cacheKeepAlive: boolean;
  revision?: number;
}

type DragonSpeakSettings = Pick<Settings, "dragonSpeakLevel" | "revision">;

interface DragonContextAck {
  stale: boolean;
  level: DragonSpeakLevel;
  revision: number;
  contextText?: string;
}

interface ModelServiceTier {
  id: string;
  name: string;
  description?: string;
}

interface ModelPreset {
  id: string;
  displayName: string;
  efforts: string[];
  serviceTiers?: ModelServiceTier[];
  defaultServiceTier?: string | null;
}

interface JobEvent {
  ts: string;
  type: string;
  text: string;
}

interface JobPrompt {
  whipCount: number;
  text: string;
  ts: string;
}

interface ChangedFile {
  status: string;
  path: string;
  fileUri?: string;
}

type JobStatus = "running" | "completed" | "failed" | "aborted";

interface JobResponse extends JobPrompt {
  status?: JobStatus;
  error?: string;
}

interface RenderedTurns {
  turns: JobResponse[];
  markdown: boolean;
}

interface JobWorkspace {
  kind: "direct" | "preparing" | "worktree" | "cleaned" | "unavailable";
  label?: string;
  shortPath?: string;
  copyPath?: string;
}

interface JobSummary {
  jobId: string;
  sessionId?: string;
  agentName: string;
  worktreePath?: string;
  workspace?: JobWorkspace;
  canDelete?: boolean;
  threadId?: string;
  title: string;
  cwd?: string;
  status: JobStatus;
  whipCount: number;
  model: string;
  reasoningEffort: string;
  serviceTier?: string;
  turnServiceTier?: string;
  resolvedServiceTier?: string;
  sandbox: string;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  error?: string;
  eventCount: number;
  lastEventText?: string;
}

interface JobDetail extends JobSummary {
  canCleanupWorktree?: boolean;
  cleanupBusy?: boolean;
  events: JobEvent[];
  prompts?: JobPrompt[];
  responses?: JobResponse[];
  diffStat?: string;
  diffText?: string;
  changedFiles?: ChangedFile[];
  isLiveWorktreeDiff?: boolean;
  persistedDiffVersion?: string;
}

interface CleanupResult {
  ok: boolean;
  jobId: string;
  code: string;
  message: string;
  requiresForce: boolean;
  whipCount?: number;
  confirmation?: string;
  directoryMissing?: boolean;
}

type CleanupState =
  | { phase: "idle" }
  | { phase: "checking" | "forcing"; jobId: string; whipCount: number }
  | { phase: "confirm"; jobId: string; whipCount: number; confirmation: string };

type BoardMessageType = "note" | "contract" | "question" | "blocker" | "handoff" | "review";

interface BoardData {
  sessionId: string;
  seq: number;
  pins: Array<{ key: string; title: string; content: string; updatedBy: string }>;
  messages: Array<{ id: string; from: string; to: string; type: BoardMessageType; body: string; ts: string }>;
}

interface SessionSummary {
  sessionId: string;
  label: string;
  jobCount: number;
  pinCount: number;
  messageCount: number;
}

interface QuotaWindow {
  remainingPercent: number;
  usedPercent?: number;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
  resetPassed: boolean;
}

interface UpdateView {
  status: "unknown" | "disabled" | "update_available" | "ahead" | "up_to_date";
  latestVersion: string | null;
  availableUpdate: { version: string; releaseUrl: string } | null;
}

interface Snapshot {
  version?: string;
  configServiceTier?: string | null;
  quota?: {
    status: "unknown" | "available" | "stale" | "unsupported";
    primary?: QuotaWindow | null;
    secondary?: QuotaWindow | null;
  };
  update?: UpdateView;
  engine: {
    state: "idle" | "starting" | "ready" | "error";
    pid?: number;
    userAgent?: string;
    runningJobs: number;
    lastError?: string;
  };
  activeSessionId?: string;
  scope?: "session" | "all";
  counts?: {
    session: number;
    all: number;
  };
  history?: HistoryCounts;
  models?: ModelPreset[];
  settings: Settings;
  dragonSpeakContextText?: string;
  jobs: JobSummary[];
  sessions: SessionSummary[];
  selectedJob?: JobDetail | null;
  board: BoardData | null;
  boardAgentNames: string[];
}

const DEFAULT_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];
const ALL_EFFORTS = ["none", "minimal", ...DEFAULT_EFFORTS, "persistent"];
const FALLBACK_SERVICE_TIERS: ModelServiceTier[] = [
  { id: "priority", name: "Fast", description: "2x speed, increased usage" },
  { id: "ultrafast", name: "Ultrafast", description: "The fastest available responses for latency-sensitive work." },
];
const ALLOWED_STATUS_CLASS = new Set<JobStatus>(["running", "completed", "failed", "aborted"]);
const BOARD_TYPES = new Set<BoardMessageType>(["note", "contract", "question", "blocker", "handoff", "review"]);
const UNBOUND_JOBS_NOTICE = "当前面板尚未绑定到具体会话。可在上方下拉框选择会话，或在对话中派发新任务后自动绑定。";
const UNBOUND_BOARD_NOTICE = "可在上方下拉框选择会话，查看或留言到该会话的独立黑板。也可在对话中让代理派发任务或刷新监工来绑定。";

const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.0.0";
const app = new App({ name: "codex-overseer-monitor", version: APP_VERSION }, {});

let currentHostTheme: "light" | "dark" | null = null;
const appliedHostStyleKeys = new Set<string>();

function clearHostStyleVariables() {
  for (const key of appliedHostStyleKeys) {
    document.documentElement.style.removeProperty(key);
  }
  appliedHostStyleKeys.clear();
}

function applyHostTheme(ctx?: {
  theme?: "light" | "dark";
  styles?: { variables?: Record<string, string | undefined> };
} | null) {
  const nextTheme = ctx?.theme === "light" || ctx?.theme === "dark" ? ctx.theme : null;
  if (nextTheme) {
    if (nextTheme !== currentHostTheme) {
      clearHostStyleVariables();
    }
    currentHostTheme = nextTheme;
    applyDocumentTheme(nextTheme);
  }
  const vars = ctx?.styles?.variables;
  if (vars && typeof vars === "object") {
    applyHostStyleVariables(vars);
    for (const [key, value] of Object.entries(vars)) {
      if (value !== undefined) appliedHostStyleKeys.add(key);
    }
  }
}

let currentSnapshot: Snapshot | null = null;
let boundSessionId: string | null = null;
let hostSessionId: string | null = null;
let hostSessionChangeCount = 0;
let requestedSessionId: string | null = null;
let sessionDirectory: SessionSummary[] = [];
let renderedSessionOptions = "";
let viewScope: "session" | "all" = "session";
let selectedJobId: string | null = null;
let renderedJobId: string | null = null;
let renderedJobWhipCount: number | null = null;
let renderedWorkspace: JobWorkspace | undefined;
type DetailTab = "events" | "response" | "diff" | "prompts";
let activeTab: DetailTab = "events";
let renderedPrompts: RenderedTurns | null = null;
let renderedResponses: RenderedTurns | null = null;
let renderedDiff: { prefix: string; text?: string; stat?: string } | null = null;
let diffState: DiffState | null = null;
let renderedBoardSignature: string | null = null;
let promptScrollTop = 0;
let responseScrollTop = 0;
let diffScrollTop = 0;
let diffScrollLeft = 0;
let settingsCollapsed = false;
let settingsRevision = 0;
let savedRevision = 0;
let confirmedSettingsRevision = -1;
let confirmedMarkdownRevision = -1;
let confirmedMarkdown = true;
let markdownMutationInFlight: boolean | null = null;
let confirmedKeepAliveRevision = -1;
let confirmedKeepAlive = false;
let keepAliveMutationInFlight: boolean | null = null;
let dragonMutationInFlight: DragonSpeakLevel | null = null;
let attachedPillLevel: DragonSpeakLevel | null = null;
let viewSeq = 0;
let fetchingSeq = 0;
let historyPendingSince: number | null = viewSeq;
let pendingMutations = 0;
let pendingDetailRefresh = false;
let clearingHistory = false;
let sendingWhip = false;
let cleanupState: CleanupState = { phase: "idle" };
let cleanupSeq = 0;
const pendingCleanupJobs = new Set<string>();
let batchState = resetBatch(viewScope, boundSessionId);
let batchTimer: number | null = null;
let reviewJobId: string | null = null;
let pollTimer: number | null = null;
let canSendMessage = false;
let canUpdateModelContext = false;
let initialized = false;
let activeView: "jobs" | "board" = "jobs";
let boardMutation: symbol | null = null;
const whipDraftByJob = new Map<string, string>();
const buttonMarkup = new WeakMap<HTMLElement, string>();

let configServiceTier: string | null = null;
const DEFAULT_MODELS: ModelPreset[] = [
  { id: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", efforts: [...DEFAULT_EFFORTS, "persistent"], serviceTiers: FALLBACK_SERVICE_TIERS },
  { id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", efforts: DEFAULT_EFFORTS, serviceTiers: FALLBACK_SERVICE_TIERS },
  { id: "gpt-6.2-astra", displayName: "GPT-6.2-Astra", efforts: DEFAULT_EFFORTS, serviceTiers: FALLBACK_SERVICE_TIERS },
  { id: "gpt-6.1-sol", displayName: "GPT-6.1-Sol", efforts: DEFAULT_EFFORTS, serviceTiers: FALLBACK_SERVICE_TIERS },
  {
    id: "gpt-5.6-sol",
    displayName: "GPT-5.6-Sol",
    efforts: DEFAULT_EFFORTS,
    serviceTiers: [{ id: "priority", name: "Fast", description: "1.5x speed, increased usage" }],
  },
];

let modelPresets = DEFAULT_MODELS;

const el = {
  engineDot: document.getElementById("engine-dot")!,
  engineText: document.getElementById("engine-text")!,
  engineError: document.getElementById("engine-error")!,
  btnRefresh: document.getElementById("btn-refresh") as HTMLButtonElement,
  btnEngine: document.getElementById("btn-engine") as HTMLButtonElement,
  quotaStrip: document.getElementById("quota-strip") as HTMLButtonElement,
  versionText: document.getElementById("version-text")!,
  btnUpdateOpen: document.getElementById("btn-update-open") as HTMLButtonElement,
  btnUpdateDismiss: document.getElementById("btn-update-dismiss") as HTMLButtonElement,
  updateLink: document.getElementById("update-link") as HTMLInputElement,
  viewJobs: document.getElementById("view-jobs") as HTMLButtonElement,
  viewBoard: document.getElementById("view-board") as HTMLButtonElement,
  sessionSelect: document.getElementById("session-select") as HTMLSelectElement,
  jobsView: document.getElementById("jobs-view")!,
  boardView: document.getElementById("board-view")!,
  boardUnbound: document.getElementById("board-unbound")!,
  boardBound: document.getElementById("board-bound")!,
  boardPins: document.getElementById("board-pins")!,
  boardPinsHeading: document.getElementById("board-pins-heading")!,
  boardMessages: document.getElementById("board-messages")!,
  boardComposer: document.getElementById("board-composer") as HTMLFormElement,
  boardBody: document.getElementById("board-body") as HTMLTextAreaElement,
  boardTarget: document.getElementById("board-target") as HTMLSelectElement,
  boardType: document.getElementById("board-type") as HTMLSelectElement,
  boardClear: document.getElementById("btn-board-clear") as HTMLButtonElement,
  boardConfirmRow: document.getElementById("board-confirm")!,
  boardCancel: document.getElementById("btn-board-cancel") as HTMLButtonElement,
  boardConfirm: document.getElementById("btn-board-confirm") as HTMLButtonElement,
  boardToast: document.getElementById("board-toast")!,
  markdownStatus: document.getElementById("markdown-status")!,
  settingsToggle: document.getElementById("settings-toggle") as HTMLButtonElement,
  settingsSummary: document.getElementById("settings-summary")!,
  settingsBody: document.getElementById("settings-body")!,
  inputModel: document.getElementById("input-model") as HTMLInputElement,
  modelChips: document.getElementById("model-chips")!,
  effortSeg: document.getElementById("effort-seg")!,
  serviceTierHint: document.getElementById("service-tier-hint")!,
  serviceTierSeg: document.getElementById("service-tier-seg")!,
  sandboxSeg: document.getElementById("sandbox-seg")!,
  btnSaveSettings: document.getElementById("btn-save-settings") as HTMLButtonElement,
  saveToast: document.getElementById("save-toast")!,
  dragonSeg: document.getElementById("dragon-seg")!,
  dragonStatus: document.getElementById("dragon-status")!,
  scopePills: document.getElementById("scope-pills")!,
  btnClearHistory: document.getElementById("btn-clear-history") as HTMLButtonElement,
  clearHistoryHint: document.getElementById("clear-history-hint")!,
  btnCleanupWorktrees: document.getElementById("btn-cleanup-worktrees") as HTMLButtonElement,
  batchProgress: document.getElementById("batch-progress")!,
  batchStatus: document.getElementById("batch-status")!,
  btnBatchCancel: document.getElementById("btn-batch-cancel") as HTMLButtonElement,
  batchResult: document.getElementById("batch-result")!,
  batchHeading: document.getElementById("batch-heading")!,
  batchSummary: document.getElementById("batch-summary")!,
  batchItems: document.getElementById("batch-items")!,
  btnBatchClose: document.getElementById("btn-batch-close") as HTMLButtonElement,
  jobsList: document.getElementById("jobs-list")!,
  detailCard: document.getElementById("detail-card")!,
  detailTitle: document.getElementById("detail-title")!,
  detailMeta: document.getElementById("detail-meta")!,
  detailWorkspace: document.getElementById("detail-workspace") as HTMLButtonElement,
  workspaceMode: document.getElementById("workspace-mode")!,
  workspacePath: document.getElementById("workspace-path")!,
  detailThread: document.getElementById("detail-thread")!,
  btnRefreshDiff: document.getElementById("btn-refresh-diff") as HTMLButtonElement,
  detailMarkdown: document.getElementById("detail-markdown")!,
  tabEvents: document.getElementById("tab-events")!,
  tabResponse: document.getElementById("tab-response")!,
  tabPrompts: document.getElementById("tab-prompts")!,
  tabDiff: document.getElementById("tab-diff")!,
  diffFiles: document.getElementById("diff-files")!,
  diffNotice: document.getElementById("diff-notice")!,
  diffContent: document.getElementById("diff-content")!,
  btnAbortJob: document.getElementById("btn-abort-job") as HTMLButtonElement,
  btnDeleteJob: document.getElementById("btn-delete-job") as HTMLButtonElement,
  btnCleanupWorktree: document.getElementById("btn-cleanup-worktree") as HTMLButtonElement,
  cleanupConfirmRow: document.getElementById("cleanup-confirm")!,
  cleanupWarning: document.getElementById("cleanup-warning")!,
  cleanupCancel: document.getElementById("btn-cleanup-cancel") as HTMLButtonElement,
  cleanupConfirm: document.getElementById("btn-cleanup-confirm") as HTMLButtonElement,
  whipBox: document.getElementById("whip-box")!,
  whipNote: document.getElementById("whip-note") as HTMLTextAreaElement,
  whipToast: document.getElementById("whip-toast")!,
  btnSendWhip: document.getElementById("btn-send-whip") as HTMLButtonElement,
};

let draftSettings: Settings = {
  model: "gpt-6.2-sol",
  reasoningEffort: "high",
  serviceTier: "",
  sandbox: "workspace-write",
  approvalPolicy: "never",
  maxWaitSeconds: 25,
  dragonSpeakLevel: "L0",
  renderMarkdown: true,
  cacheKeepAlive: false,
};
const dragonButtons = el.dragonSeg.querySelectorAll<HTMLButtonElement>("button");
const keepAliveButtons = document.querySelectorAll<HTMLButtonElement>("button[data-keep-alive]");
const markdownButtons = document.querySelectorAll<HTMLButtonElement>("button[data-markdown]");

function isSettingsDirty(): boolean {
  return settingsRevision !== savedRevision;
}

function fmtDuration(startIso: string, endIso?: string): string {
  const s = Date.parse(startIso);
  const e = endIso ? Date.parse(endIso) : Date.now();
  if (Number.isNaN(s) || Number.isNaN(e)) return "";
  const sec = Math.max(0, Math.round((e - s) / 1000));
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m${sec % 60}s`;
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toTimeString().slice(0, 8);
}

function safeStatus(status: string): JobStatus {
  return ALLOWED_STATUS_CLASS.has(status as JobStatus) ? (status as JobStatus) : "failed";
}

function statusLabel(status: JobStatus): string {
  switch (status) {
    case "running":
      return "施工中";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "aborted":
      return "已中止";
  }
}

const toastTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

function showToast(node: HTMLElement, msg: string, isErr = false) {
  clearTimeout(toastTimers.get(node));
  toastTimers.delete(node);
  node.textContent = msg;
  node.classList.toggle("err", isErr);
  if (msg) {
    toastTimers.set(node, setTimeout(() => {
      toastTimers.delete(node);
      if (node.textContent === msg) node.textContent = "";
    }, 3200));
  }
}

function normalizeServiceTier(value?: string): string {
  if (typeof value !== "string") return "";
  const cleaned = value.trim().toLowerCase();
  if (cleaned === "standard") return "default";
  return !cleaned || cleaned === "auto" || cleaned === "inherit" ? "" : cleaned;
}

function isSameServiceTier(a?: string, b?: string): boolean {
  const normA = normalizeServiceTier(a);
  const normB = normalizeServiceTier(b);
  if (!normA || !normB) return normA === normB;
  const canon = (tier: string) => (tier === "fast" ? "priority" : tier);
  return canon(normA) === canon(normB);
}

function getModelServiceTiers(modelId: string): ModelServiceTier[] {
  const preset = modelPresets.find((m) => m.id === modelId);
  if (preset && Array.isArray(preset.serviceTiers)) return preset.serviceTiers;
  return FALLBACK_SERVICE_TIERS;
}

function canonicalizeDraftServiceTier(tier: string | undefined, modelId: string): string {
  const norm = normalizeServiceTier(tier);
  if (!norm || norm === "default") return norm;
  const matched = getModelServiceTiers(modelId).find((item) => item.id === norm || isSameServiceTier(item.id, norm));
  return matched ? matched.id : norm;
}

function serviceTierLabel(tier?: string, modelId?: string): string {
  const norm = normalizeServiceTier(tier);
  if (!norm) return "跟随配置";
  if (norm === "default") return "标准";
  const preset = modelId ? modelPresets.find((m) => m.id === modelId) : undefined;
  const matched = preset?.serviceTiers?.find((item) => item.id === norm || isSameServiceTier(item.id, norm));
  if (matched?.name) return matched.name;
  if (norm === "priority" || norm === "fast") return "Fast";
  if (norm === "ultrafast") return "Ultrafast";
  if (norm === "flex") return "Flex";
  return norm;
}

function setDraftModel(model: string, { resetUnsupportedTier = true } = {}) {
  draftSettings.model = model;
  const preset = modelPresets.find((m) => m.id === model);
  const supported = preset?.efforts;
  if (supported?.length && !supported.includes(draftSettings.reasoningEffort)) {
    draftSettings.reasoningEffort = supported.includes("high") ? "high" : supported[0];
  }
  const currentTier = normalizeServiceTier(draftSettings.serviceTier);
  if (currentTier && currentTier !== "default" && preset && Array.isArray(preset.serviceTiers)) {
    const matched = preset.serviceTiers.find((item) => item.id === currentTier || isSameServiceTier(item.id, currentTier));
    if (matched) draftSettings.serviceTier = matched.id;
    else if (resetUnsupportedTier) draftSettings.serviceTier = "";
  }
}

function setButtonList(node: HTMLElement, html: string, key: string): boolean {
  if (buttonMarkup.get(node) === html) return false;
  const focused = document.activeElement;
  const focusKey = focused && node.contains(focused) ? focused.getAttribute(key) : null;
  node.innerHTML = html;
  buttonMarkup.set(node, html);
  if (focusKey !== null) {
    Array.from(node.querySelectorAll<HTMLButtonElement>(`button[${key}]`))
      .find((button) => button.getAttribute(key) === focusKey)?.focus({ preventScroll: true });
  }
  return true;
}

function renderEffortButtons() {
  const known = modelPresets.find((m) => m.id === draftSettings.model)?.efforts;
  const supported = known?.length ? known : [...new Set([...ALL_EFFORTS, draftSettings.reasoningEffort])];
  const html = supported
    .map(
      (ef) =>
        `<button type="button" data-effort="${escapeHtml(ef)}" class="${ef === draftSettings.reasoningEffort ? "active" : ""}" aria-pressed="${ef === draftSettings.reasoningEffort}">${escapeHtml(ef)}</button>`
    )
    .join("");
  if (!setButtonList(el.effortSeg, html, "data-effort")) return;
  el.effortSeg.querySelectorAll<HTMLButtonElement>("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      draftSettings.reasoningEffort = btn.dataset.effort || "high";
      settingsRevision += 1;
      syncSettingsUi();
    });
  });
}

function renderModelChips() {
  const html = modelPresets
    .map(
      (m) =>
        `<button type="button" class="chip ${m.id === draftSettings.model ? "active" : ""}" data-model="${escapeHtml(m.id)}" aria-pressed="${m.id === draftSettings.model}">${escapeHtml(m.id)}</button>`
    )
    .join("");
  if (!setButtonList(el.modelChips, html, "data-model")) return;
  el.modelChips.querySelectorAll<HTMLButtonElement>(".chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      setDraftModel(chip.dataset.model || "gpt-6.2-sol");
      settingsRevision += 1;
      syncSettingsUi();
    });
  });
}

function resolvedConfigServiceTierLabel(modelId: string): string | null {
  if (configServiceTier === null) return null;
  return configServiceTier ? serviceTierLabel(configServiceTier, modelId) : "标准";
}

function followConfigTierOption(modelId: string): ModelServiceTier {
  const label = resolvedConfigServiceTierLabel(modelId);
  if (label) {
    return {
      id: "",
      name: "跟随配置",
      description: `继承 config.toml（当前：${label}）`,
    };
  }
  return { id: "", name: "跟随配置", description: "继承 config.toml" };
}

function syncServiceTierHint(modelId: string) {
  const label = resolvedConfigServiceTierLabel(modelId);
  if (label) {
    el.serviceTierHint.textContent = `config.toml: ${label}`;
    el.serviceTierHint.title = configServiceTier
      ? `~/.codex/config.toml · service_tier=${configServiceTier}`
      : "~/.codex/config.toml（未显式设置，按标准运行）";
    return;
  }
  el.serviceTierHint.textContent = "service_tier · 按模型动态适配";
  el.serviceTierHint.title = "";
}

function renderServiceTierButtons() {
  const currentTier = canonicalizeDraftServiceTier(draftSettings.serviceTier, draftSettings.model);
  syncServiceTierHint(draftSettings.model);
  const modelTiers = getModelServiceTiers(draftSettings.model);
  const options: ModelServiceTier[] = [
    followConfigTierOption(draftSettings.model),
    { id: "default", name: "标准", description: "1x speed, standard usage" },
  ];
  for (const tier of modelTiers) {
    const norm = normalizeServiceTier(tier.id);
    if (!norm || norm === "default") continue;
    if (options.some((item) => isSameServiceTier(item.id, norm))) continue;
    options.push({ ...tier, id: norm });
  }
  if (currentTier && currentTier !== "default" && !options.some((item) => isSameServiceTier(item.id, currentTier))) {
    options.push({
      id: currentTier,
      name: serviceTierLabel(currentTier, draftSettings.model),
      description: `service_tier=${currentTier}`,
    });
  }

  const focused = document.activeElement;
  const focusKey = focused && el.serviceTierSeg.contains(focused) ? focused.getAttribute("data-service-tier") : null;
  const pool = Array.from(el.serviceTierSeg.querySelectorAll<HTMLButtonElement>("button[data-service-tier]"));
  const nextButtons: HTMLButtonElement[] = [];

  for (const tier of options) {
    const active = isSameServiceTier(tier.id, currentTier);
    const title = tier.description || tier.name;
    let idx = pool.findIndex((btn) => (btn.dataset.serviceTier ?? "") === tier.id);
    if (idx === -1) idx = pool.findIndex((btn) => isSameServiceTier(btn.dataset.serviceTier ?? "", tier.id));
    let btn: HTMLButtonElement;
    if (idx >= 0) {
      btn = pool.splice(idx, 1)[0];
    } else {
      btn = document.createElement("button");
      btn.type = "button";
      btn.addEventListener("click", () => {
        const nextTier = btn.dataset.serviceTier ?? "";
        if (isSameServiceTier(nextTier, draftSettings.serviceTier)) return;
        draftSettings.serviceTier = nextTier;
        settingsRevision += 1;
        syncSettingsUi();
      });
    }
    btn.dataset.serviceTier = tier.id;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
    btn.title = title;
    btn.textContent = tier.name;
    nextButtons.push(btn);
  }

  for (const stale of pool) stale.remove();
  nextButtons.forEach((btn, index) => {
    const currentAtIndex = el.serviceTierSeg.children[index];
    if (currentAtIndex !== btn) {
      el.serviceTierSeg.insertBefore(btn, currentAtIndex ?? null);
    }
  });

  if (focusKey !== null && !el.serviceTierSeg.contains(document.activeElement)) {
    const target =
      nextButtons.find((btn) => isSameServiceTier(btn.dataset.serviceTier ?? "", focusKey)) ?? nextButtons[0];
    target?.focus({ preventScroll: true });
  }
}

function syncSettingsUi() {
  if (document.activeElement !== el.inputModel) {
    el.inputModel.value = draftSettings.model;
  }
  const currentTier = normalizeServiceTier(draftSettings.serviceTier);
  const configLabel = resolvedConfigServiceTierLabel(draftSettings.model);
  const tierSuffix = currentTier
    ? ` · ${serviceTierLabel(currentTier, draftSettings.model)}`
    : configLabel
      ? ` · 跟随(${configLabel})`
      : "";
  const summaryText = `${draftSettings.model} · ${draftSettings.reasoningEffort}${tierSuffix}`;
  el.settingsSummary.textContent = summaryText;
  el.settingsSummary.title = summaryText;
  renderModelChips();
  renderEffortButtons();
  renderServiceTierButtons();
  el.sandboxSeg.querySelectorAll<HTMLButtonElement>("button").forEach((b) => {
    const active = b.dataset.sandbox === draftSettings.sandbox;
    b.classList.toggle("active", active);
    b.setAttribute("aria-pressed", String(active));
  });
}

function parseDragonSpeakLevel(value: unknown): DragonSpeakLevel {
  return value === "L0" || value === "L1" || value === "L2" || value === "L3" ? value : "L0";
}

function applyDragonSpeakSettings(settings: DragonSpeakSettings) {
  const revision = settings.revision ?? 0;
  if (revision >= confirmedSettingsRevision) {
    confirmedSettingsRevision = revision;
    draftSettings.dragonSpeakLevel = parseDragonSpeakLevel(settings.dragonSpeakLevel);
  }
}

function syncDragonSpeakUi() {
  const level = dragonMutationInFlight ?? draftSettings.dragonSpeakLevel;
  for (const button of dragonButtons) {
    const active = button.dataset.dragonLevel === level;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
    button.setAttribute("aria-disabled", String(dragonMutationInFlight !== null));
  }
}

function applyKeepAliveSettings(settings: Settings) {
  const revision = settings.revision ?? 0;
  if (revision >= confirmedKeepAliveRevision) {
    confirmedKeepAliveRevision = revision;
    confirmedKeepAlive = settings.cacheKeepAlive === true;
  }
}

function syncKeepAliveUi() {
  const enabled = keepAliveMutationInFlight ?? confirmedKeepAlive;
  for (const button of keepAliveButtons) {
    const active = (button.dataset.keepAlive === "true") === enabled;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
    button.setAttribute("aria-disabled", String(keepAliveMutationInFlight !== null));
  }
}

function markdownEnabled(): boolean {
  return markdownMutationInFlight ?? confirmedMarkdown;
}

function applyMarkdownSettings(settings: Settings) {
  const revision = settings.revision ?? 0;
  if (revision >= confirmedMarkdownRevision) {
    confirmedMarkdownRevision = revision;
    confirmedMarkdown = settings.renderMarkdown !== false;
  }
}

function syncMarkdownUi() {
  const markdown = markdownEnabled();
  for (const button of markdownButtons) {
    const active = (button.dataset.markdown === "true") === markdown;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
    button.setAttribute("aria-disabled", String(markdownMutationInFlight !== null));
  }
}

function refreshMarkdownDisplay() {
  syncMarkdownUi();
  renderBoard(currentSnapshot);
  if (renderedPrompts) renderTurnList("prompts", renderedPrompts.turns);
  if (renderedResponses) renderTurnList("response", renderedResponses.turns);
}

function updateScopeUi(counts?: { session: number; all: number }) {
  el.scopePills.querySelectorAll<HTMLButtonElement>(".scope-btn").forEach((btn) => {
    const sc = btn.dataset.scope as "session" | "all";
    const active = sc === viewScope;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
    if (sc === "session") {
      btn.textContent = !boundSessionId ? "当前会话 (未绑定)" : counts ? `当前会话 (${counts.session})` : "当前会话";
    } else {
      btn.textContent = counts ? `全部历史 (${counts.all})` : "全部历史";
    }
  });
}

function renderSessionPicker() {
  const options = sessionDirectory.map(({ sessionId, label, jobCount, pinCount, messageCount }) => ({
    id: sessionId,
    text: `${label} · ${jobCount}任务 / ${pinCount + messageCount}黑板`,
  }));
  if (!boundSessionId) {
    options.unshift({ id: "", text: "选择会话（未绑定）..." });
  } else if (!options.some(({ id }) => id === boundSessionId)) {
    options.unshift({ id: boundSessionId, text: boundSessionId.slice(0, 12) });
  }
  const signature = JSON.stringify(options);
  if (renderedSessionOptions !== signature) {
    el.sessionSelect.replaceChildren(...options.map(({ id, text }) => {
      const option = new Option(text, id);
      option.disabled = id === "";
      return option;
    }));
    renderedSessionOptions = signature;
  }
  el.sessionSelect.value = boundSessionId ?? "";
}

function scopeArgs(): Record<string, string> {
  return {
    scope: viewScope,
    ...(boundSessionId ? { session_id: boundSessionId } : {}),
  };
}

function jobActionArgs(jobId: string): Record<string, string> {
  const unscopedHistoryJob = viewScope === "all" && !currentSnapshot?.selectedJob?.sessionId;
  return unscopedHistoryJob ? { scope: "all", job_id: jobId } : { ...scopeArgs(), job_id: jobId };
}

function canDeleteJob(job: JobSummary) {
  return job.canDelete ?? (job.status !== "running" && !job.worktreePath && job.workspace?.kind !== "worktree");
}

function historyCounts(): HistoryCounts {
  // 旧版快照没有全量统计时，才根据可见记录估算。
  return currentSnapshot?.history ?? (currentSnapshot?.jobs ?? []).reduce(
    (counts, job) => {
      if (job.status === "running") counts.running++;
      else if (canDeleteJob(job)) counts.clearable++;
      else counts.blockedByWorktree++;
      return counts;
    }, { clearable: 0, blockedByWorktree: 0, running: 0 });
}

function switchView(view: "jobs" | "board") {
  const switchedView = view !== activeView;
  if (switchedView) resetCleanup();
  if (switchedView && activeView === "jobs" && renderedJobId) {
    if (activeTab === "response") responseScrollTop = el.tabResponse.scrollTop;
    if (activeTab === "prompts") promptScrollTop = el.tabPrompts.scrollTop;
    if (activeTab === "diff") {
      diffScrollTop = el.diffContent.scrollTop;
      diffScrollLeft = el.diffContent.scrollLeft;
    }
  }
  activeView = view;
  el.jobsView.hidden = view !== "jobs";
  el.boardView.hidden = view !== "board";
  if (switchedView && view === "jobs") {
    if (activeTab === "response") el.tabResponse.scrollTop = responseScrollTop;
    if (activeTab === "prompts") el.tabPrompts.scrollTop = promptScrollTop;
    if (activeTab === "diff") el.diffContent.scrollTo(diffScrollLeft, diffScrollTop);
  }
  for (const [button, active] of [[el.viewJobs, view === "jobs"], [el.viewBoard, view === "board"]] as const) {
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  }
  const needsSnapshot = view === "board"
    ? Boolean(boundSessionId)
    : switchedView && (activeTab === "prompts" || activeTab === "response");
  if (needsSnapshot && initialized) {
    if (!pendingMutations) {
      void fetchSnapshot(false);
    } else if (view === "jobs") {
      pendingDetailRefresh = true;
    }
  }
}

function renderBoard(snap: Snapshot | null) {
  const board = boundSessionId && snap?.board?.sessionId === boundSessionId ? snap.board : null;
  el.viewBoard.textContent = board ? `协作黑板 (${board.messages.length})` : "协作黑板";
  el.boardUnbound.hidden = Boolean(board);
  el.boardBound.hidden = !board;
  if (!board) {
    el.boardUnbound.textContent = boundSessionId
      ? "正在加载当前会话的黑板…"
      : UNBOUND_BOARD_NOTICE;
    return;
  }

  const targets = [...new Set(["all", "overseer", ...(snap?.boardAgentNames ?? [])])];
  const selectedTarget = el.boardTarget.value;
  if (selectedTarget && !targets.includes(selectedTarget) && document.activeElement === el.boardTarget) {
    targets.push(selectedTarget);
  }
  const options = targets.map((target) => `<option value="${escapeHtml(target)}">@${escapeHtml(target)}</option>`).join("");
  if (buttonMarkup.get(el.boardTarget) !== options) {
    el.boardTarget.innerHTML = options;
    el.boardTarget.value = targets.includes(selectedTarget) ? selectedTarget : "all";
    buttonMarkup.set(el.boardTarget, options);
  }

  const markdown = markdownEnabled();
  const signature = JSON.stringify([board.sessionId, markdown, board.pins, board.messages]);
  if (signature === renderedBoardSignature) return;
  renderedBoardSignature = signature;

  const focusedUnpin = el.boardPins.contains(document.activeElement);
  setButtonList(el.boardPins, board.pins.map((pin) => `
    <article class="board-entry">
      <div class="board-entry-head">
        <strong>${escapeHtml(pin.title)}</strong>
        <code class="board-meta">${escapeHtml(pin.key)}</code>
        <span class="board-meta">· ${escapeHtml(pin.updatedBy)}</span>
        <button type="button" class="soft" data-pin-key="${escapeHtml(pin.key)}" aria-label="取消置顶 ${escapeHtml(pin.title)}">取消置顶</button>
      </div>
      <div class="board-text"></div>
    </article>`).join("") || '<p class="empty">暂无置顶契约</p>', "data-pin-key");
  if (focusedUnpin && !el.boardPins.contains(document.activeElement)) el.boardPinsHeading.focus({ preventScroll: true });
  el.boardPins.querySelectorAll<HTMLElement>(".board-text").forEach((node, index) => {
    setRichText(node, board.pins[index].content, markdown);
  });

  const messages = board.messages.map((message) => {
    const type = BOARD_TYPES.has(message.type) ? message.type : "note";
    const time = new Date(message.ts);
    return `<article class="board-entry">
      <div class="board-entry-head">
        <span class="badge board-role">${escapeHtml(message.from)}</span>
        <span class="board-meta">→ @${escapeHtml(message.to)}</span>
        <span class="badge board-type ${type}">${type}</span>
        <time class="board-meta" datetime="${escapeHtml(message.ts)}">${escapeHtml(time.toLocaleString())}</time>
      </div>
      <div class="board-text"></div>
    </article>`;
  }).join("") || '<p class="empty">暂无留言</p>';
  if (buttonMarkup.get(el.boardMessages) !== messages) {
    el.boardMessages.innerHTML = messages;
    buttonMarkup.set(el.boardMessages, messages);
  }
  el.boardMessages.querySelectorAll<HTMLElement>(".board-text").forEach((node, index) => {
    setRichText(node, board.messages[index].body, markdown);
  });
}

function quotaWindowLabel(minutes: QuotaWindow["windowDurationMins"], fallback: string) {
  if (!minutes) return fallback;
  if (minutes === 10_080) return "周";
  if (minutes < 60) return `${Math.round(minutes)}m`;
  return minutes < 1440 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`;
}

function renderQuota(quota?: Snapshot["quota"]) {
  const refreshHint = "点击刷新 Codex 剩余额度";
  const tooltip: string[] = [];
  const windows = [[quota?.primary, "短期"], [quota?.secondary, "长期"]] as const;
  const parts = windows.flatMap(([window, fallback]) => {
    if (!window || quota?.status === "unknown" || quota?.status === "unsupported") return [];
    const label = quotaWindowLabel(window.windowDurationMins, fallback);
    const { remainingPercent, usedPercent = 100 - remainingPercent, resetPassed, resetsAt } = window;
    const resetTime = resetsAt == null ? null : new Date(resetsAt * 1000);
    tooltip.push(`${label} 剩余 ${remainingPercent}% · 已用 ${usedPercent}%` +
      (resetTime ? ` · 本地重置时间 ${resetTime.toLocaleString()}` : "") +
      (resetPassed ? " · 已过重置时间，待刷新" : ""));
    if (resetPassed) return [`<span class="quota-window">${label} 待刷新</span>`];

    const tone = remainingPercent <= 5 ? " critical" : remainingPercent <= 20 ? " low" : "";
    const resetClock = tone === " critical" && resetTime ? ` · ${resetTime.toTimeString().slice(0, 5)}重置` : "";
    return [`<span class="quota-window${tone}">${label} ${remainingPercent}%${resetClock}<span class="quota-bar" aria-hidden="true"><span class="quota-fill" style="width:${remainingPercent}%"></span></span></span>`];
  });
  const html = parts.join("") || (quota?.status === "unsupported" ? "额度不可用" : "额度 --");
  if (buttonMarkup.get(el.quotaStrip) !== html) {
    el.quotaStrip.innerHTML = html;
    buttonMarkup.set(el.quotaStrip, html);
  }
  el.quotaStrip.title = [...tooltip, refreshHint].join("\n");
}

function versionLabel(version: string) {
  return version.startsWith("v") ? version : `v${version}`;
}

function renderUpdate(snap: Snapshot | null) {
  const current = versionLabel(snap?.version || APP_VERSION);
  const update = snap?.update;
  const available = update?.availableUpdate;
  const latest = update?.latestVersion ? versionLabel(update.latestVersion) : null;
  let title = `当前 ${current}`;
  if (update?.status === "ahead" && latest) title += ` · 领先公开版 ${latest}`;
  if (update?.status === "up_to_date") title += " · 已是最新";
  if (update?.status === "update_available" && !available && latest) title += ` · 已忽略 ${latest}`;
  if (update?.status === "disabled") title += " · 更新检查已关闭";
  if (update?.status === "unknown") title += " · 暂无更新信息";

  el.versionText.textContent = current;
  el.versionText.title = title;
  el.versionText.hidden = Boolean(available);
  el.btnUpdateOpen.hidden = el.btnUpdateDismiss.hidden = !available;
  if (available) {
    el.btnUpdateOpen.textContent = `↑ 新版 ${versionLabel(available.version)} ↗`;
    el.btnUpdateOpen.title = `${title} · 打开发布页面`;
  }
  if (el.updateLink.value !== available?.releaseUrl) {
    el.updateLink.hidden = true;
    el.updateLink.value = "";
  }
}

function workspaceBadge(workspace?: JobWorkspace) {
  if (!workspace?.label) return "";
  const { kind, label, copyPath, shortPath } = workspace;
  if (kind === "unavailable") return "";
  const prefix = {
    direct: "",
    worktree: "wt · ",
    preparing: "wt 准备中 · ",
    cleaned: "wt(已清理) · ",
  }[kind];
  const cssClass = kind === "direct" || kind === "cleaned" ? " badge-ws" : " badge-wt";
  return `<span class="badge meta${cssClass}" title="${escapeHtml(copyPath || shortPath || label)}">${prefix}${escapeHtml(label)}</span>`;
}

function renderDetailWorkspace(workspace?: JobWorkspace, switchedJob = false) {
  if (!switchedJob && renderedWorkspace?.kind === workspace?.kind &&
      renderedWorkspace?.shortPath === workspace?.shortPath && renderedWorkspace?.copyPath === workspace?.copyPath) return;
  renderedWorkspace = workspace;
  el.detailWorkspace.hidden = !workspace;
  if (!workspace) return;

  const mode = {
    direct: "工作区",
    worktree: "Worktree",
    preparing: "Worktree (准备中)",
    cleaned: "Worktree (已清理)",
    unavailable: "工作区不可用",
  }[workspace.kind];
  el.workspaceMode.textContent = workspace.shortPath ? `${mode} · ` : mode;
  el.workspacePath.textContent = workspace.shortPath || "";
  el.detailWorkspace.disabled = !workspace.copyPath;
  el.detailWorkspace.title = workspace.copyPath ? `${workspace.copyPath}\n点击复制路径` : "";
}

function renderSnapshot(snap: Snapshot, manualRefresh: boolean) {
  if (viewScope === "all" && boundSessionId && !snap.activeSessionId && snap.counts && currentSnapshot?.counts) {
    snap = {
      ...snap,
      counts: { ...snap.counts, session: currentSnapshot.counts.session },
      board: currentSnapshot.board,
      boardAgentNames: currentSnapshot.boardAgentNames,
    };
  }
  currentSnapshot = snap;
  renderQuota(snap.quota);
  renderUpdate(snap);
  applyMarkdownSettings(snap.settings);
  syncMarkdownUi();
  applyKeepAliveSettings(snap.settings);
  syncKeepAliveUi();
  sessionDirectory = snap.sessions;
  renderSessionPicker();
  renderBoard(snap);
  if (Array.isArray(snap.models) && snap.models.length > 0) {
    modelPresets = snap.models;
  }
  configServiceTier = snap.configServiceTier === undefined ? null : snap.configServiceTier;

  el.engineDot.className = "dot";
  if (snap.engine.runningJobs > 0) {
    el.engineDot.classList.add("busy");
    el.engineText.textContent = `施工中 · ${snap.engine.runningJobs}`;
  } else if (snap.engine.state === "starting") {
    el.engineDot.classList.add("busy");
    el.engineText.textContent = "刷新中";
  } else if (snap.engine.state === "error") {
    el.engineDot.classList.add("error");
    el.engineText.textContent = "异常";
  } else {
    if (snap.engine.state === "ready") el.engineDot.classList.add("ready");
    el.engineText.textContent = "待命";
  }

  if (snap.engine.lastError) {
    el.engineError.style.display = "block";
    el.engineError.textContent = snap.engine.lastError;
  } else {
    el.engineError.style.display = "none";
    el.engineError.textContent = "";
  }

  applyDragonSpeakSettings(snap.settings);
  if (!isSettingsDirty()) {
    draftSettings = {
      ...snap.settings,
      serviceTier: normalizeServiceTier(snap.settings.serviceTier),
      dragonSpeakLevel: draftSettings.dragonSpeakLevel,
    };
    syncSettingsUi();
  } else {
    renderModelChips();
    renderEffortButtons();
    renderServiceTierButtons();
  }
  syncDragonSpeakUi();

  updateScopeUi(snap.counts);

  const detail = snap.selectedJob;
  selectedJobId = cleanupSelection(selectedJobId, detail?.jobId, snap.jobs);
  const review = reviewJobId;
  reviewJobId = null;
  if (review && detail?.jobId !== review) showToast(el.markdownStatus, "待确认的任务已不可用，请刷新后检查", true);
  // 手动刷新可能先看到已清理的记录，在途请求仍要展示最终结果。
  if (cleanupState.phase !== "idle" && (!snap.jobs.length || !detail || detail.jobId !== selectedJobId ||
      detail.jobId !== cleanupState.jobId || detail.whipCount !== cleanupState.whipCount ||
      detail.status === "running" || (cleanupState.phase === "confirm" && !detail.canCleanupWorktree && !detail.cleanupBusy))) {
    const expired = cleanupState.phase === "confirm";
    resetCleanup();
    if (expired) showToast(el.markdownStatus, "任务已变化，清理确认已失效", true);
  }
  syncCleanupUi();

  if (snap.jobs.length === 0) {
    if (renderedJobId) resetDetailContent();
    renderedJobId = null;
    renderedJobWhipCount = null;
    const emptyMsg =
      viewScope === "session"
        ? boundSessionId
          ? "当前会话暂无派活记录。在对话里说「让 codex 做 xxx」即可派发，或切到「全部历史」查看以往任务。"
          : UNBOUND_JOBS_NOTICE
        : "暂无派活记录。在对话里说「让 codex 做 xxx」即可派发。";
    setButtonList(el.jobsList, `<div class="empty">${emptyMsg}</div>`, "data-job-id");
    el.detailCard.style.display = "none";
    return;
  }

  const jobsHtml = snap.jobs
    .map((j) => {
      const st = safeStatus(j.status);
      const sel = j.jobId === selectedJobId ? "selected" : "";
      const whipBadge =
        j.whipCount > 0 ? `<span class="badge whip">第 ${j.whipCount} 鞭</span>` : "";
      const rawJobTier =
        j.resolvedServiceTier || (j.turnServiceTier !== undefined ? j.turnServiceTier : j.serviceTier);
      const jobTier = normalizeServiceTier(rawJobTier);
      const speedBadge =
        jobTier && jobTier !== "default"
          ? `<span class="badge speed" title="service_tier=${escapeHtml(jobTier)}">${escapeHtml(serviceTierLabel(jobTier, j.model))}</span>`
          : "";
      const dur = fmtDuration(j.startedAt, j.finishedAt);
      return `
        <button type="button" class="job-item ${sel}" data-job-id="${escapeHtml(j.jobId)}" aria-current="${j.jobId === selectedJobId ? "true" : "false"}">
          <div class="job-top">
            <span class="job-title">${escapeHtml(j.title)}</span>
            <span class="badge ${st}">${statusLabel(st)}</span>
          </div>
          <div class="badges">
            <span class="badge board-role">${escapeHtml(j.agentName)}</span>
            <span class="badge meta">${escapeHtml(j.model)} · ${escapeHtml(j.reasoningEffort)}</span>
            ${speedBadge}
            <span class="badge meta">${escapeHtml(j.sandbox)}</span>
            ${workspaceBadge(j.workspace)}
            ${whipBadge}
            <span class="badge meta">${escapeHtml(dur)}</span>
          </div>
        </button>`;
    })
    .join("");

  if (setButtonList(el.jobsList, jobsHtml, "data-job-id")) {
    el.jobsList.querySelectorAll<HTMLButtonElement>(".job-item").forEach((item) => {
      item.addEventListener("click", () => {
        const id = item.dataset.jobId;
        if (id && id !== selectedJobId) {
          selectJob(id, currentSnapshot?.jobs.find((job) => job.jobId === id)?.sessionId);
        }
      });
    });
  }

  if (!detail || (selectedJobId && detail.jobId !== selectedJobId)) {
    el.detailCard.style.display = "none";
    if (renderedJobId) resetDetailContent();
    renderedJobId = null;
    renderedJobWhipCount = null;
    return;
  }

  const switchedJob = renderedJobId !== detail.jobId;
  renderedJobId = detail.jobId;
  renderedJobWhipCount = detail.whipCount ?? null;
  el.btnAbortJob.disabled = false;
  el.btnDeleteJob.disabled = historyPendingSince !== null;

  const detailStatus = safeStatus(detail.status);
  el.detailCard.style.display = "flex";
  el.detailTitle.textContent = detail.title;
  const detailRawTier =
    detail.resolvedServiceTier || (detail.turnServiceTier !== undefined ? detail.turnServiceTier : detail.serviceTier);
  const detailTier = normalizeServiceTier(detailRawTier);
  const detailTierPart = detailTier && detailTier !== "default" ? ` · ${serviceTierLabel(detailTier, detail.model)}` : "";
  el.detailMeta.textContent = `${detail.agentName} · ${statusLabel(detailStatus)}${detailTierPart} · ${fmtDuration(detail.startedAt, detail.finishedAt)}`;
  el.detailThread.textContent = detail.threadId ? detail.threadId.slice(0, 14) : detail.jobId;
  renderDetailWorkspace(detail.workspace, switchedJob);

  if (switchedJob) {
    resetDetailContent();
    el.whipNote.value = whipDraftByJob.get(detail.jobId) || "";
  }

  if (detail.events.length === 0) {
    el.tabEvents.innerHTML = '<div style="color:var(--ink-3)">等待实时事件流...</div>';
  } else {
    const nearBottom =
      el.tabEvents.scrollHeight - el.tabEvents.scrollTop - el.tabEvents.clientHeight < 40;
    el.tabEvents.innerHTML = detail.events
      .map(
        (ev) =>
          `<div class="event-line"><span class="event-time">${escapeHtml(fmtTime(ev.ts))}</span><span class="event-type">${escapeHtml(ev.type)}</span><span class="event-msg">${escapeHtml(ev.text)}</span></div>`
      )
      .join("");
    if (nearBottom) {
      el.tabEvents.scrollTop = el.tabEvents.scrollHeight;
    }
  }

  const prompts = detail.prompts ?? renderedPrompts?.turns;
  const responses = detail.responses ?? renderedResponses?.turns;
  if (prompts) renderTurnList("prompts", prompts);
  if (responses) renderTurnList("response", responses);

  renderJobDiff(detail, manualRefresh);

  el.btnAbortJob.style.display = detailStatus === "running" ? "inline-block" : "none";
  el.btnDeleteJob.style.display = canDeleteJob(detail) ? "inline-block" : "none";
  el.whipBox.style.display = canSendMessage && detail.threadId && detail.workspace?.kind !== "cleaned" ? "flex" : "none";
  if (review === detail.jobId) {
    el.detailCard.scrollIntoView?.({ block: "start" });
    if (!el.btnCleanupWorktree.hidden) el.btnCleanupWorktree.focus();
  }
}

function renderJobDiff(detail: JobDetail, manualRefresh: boolean) {
  diffState = nextDiffState(diffState, detail, { manualRefresh });
  if (diffState.live && !detail.isLiveWorktreeDiff) return;

  const files = detail.changedFiles || [];
  const filesHtml = files.map((f) =>
    `<button type="button" class="file-pill ${fileStatusClass(f.status)}" data-uri="${escapeHtml(f.fileUri || "")}" title="点击打开文件">${escapeHtml(f.status)} ${escapeHtml(f.path)}</button>`
  ).join("");
  if (setButtonList(el.diffFiles, filesHtml, "data-uri")) {
    el.diffFiles.querySelectorAll<HTMLButtonElement>(".file-pill").forEach((pill) => {
      pill.addEventListener("click", async () => {
        const uri = pill.dataset.uri;
        if (!uri) return;
        try {
          const res = await app.request(
            {
              method: "com.google.antigravity/toggle-aux-pane",
              params: { tabType: "fileView", uri },
            },
            z.object({ isError: z.boolean().optional() }).passthrough()
          );
          if (res?.isError) {
            showToast(el.markdownStatus, "当前视图不支持直接打开文件标签页", true);
          }
        } catch {
          showToast(el.markdownStatus, "当前视图不支持直接打开文件标签页", true);
        }
      });
    });
  }
  const prefix = detail.isLiveWorktreeDiff ? `${LIVE_DIFF_HEADER}\n` : "";
  const { diffText: text, diffStat: stat } = detail;
  if (renderedDiff?.prefix === prefix && renderedDiff.text === text && renderedDiff.stat === stat) return;
  renderedDiff = { prefix, text, stat };
  const visible = activeView === "jobs" && !el.tabDiff.hidden;
  if (visible) {
    diffScrollTop = el.diffContent.scrollTop;
    diffScrollLeft = el.diffContent.scrollLeft;
  }
  const diff = text || stat;
  el.diffNotice.hidden = !(diff?.startsWith(DIFF_TRUNCATION_PREFIX) || diff?.includes(`\n${DIFF_TRUNCATION_PREFIX}`));
  el.diffContent.innerHTML = diff
    ? `<div class="diff-lines">${renderDiff(prefix + diff)}</div>`
    : '<div class="diff-empty">（当前工作目录暂无 git diff 改动，或非 git 仓库）</div>';
  if (visible) el.diffContent.scrollTo(diffScrollLeft, diffScrollTop);
}

function resetDetailContent() {
  diffState = null;
  setButtonList(el.diffFiles, "", "data-uri");
  renderedPrompts = renderedResponses = renderedDiff = null;
  el.diffNotice.hidden = true;
  promptScrollTop = responseScrollTop = diffScrollTop = diffScrollLeft = 0;
  for (const node of [el.tabPrompts, el.tabResponse, el.diffContent]) {
    node.replaceChildren();
    node.scrollTop = 0;
  }
  el.diffContent.scrollLeft = 0;
}

function renderTurnList(tab: "prompts" | "response", turns: JobResponse[]) {
  const response = tab === "response";
  const node = response ? el.tabResponse : el.tabPrompts;
  const previous = response ? renderedResponses : renderedPrompts;
  const markdown = markdownEnabled();
  if (previous?.markdown === markdown && previous.turns.length === turns.length && turns.every((turn, index) => {
    const prev = previous.turns[index];
    return turn.whipCount === prev.whipCount && turn.text === prev.text && turn.ts === prev.ts &&
      turn.status === prev.status && turn.error === prev.error;
  })) return;

  const visible = activeView === "jobs" && !node.hidden;
  const scrollTop = visible ? node.scrollTop : response ? responseScrollTop : promptScrollTop;
  const latest = turns.at(-1);
  const previousLatest = previous?.turns.at(-1);
  const followStream = visible && response && previousLatest && latest?.status === "running" &&
    Boolean(latest.text) && (latest.whipCount !== previousLatest.whipCount || latest.text !== previousLatest.text) &&
    node.scrollHeight - scrollTop - node.clientHeight < 40;
  const content = document.createDocumentFragment();
  if (!turns.length) {
    const hint = document.createElement("p");
    hint.className = "empty";
    hint.textContent = response ? "（Codex 尚未返回回复）" : "（该历史任务早于派活指令记录功能，暂无已保存的派活内容）";
    content.append(hint);
  }
  for (const turn of turns) {
    const entry = document.createElement("article");
    entry.className = "prompt-entry";
    const header = document.createElement("header");
    header.className = "prompt-header";
    const label = document.createElement("strong");
    label.textContent = turn.whipCount === 0
      ? (response ? "初始回复" : "初始派活")
      : `第 ${turn.whipCount} 鞭${response ? "回复" : "返工"}`;
    header.append(label);
    const { status } = turn;
    if (status === "running" || status === "failed" || status === "aborted") {
      const badge = document.createElement("span");
      badge.className = `badge ${status}`;
      badge.textContent = statusLabel(status);
      header.append(badge);
    }
    const time = document.createElement("time");
    time.dateTime = turn.ts;
    time.textContent = new Date(turn.ts).toLocaleString();
    header.append(time);
    entry.append(header);
    if (turn.error) {
      const error = document.createElement("div");
      error.className = "response-error";
      error.textContent = `错误：${turn.error}`;
      entry.append(error);
    }
    const body = document.createElement("div");
    body.className = "prompt-text";
    setRichText(body, turn.text, markdown);
    entry.append(body);
    content.append(entry);
  }
  node.replaceChildren(content);
  if (visible) node.scrollTop = followStream ? node.scrollHeight : scrollTop;
  const state = { turns, markdown };
  if (response) {
    renderedResponses = state;
    responseScrollTop = visible ? node.scrollTop : scrollTop;
  } else {
    renderedPrompts = state;
    promptScrollTop = visible ? node.scrollTop : scrollTop;
  }
}

function updateActiveTab() {
  document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((b) => {
    const active = b.dataset.tab === activeTab;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", String(active));
  });
  el.tabEvents.style.display = activeTab === "events" ? "block" : "none";
  const responseHidden = activeTab !== "response";
  if (el.tabResponse.hidden !== responseHidden) {
    if (responseHidden && renderedJobId) responseScrollTop = el.tabResponse.scrollTop;
    el.tabResponse.hidden = responseHidden;
    if (!responseHidden) el.tabResponse.scrollTop = responseScrollTop;
  }
  const promptsHidden = activeTab !== "prompts";
  if (el.tabPrompts.hidden !== promptsHidden) {
    if (promptsHidden && renderedJobId) promptScrollTop = el.tabPrompts.scrollTop;
    el.tabPrompts.hidden = promptsHidden;
    if (!promptsHidden) el.tabPrompts.scrollTop = promptScrollTop;
  }
  const diffHidden = activeTab !== "diff";
  if (el.tabDiff.hidden !== diffHidden) {
    if (diffHidden && renderedJobId) {
      diffScrollTop = el.diffContent.scrollTop;
      diffScrollLeft = el.diffContent.scrollLeft;
    }
    el.tabDiff.hidden = diffHidden;
    if (!diffHidden) el.diffContent.scrollTo(diffScrollLeft, diffScrollTop);
  }
  el.btnRefreshDiff.hidden = diffHidden;
  el.detailMarkdown.hidden = responseHidden && promptsHidden;
}

function scheduleNextPoll(ms: number) {
  if (pollTimer !== null) window.clearTimeout(pollTimer);
  pollTimer = window.setTimeout(() => {
    pollTimer = null;
    if (!pendingMutations) void fetchSnapshot(false);
  }, ms);
}

function beginViewRequest(): number {
  if (pollTimer !== null) window.clearTimeout(pollTimer);
  pollTimer = null;
  return ++viewSeq;
}

type SnapshotResult = {
  isError?: boolean;
  structuredContent?: Snapshot & { cleanup?: CleanupResult };
  content?: Array<{ text?: string }>;
};

function applySnapshot(seq: number, snap?: Snapshot, manualRefresh = false) {
  if (seq !== viewSeq || !snap || (snap.board && snap.board.sessionId !== boundSessionId)) return;
  const action = historySnapshotAction(batchState, snap, seq, historyPendingSince);
  if (action === "ignore") return;
  historyPendingSince = action === "refresh" ? seq : null;
  if (action === "refresh") pendingDetailRefresh = true;
  renderSnapshot(snap, manualRefresh);
}

function resetScopeView() {
  historyPendingSince = viewSeq;
  resetBatchView();
  resetCleanup();
  pendingDetailRefresh = false;
  selectedJobId = null;
  renderedJobId = null;
  renderedJobWhipCount = null;
  resetDetailContent();
  el.detailCard.style.display = "none";
  const notice = viewScope === "session" && !boundSessionId ? UNBOUND_JOBS_NOTICE : "";
  setButtonList(el.jobsList, notice ? `<div class="empty">${notice}</div>` : "", "data-job-id");
  updateScopeUi();
}

function setHostSessionId(sessionId: string) {
  if (hostSessionId === sessionId) return;
  resetBatchView();
  resetCleanup();
  hostSessionId = sessionId;
  hostSessionChangeCount += 1;
}

function resetSessionBinding(sessionId: string | null, jobId: string | null = null, scope: "session" | "all" = "session") {
  beginViewRequest();
  boundSessionId = sessionId;
  currentSnapshot = null;
  viewScope = scope;
  resetScopeView();
  selectedJobId = jobId;
  activeTab = "events";
  updateActiveTab();
  el.tabEvents.replaceChildren();
  el.whipNote.value = "";
  el.whipToast.textContent = "";
  boardMutation = null;
  el.boardComposer.removeAttribute("aria-busy");
  el.boardBody.value = "";
  el.boardType.value = "note";
  el.boardTarget.value = "all";
  el.boardConfirmRow.hidden = true;
  el.boardClear.setAttribute("aria-expanded", "false");
  el.boardToast.textContent = "";
  setButtonList(el.boardPins, "", "data-pin-key");
  el.boardMessages.replaceChildren();
  renderedBoardSignature = null;
  buttonMarkup.delete(el.boardMessages);
  renderSessionPicker();
  renderBoard(null);
}

function selectJob(jobId: string, jobSessionId?: string, review = false) {
  if (viewScope === "all" && jobSessionId && jobSessionId !== boundSessionId) {
    resetSessionBinding(jobSessionId, jobId, "all");
  } else if (jobId !== selectedJobId) {
    selectedJobId = jobId;
    resetCleanup();
    renderedJobId = null;
    renderedJobWhipCount = null;
    resetDetailContent();
    el.detailCard.style.display = "none";
  }
  reviewJobId = review ? jobId : null;
  if (initialized) void fetchSnapshot(false);
}

async function mutateSnapshot(
  name: string,
  args: Record<string, unknown>,
  onResult?: (res: SnapshotResult, current: boolean) => void
) {
  const seq = beginViewRequest();
  pendingMutations += 1;
  try {
    const res = await app.callServerTool({ name, arguments: args }) as SnapshotResult;
    onResult?.(res, seq === viewSeq);
    applySnapshot(seq, res.structuredContent);
    return seq === viewSeq ? res : undefined;
  } catch (error) {
    if (seq === viewSeq) throw error;
  } finally {
    pendingMutations -= 1;
    if (!pendingMutations && fetchingSeq !== viewSeq) {
      const nextMs = pendingDetailRefresh || seq !== viewSeq ? 0 : 1500;
      pendingDetailRefresh = false;
      scheduleNextPoll(nextMs);
    }
  }
}

async function fetchSnapshot(refreshGit = false) {
  const reqSeq = beginViewRequest();
  pendingDetailRefresh = false;
  fetchingSeq = reqSeq;
  const requestedJobId = selectedJobId;
  let nextMs = 4500;
  try {
    const res = (await app.callServerTool({
      name: "app_get_snapshot",
      arguments: {
        ...scopeArgs(),
        ...(requestedJobId ? { job_id: requestedJobId } : {}),
        ...(refreshGit ? { refresh_git: true } : {}),
        ...(activeView === "jobs" && activeTab === "prompts" ? { include_prompts: true } : {}),
        ...(activeView === "jobs" && activeTab === "response" ? { include_responses: true } : {}),
      },
    })) as SnapshotResult;

    // Discard stale responses from earlier polls or old selections
    if (reqSeq !== viewSeq) return;

    if (res?.isError || !res?.structuredContent) {
      if (currentSnapshot) currentSnapshot = { ...currentSnapshot, board: null, boardAgentNames: [] };
      renderBoard(null);
      el.engineDot.className = "dot error";
      el.engineText.textContent = "拉取失败";
      return;
    }

    const snap = res.structuredContent;
    // An unbound request can resolve to a session when the host supplies conversation metadata.
    if (!boundSessionId && snap.activeSessionId &&
        (!requestedSessionId || snap.activeSessionId === requestedSessionId)) {
      setHostSessionId(snap.activeSessionId);
      resetSessionBinding(snap.activeSessionId);
      void fetchSnapshot(false);
      return;
    }
    applySnapshot(reqSeq, snap, refreshGit);
    nextMs = snap.engine.runningJobs > 0 || (activeView === "board" && boundSessionId) ? 1500 : 4500;
  } catch {
    if (reqSeq !== viewSeq) return;
    el.engineDot.className = "dot error";
    el.engineText.textContent = "连接断开";
  } finally {
    if (fetchingSeq === reqSeq) fetchingSeq = 0;
    if (reqSeq === viewSeq) {
      scheduleNextPoll(nextMs);
    }
  }
}

async function changeBoard(name: string, args: Record<string, string>, onSuccess?: () => void) {
  const sessionId = boundSessionId;
  if (!sessionId || boardMutation) return;
  const mutation = Symbol();
  boardMutation = mutation;
  el.boardComposer.setAttribute("aria-busy", "true");
  try {
    await mutateSnapshot(name, { ...args, session_id: sessionId }, (result) => {
      if (boardMutation !== mutation) return;
      if (result.isError) {
        showToast(el.boardToast, result.content?.[0]?.text || "黑板操作失败", true);
      } else {
        onSuccess?.();
        showToast(el.boardToast, "黑板已更新");
      }
    });
  } catch (error) {
    if (boardMutation === mutation) showToast(el.boardToast, String(error), true);
  } finally {
    if (boardMutation === mutation) {
      boardMutation = null;
      el.boardComposer.removeAttribute("aria-busy");
      if (!pendingMutations) void fetchSnapshot(false);
    }
  }
}

function setBoardClearConfirmation(open: boolean) {
  el.boardConfirmRow.hidden = !open;
  el.boardClear.setAttribute("aria-expanded", String(open));
  (open ? el.boardCancel : el.boardClear).focus();
}

el.viewJobs.addEventListener("click", () => switchView("jobs"));
el.viewBoard.addEventListener("click", () => switchView("board"));
el.sessionSelect.addEventListener("change", () => {
  const sessionId = el.sessionSelect.value;
  if (!sessionId || sessionId === boundSessionId) return;
  resetSessionBinding(sessionId);
  void fetchSnapshot(false);
});
el.boardComposer.addEventListener("submit", (event) => {
  event.preventDefault();
  const draft = el.boardBody.value;
  if (!draft.trim()) {
    showToast(el.boardToast, "请输入留言", true);
    el.boardBody.focus();
    return;
  }
  void changeBoard("app_board_post", {
    body: draft,
    to: el.boardTarget.value,
    type: el.boardType.value,
  }, () => {
    if (el.boardBody.value === draft) el.boardBody.value = "";
  });
});
el.boardPins.addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-pin-key]");
  if (button?.dataset.pinKey) void changeBoard("app_board_unpin", { key: button.dataset.pinKey });
});
el.boardClear.addEventListener("click", () => setBoardClearConfirmation(el.boardConfirmRow.hidden));
el.boardCancel.addEventListener("click", () => setBoardClearConfirmation(false));
el.boardConfirm.addEventListener("click", () => {
  setBoardClearConfirmation(false);
  void changeBoard("app_board_clear", {});
});

el.settingsToggle.addEventListener("click", () => {
  settingsCollapsed = !settingsCollapsed;
  el.settingsBody.classList.toggle("collapsed", settingsCollapsed);
  el.settingsToggle.setAttribute("aria-expanded", String(!settingsCollapsed));
});

el.inputModel.addEventListener("input", () => {
  setDraftModel(el.inputModel.value.trim(), { resetUnsupportedTier: false });
  settingsRevision += 1;
  syncSettingsUi();
});

el.inputModel.addEventListener("change", () => {
  const prevTier = draftSettings.serviceTier;
  const prevEffort = draftSettings.reasoningEffort;
  setDraftModel(el.inputModel.value.trim(), { resetUnsupportedTier: true });
  if (draftSettings.serviceTier !== prevTier || draftSettings.reasoningEffort !== prevEffort) {
    settingsRevision += 1;
  }
  syncSettingsUi();
});

el.sandboxSeg.querySelectorAll<HTMLButtonElement>("button").forEach((btn) => {
  btn.addEventListener("click", () => {
    draftSettings.sandbox = btn.dataset.sandbox || "workspace-write";
    settingsRevision += 1;
    syncSettingsUi();
  });
});

for (const button of dragonButtons) {
  button.addEventListener("click", async () => {
    const level = parseDragonSpeakLevel(button.dataset.dragonLevel);
    const retryClear = level === "L0" && draftSettings.dragonSpeakLevel === "L0" &&
      attachedPillLevel !== null && attachedPillLevel !== "L0";
    if (dragonMutationInFlight || (level === draftSettings.dragonSpeakLevel && !retryClear)) return;

    const hostSessionChangesBeforeSave = hostSessionChangeCount;
    dragonMutationInFlight = level;
    syncDragonSpeakUi();
    el.dragonStatus.textContent = retryClear ? "清除中..." : "保存中...";
    el.dragonStatus.classList.remove("err");
    let savedSettings: DragonSpeakSettings | undefined;
    let contextText: string | undefined;
    let pillClearFailed = false;

    async function clearStalePill() {
      if (!attachedPillLevel || attachedPillLevel === "L0") return;
      try {
        await app.updateModelContext({ content: [] });
        attachedPillLevel = null;
      } catch {
        pillClearFailed = true;
      }
    }

    async function attachPill(settings: DragonSpeakSettings, text?: string) {
      const revision = settings.revision ?? 0;
      if (revision < confirmedSettingsRevision) {
        if (draftSettings.dragonSpeakLevel === "L0") await clearStalePill();
        return false;
      }
      const sessionBeforeAttach = hostSessionId;
      try {
        await app.updateModelContext({ content: text ? [{ type: "text", text }] : [] });
        attachedPillLevel = text ? settings.dragonSpeakLevel : null;
      } catch {
        if (settings.dragonSpeakLevel === "L0") await clearStalePill();
        return false;
      }

      if (revision < confirmedSettingsRevision) {
        if (draftSettings.dragonSpeakLevel === "L0") await clearStalePill();
        return false;
      }
      return { settings, sessionBeforeAttach };
    }

    async function acknowledgePill(
      { dragonSpeakLevel, revision }: DragonSpeakSettings,
      sessionBeforeAttach: string | null,
    ) {
      if (hostSessionChangeCount !== hostSessionChangesBeforeSave || hostSessionId !== sessionBeforeAttach) return;
      const result = await app.callServerTool({
        name: "app_ack_dragon_context",
        arguments: {
          ...(hostSessionId ? { session_id: hostSessionId } : {}),
          level: dragonSpeakLevel,
          ...(revision !== undefined ? { revision } : {}),
        },
      });
      return result?.structuredContent as DragonContextAck | undefined;
    }

    async function reconcilePill(ack: DragonContextAck | undefined) {
      if (!ack?.stale) return;
      const settings = { dragonSpeakLevel: ack.level, revision: ack.revision };
      savedSettings = settings;
      return attachPill(settings, ack.contextText);
    }

    try {
      if (retryClear) {
        await clearStalePill();
        return;
      }

      await mutateSnapshot("app_update_settings", {
        ...scopeArgs(),
        dragon_speak_level: level,
        ...(selectedJobId ? { selected_job_id: selectedJobId } : {}),
      }, (result) => {
        if (!result.isError) {
          savedSettings = result.structuredContent?.settings;
          contextText = result.structuredContent?.dragonSpeakContextText;
        }
      });

      if (!savedSettings || !canUpdateModelContext || !contextText) return;
      const attachment = await attachPill(savedSettings, contextText);
      if (!attachment) return;

      const reconciled = await reconcilePill(await acknowledgePill(attachment.settings, attachment.sessionBeforeAttach));
      if (reconciled && reconciled.sessionBeforeAttach) {
        await reconcilePill(await acknowledgePill(reconciled.settings, reconciled.sessionBeforeAttach));
      }
    } catch {
      // A failed acknowledgment leaves synchronization to the drift gate.
    } finally {
      dragonMutationInFlight = null;
      if (savedSettings) applyDragonSpeakSettings(savedSettings);
      syncDragonSpeakUi();
      const status = pillClearFailed ? "已保存，请关闭旧药丸"
        : retryClear ? "已清除旧药丸"
        : savedSettings ? "已保存" : "保存失败";
      showToast(el.dragonStatus, status, pillClearFailed || (!retryClear && !savedSettings));
    }
  });
}

el.btnSaveSettings.addEventListener("click", async () => {
  const model = el.inputModel.value.trim();
  if (!model) {
    showToast(el.saveToast, "模型名不能为空", true);
    return;
  }
  const savingRevision = settingsRevision;
  el.btnSaveSettings.disabled = true;
  try {
    const res = await mutateSnapshot("app_update_settings", {
      ...scopeArgs(),
      model,
      reasoning_effort: draftSettings.reasoningEffort,
      service_tier: canonicalizeDraftServiceTier(draftSettings.serviceTier, model),
      sandbox: draftSettings.sandbox,
      ...(selectedJobId ? { selected_job_id: selectedJobId } : {}),
    }, (result) => {
      if (!result.isError && settingsRevision === savingRevision) savedRevision = savingRevision;
    });

    if (!res) return;
    if (res.isError) {
      showToast(el.saveToast, "保存失败", true);
      return;
    }
    showToast(el.saveToast, "已保存，下一单生效");
  } catch (e) {
    showToast(el.saveToast, `保存失败: ${String(e)}`, true);
  } finally {
    el.btnSaveSettings.disabled = false;
  }
});

for (const button of keepAliveButtons) {
  button.addEventListener("click", async () => {
    const enabled = button.dataset.keepAlive === "true";
    if (keepAliveMutationInFlight !== null || enabled === confirmedKeepAlive) return;

    keepAliveMutationInFlight = enabled;
    syncKeepAliveUi();
    try {
      const result = (await app.callServerTool({
        name: "app_update_settings",
        arguments: { scope: "session", cache_keep_alive: enabled },
      })) as SnapshotResult;
      const settings = result.structuredContent?.settings;
      if (result.isError || typeof settings?.cacheKeepAlive !== "boolean") {
        showToast(el.markdownStatus, result.content?.[0]?.text || "保存保活设置失败", true);
      } else {
        applyKeepAliveSettings(settings);
      }
    } catch (error) {
      showToast(el.markdownStatus, String(error), true);
    } finally {
      keepAliveMutationInFlight = null;
      syncKeepAliveUi();
    }
  });
}

for (const button of markdownButtons) {
  button.addEventListener("click", async () => {
    const markdown = button.dataset.markdown === "true";
    if (markdownMutationInFlight !== null || markdown === confirmedMarkdown) return;

    let error = "";
    try {
      markdownMutationInFlight = markdown;
      showToast(el.markdownStatus, "");
      refreshMarkdownDisplay();
      const result = (await app.callServerTool({
        name: "app_update_settings",
        arguments: { scope: "session", render_markdown: markdown },
      })) as SnapshotResult;
      const settings = result.structuredContent?.settings;
      if (result.isError || typeof settings?.renderMarkdown !== "boolean") {
        error = result.content?.[0]?.text || "保存显示方式失败";
      } else {
        applyMarkdownSettings(settings);
      }
    } catch (reason) {
      error = String(reason);
    } finally {
      markdownMutationInFlight = null;
      try {
        refreshMarkdownDisplay();
      } catch (reason) {
        error ||= String(reason);
      }
      if (error) showToast(el.markdownStatus, error, true);
    }
  });
}

el.btnRefresh.addEventListener("click", () => void fetchSnapshot(false));
el.btnRefreshDiff.addEventListener("click", () => void fetchSnapshot(true));

el.quotaStrip.addEventListener("click", async () => {
  el.quotaStrip.disabled = true;
  try {
    const res = await mutateSnapshot("app_refresh_quota", {
      ...scopeArgs(),
      selected_job_id: selectedJobId ?? undefined,
    });
    if (res?.isError) {
      showToast(el.markdownStatus, res.content?.[0]?.text || "刷新 Codex 额度失败", true);
    }
  } catch {
    showToast(el.markdownStatus, "刷新 Codex 额度失败", true);
  } finally {
    el.quotaStrip.disabled = false;
  }
});

el.btnUpdateOpen.addEventListener("click", async () => {
  const url = currentSnapshot?.update?.availableUpdate?.releaseUrl;
  if (!url) return;
  try {
    if (typeof app.openLink === "function" && app.getHostCapabilities()?.openLinks) {
      const res = await app.openLink({ url });
      if (!res?.isError) {
        el.updateLink.hidden = true;
        return;
      }
    }
  } catch {
    // Hosts may reject external links from the sidebar.
  }
  try {
    await navigator.clipboard.writeText(url);
    showToast(el.markdownStatus, "已复制新版链接");
  } catch {
    if (currentSnapshot?.update?.availableUpdate?.releaseUrl !== url) return;
    el.updateLink.value = url;
    el.updateLink.hidden = false;
    el.updateLink.focus();
    el.updateLink.select();
    showToast(el.markdownStatus, "请按 Ctrl+C 复制新版链接");
  }
});

el.btnUpdateDismiss.addEventListener("click", async () => {
  const version = currentSnapshot?.update?.availableUpdate?.version;
  if (!version) return;
  el.btnUpdateDismiss.disabled = true;
  try {
    const res = await mutateSnapshot("app_dismiss_update", {
      ...scopeArgs(),
      selected_job_id: selectedJobId ?? undefined,
      version,
    });
    if (res?.isError) {
      showToast(el.markdownStatus, res.content?.[0]?.text || "忽略新版失败", true);
    }
  } catch {
    showToast(el.markdownStatus, "忽略新版失败", true);
  } finally {
    el.btnUpdateDismiss.disabled = false;
  }
});

el.detailWorkspace.addEventListener("click", async () => {
  const copyPath = renderedWorkspace?.copyPath;
  const jobId = renderedJobId;
  if (!copyPath || !jobId) return;
  try {
    await navigator.clipboard.writeText(copyPath);
    showToast(el.markdownStatus, "已复制工作区路径");
  } catch {
    if (renderedJobId !== jobId || renderedWorkspace?.copyPath !== copyPath) return;
    let copied = false;
    const ta = document.createElement("textarea");
    ta.value = copyPath;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    try {
      ta.focus();
      ta.select();
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    } finally {
      ta.remove();
    }
    if (copied) {
      showToast(el.markdownStatus, "已复制工作区路径");
    } else {
      el.workspacePath.textContent = copyPath;
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el.workspacePath);
      selection?.removeAllRanges();
      selection?.addRange(range);
      showToast(el.markdownStatus, "请按 Ctrl+C 复制路径");
    }
  }
});

el.btnEngine.addEventListener("click", async () => {
  const showModelToast = (message: string, isError = false) => {
    const saveToastVisible = activeView === "jobs" && !settingsCollapsed;
    showToast(saveToastVisible ? el.saveToast : el.markdownStatus, message, isError);
  };
  el.btnEngine.disabled = true;
  el.btnEngine.textContent = "刷新中...";
  try {
    const res = await mutateSnapshot("app_control_engine", {
      ...scopeArgs(),
      action: "refresh_models",
      ...(selectedJobId ? { selected_job_id: selectedJobId } : {}),
    });
    if (!res) return;
    if (res.isError) {
      showModelToast(res.content?.[0]?.text || "刷新模型失败", true);
    } else {
      showModelToast("模型目录已更新");
    }
  } catch (error) {
    showModelToast(String(error), true);
  } finally {
    el.btnEngine.textContent = "刷新模型";
    el.btnEngine.disabled = false;
  }
});

el.scopePills.querySelectorAll<HTMLButtonElement>(".scope-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const next = (btn.dataset.scope as "session" | "all") || "session";
    if (next !== viewScope) {
      viewScope = next;
      resetScopeView();
      void fetchSnapshot(false);
    }
  });
});

el.btnClearHistory.addEventListener("click", async () => {
  if (el.btnClearHistory.disabled) return;
  clearingHistory = true;
  resetCleanup();
  try {
    const res = await mutateSnapshot("app_clear_history", scopeArgs(), (result, current) => {
      if (current && !result.isError) {
        selectedJobId = null;
        renderedJobId = null;
        renderedJobWhipCount = null;
      }
    });
    if (res?.isError) showToast(el.markdownStatus, res.content?.[0]?.text || "清除历史失败", true);
  } catch (error) {
    showToast(el.markdownStatus, String(error), true);
  } finally {
    clearingHistory = false;
    syncCleanupUi();
  }
});

document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    activeTab = (btn.dataset.tab as DetailTab) || "events";
    updateActiveTab();
    if ((activeTab === "prompts" || activeTab === "response") && initialized && !pendingMutations) {
      void fetchSnapshot(false);
    }
  });
});

el.btnAbortJob.addEventListener("click", async () => {
  const targetId = renderedJobId;
  if (!targetId) return;
  el.btnAbortJob.disabled = true;
  try {
    const res = await mutateSnapshot("app_abort_job", {
      ...jobActionArgs(targetId),
      ...(renderedJobWhipCount !== null ? { whip_count: renderedJobWhipCount } : {}),
    });
    if (!res) return;
    const isError = Boolean(res.isError);
    showToast(el.markdownStatus, res.content?.[0]?.text || (isError ? "急停失败" : "已发送急停请求"), isError);
  } catch (error) {
    showToast(el.markdownStatus, String(error), true);
  } finally {
    if (renderedJobId === targetId) el.btnAbortJob.disabled = false;
  }
});

el.btnDeleteJob.addEventListener("click", async () => {
  const targetId = renderedJobId;
  if (!targetId) return;
  el.btnDeleteJob.disabled = true;
  try {
    const res = await mutateSnapshot("app_delete_job", jobActionArgs(targetId), (result, current) => {
      if (result.isError) return;
      whipDraftByJob.delete(targetId);
      if (current && selectedJobId === targetId) selectedJobId = null;
    });
    if (res?.isError) {
      showToast(el.markdownStatus, res.content?.[0]?.text || "无法删除", true);
      return;
    }
  } catch (error) {
    showToast(el.markdownStatus, String(error), true);
  } finally {
    if (renderedJobId === targetId) el.btnDeleteJob.disabled = historyPendingSince !== null;
  }
});

function syncCleanupUi() {
  const detail = currentSnapshot?.selectedJob;
  const busy = detail && (detail.cleanupBusy || pendingCleanupJobs.has(detail.jobId));
  const confirming = cleanupState.phase === "confirm";
  const controls = cleanupControls(historyCounts(), batchState, {
    loading: historyPendingSince !== null, clearing: clearingHistory, whipping: sendingWhip,
    singleBusy: pendingCleanupJobs.size > 0 || Boolean(detail?.cleanupBusy), confirming,
  });
  el.btnClearHistory.disabled = !controls.canClear;
  el.btnClearHistory.title = controls.hint;
  el.clearHistoryHint.textContent = controls.hint;
  el.clearHistoryHint.hidden = !controls.showHint;
  el.btnCleanupWorktrees.disabled = !controls.canStart;
  el.btnCleanupWorktrees.textContent = controls.label;
  if (historyPendingSince !== null) el.btnDeleteJob.disabled = true;
  el.btnSendWhip.disabled = controls.busy;
  el.btnCleanupWorktree.hidden = !detail || detail.jobId !== selectedJobId || detail.status === "running" ||
    !(detail.canCleanupWorktree === true || detail.cleanupBusy === true);
  el.btnCleanupWorktree.disabled = controls.busy;
  el.btnCleanupWorktree.textContent = cleanupState.phase === "checking" ? "检查中…"
    : busy ? "清理中…" : "清理 Worktree";
  el.btnCleanupWorktree.setAttribute("aria-expanded", String(confirming));
  el.cleanupConfirmRow.hidden = !confirming;
  el.cleanupConfirm.disabled = el.btnCleanupWorktree.disabled;
}

function renderBatchResult(state: BatchState) {
  el.batchResult.hidden = Boolean(state.command || (!state.batch && !state.error));
  el.batchItems.replaceChildren();
  if (el.batchResult.hidden) {
    el.batchHeading.textContent = el.batchSummary.textContent = "";
    return;
  }
  el.batchHeading.textContent = batchMessage(state);
  el.batchSummary.textContent = batchSummary(state);
  el.batchResult.querySelector("details")!.open = true;
  if (!state.batch) return;
  for (const item of state.batch.needsForce) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `查看并确认 · ${item.title || item.jobId}`;
    const reason = document.createElement("span");
    reason.textContent = item.message;
    button.append(reason);
    button.addEventListener("click", () => selectJob(item.jobId, undefined, true));
    el.batchItems.append(button);
  }
  for (const item of state.batch.skipped) {
    const row = document.createElement("div");
    row.textContent = `已跳过 · ${item.title || item.jobId} · ${item.message}`;
    el.batchItems.append(row);
  }
}

function callBatch(state: BatchState) {
  return app.callServerTool({
    name: "app_cleanup_worktrees_batch",
    arguments: {
      ...state.command, scope: state.scope,
      ...(state.sessionId ? { session_id: state.sessionId } : {}),
      ...(state.command?.action === "start" && selectedJobId ? { selected_job_id: selectedJobId } : {}),
    },
  });
}

function abandonBatch(state: BatchState) {
  const cancel = cancelBatch(state);
  if (cancel !== state) void callBatch(cancel).catch(() => {});
}

function resetBatchView() {
  abandonBatch(batchState);
  reviewJobId = null;
  setBatchState(resetBatch(viewScope, boundSessionId));
}

// 批次请求不占用普通快照的 pendingMutations。每次收尾后再安排下一次请求。
async function requestBatch(sent: BatchState) {
  if (sent !== batchState) return;
  let batch: BatchResult | undefined;
  let error: string | undefined;
  try {
    const res = await callBatch(sent);
    batch = res.structuredContent?.batch as BatchResult | undefined;
    if (!batch && res.content?.[0]?.type === "text") error = res.content[0].text;
  } catch {
    error = "清理服务连接中断，请刷新后检查";
  }
  const next = receiveBatch(batchState, sent, batch, error);
  if (next === batchState) {
    // 切走时 start 可能尚未返回编号。若已切回同一范围，新请求可能复用该批次。
    const resumed = batchState.command && sent.scope === batchState.scope && sent.sessionId === batchState.sessionId;
    if (!resumed && sent.command?.action === "start" && (batch?.phase === "running" || batch?.phase === "paused")) {
      abandonBatch({ ...sent, batch });
    }
    return;
  }
  // 显示汇总之前先锁住旧快照的操作，关闭汇总也不能提前解锁。
  if (!next.command) historyPendingSince = viewSeq;
  setBatchState(next);
  if (!next.command) {
    // 轻量 status 不含任务详情，按当前选择重新拉取，避免旧快照覆盖手动选择或实时 Diff。
    if (pendingMutations && fetchingSeq !== viewSeq) pendingDetailRefresh = true;
    else void fetchSnapshot(false);
  }
}

function setBatchState(next: BatchState) {
  if (batchState === next) return;
  if (batchTimer !== null) window.clearTimeout(batchTimer);
  batchTimer = null;
  batchState = next;
  syncCleanupUi();
  el.batchProgress.hidden = !next.command;
  el.batchStatus.textContent = next.command ? batchMessage(next) : "";
  el.btnBatchCancel.disabled = !next.command || !next.batch || Boolean(next.cancelling);
  renderBatchResult(next);
  if (!next.command) return;
  if (next.command.action === "start" || next.command.action === "cancel") {
    void requestBatch(next);
  } else {
    batchTimer = window.setTimeout(() => {
      batchTimer = null;
      void requestBatch(next);
    }, next.command.action === "status" ? 500 : 0);
  }
}

el.btnCleanupWorktrees.addEventListener("click", () => {
  if (el.btnCleanupWorktrees.disabled) return;
  const requestId = crypto.getRandomValues(new Uint32Array(4)).join("-");
  setBatchState(startBatch(batchState, requestId));
});
el.btnBatchCancel.addEventListener("click", () => setBatchState(cancelBatch(batchState)));
el.btnBatchClose.addEventListener("click", () => {
  resetBatchView();
  if (!el.btnCleanupWorktrees.disabled) el.btnCleanupWorktrees.focus();
});

function resetCleanup() {
  cleanupSeq++;
  cleanupState = { phase: "idle" };
  syncCleanupUi();
}

async function cleanupWorktree(force: boolean) {
  const detail = currentSnapshot?.selectedJob;
  if (!detail || detail.jobId !== renderedJobId || el.btnCleanupWorktree.hidden || el.btnCleanupWorktree.disabled) return;
  const { jobId, whipCount } = detail;
  const prompt = cleanupState.phase === "confirm" ? cleanupState : null;
  if (force && (!prompt || prompt.jobId !== jobId || prompt.whipCount !== whipCount)) return;

  const seq = ++cleanupSeq;
  cleanupState = { phase: force ? "forcing" : "checking", jobId, whipCount };
  pendingCleanupJobs.add(jobId);
  syncCleanupUi();
  let failure = "清理 Worktree 失败";
  try {
    // 手动刷新会取代旧快照，清理结果仍按独立序号处理。
    const actionArgs = jobActionArgs(jobId);
    await mutateSnapshot("app_cleanup_worktree", {
      ...actionArgs,
      whip_count: whipCount,
      ...(force ? { force: true, confirmation: prompt?.confirmation } : {}),
    }, (response) => {
      if (seq !== cleanupSeq) return;
      resetCleanup();
      const snap = response.structuredContent;
      const result = snap?.cleanup;
      if (!result || result.jobId !== jobId) {
        showToast(el.markdownStatus, response.content?.[0]?.text || failure, true);
        return;
      }
      if (result.ok || !result.requiresForce || force || (result.code !== "DIRTY" && result.code !== "ORPHAN")) {
        showToast(el.markdownStatus, result.message, !result.ok);
        return;
      }
      const target = snap?.selectedJob;
      // 全部历史中的无归属任务不发送 session_id，宿主也可能没有补充会话。
      const sessionMatches = (!detail.sessionId && viewScope === "all") || snap?.activeSessionId === boundSessionId;
      if (el.btnCleanupWorktree.hidden || !result.confirmation ||
          (result.whipCount !== undefined && result.whipCount !== whipCount) ||
          snap?.scope !== viewScope || !sessionMatches ||
          target?.jobId !== jobId || target.sessionId !== detail.sessionId ||
          target.whipCount !== whipCount || !target.canCleanupWorktree) {
        showToast(el.markdownStatus, "清理确认已失效，请重新检查", true);
        return;
      }
      cleanupState = { phase: "confirm", jobId, whipCount, confirmation: result.confirmation };
      const dirty = result.code === "DIRTY";
      el.cleanupWarning.textContent = result.message;
      el.cleanupConfirm.textContent = dirty ? "确认丢弃并清理" : "确认强制清理";
      pendingCleanupJobs.delete(jobId);
      syncCleanupUi();
      el.cleanupCancel.focus();
    });
  } catch (error) {
    failure = String(error);
  } finally {
    pendingCleanupJobs.delete(jobId);
    // 正常回调和切换任务都会递增序号，仅未收到结果的当前请求需要报错。
    if (seq === cleanupSeq) {
      resetCleanup();
      showToast(el.markdownStatus, failure, true);
    }
    syncCleanupUi();
  }
}

el.btnCleanupWorktree.addEventListener("click", () => {
  if (cleanupState.phase === "confirm") resetCleanup();
  else void cleanupWorktree(false);
});
el.cleanupCancel.addEventListener("click", () => {
  resetCleanup();
  el.btnCleanupWorktree.focus();
});
el.cleanupConfirm.addEventListener("click", () => void cleanupWorktree(true));

el.whipNote.addEventListener("input", () => {
  if (renderedJobId) whipDraftByJob.set(renderedJobId, el.whipNote.value);
});

el.btnSendWhip.addEventListener("click", async () => {
  if (el.btnSendWhip.disabled) return;
  const note = el.whipNote.value.trim();
  const targetId = renderedJobId;
  if (!note || !targetId) {
    showToast(el.whipToast, "请先输入整改意见", true);
    return;
  }
  sendingWhip = true;
  syncCleanupUi();
  try {
    const res = (await app.sendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: `请调用 Codex 监工的 codex_whip 工具对任务 ${targetId} 抽鞭子返工，具体要求：${note}`,
        },
      ],
    })) as { isError?: boolean } | undefined;
    if (renderedJobId !== targetId) return;
    if (res?.isError) {
      showToast(el.whipToast, "发送被宿主拒绝，内容已保留", true);
      return;
    }
    el.whipNote.value = "";
    whipDraftByJob.delete(targetId);
    showToast(el.whipToast, "已发回对话");
  } catch (e) {
    if (renderedJobId === targetId) showToast(el.whipToast, `发送失败: ${String(e)}`, true);
  } finally {
    sendingWhip = false;
    syncCleanupUi();
  }
});

app.ontoolinput = ({ arguments: args }) => {
  const sid = typeof args?.session_id === "string" && args.session_id.trim() ? args.session_id : null;
  requestedSessionId = sid;
  if (sid) setHostSessionId(sid);
  if (sid && sid !== boundSessionId) {
    resetSessionBinding(null);
  }
  if (sid && sid === boundSessionId && typeof args?.job_id === "string") {
    selectJob(args.job_id);
  }
};

app.ontoolresult = (result) => {
  const sc = result.structuredContent as Pick<Snapshot, "engine" | "settings" | "activeSessionId" | "selectedJob"> | undefined;
  if (result.isError || !sc?.engine || !sc.settings) return;

  const sid = sc.activeSessionId;
  if (requestedSessionId && sid !== requestedSessionId) return;
  if (sid) setHostSessionId(sid);
  const bindsSession = sid && sid !== boundSessionId;
  if (bindsSession) {
    resetSessionBinding(sid, sc.selectedJob?.jobId);
  }
  applyDragonSpeakSettings(sc.settings);
  syncDragonSpeakUi();
  applyMarkdownSettings(sc.settings);
  refreshMarkdownDisplay();
  applyKeepAliveSettings(sc.settings);
  syncKeepAliveUi();
  // Fetch job and board details for the current view.
  if (initialized && (!pendingMutations || bindsSession)) void fetchSnapshot(false);
};

app.onhostcontextchanged = (ctx) => {
  applyHostTheme(ctx);
};

async function init() {
  renderUpdate(null);
  await app.connect();
  applyHostTheme(app.getHostContext());
  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  canSendMessage = Boolean(caps && (caps.message || caps.sendMessage));
  canUpdateModelContext = Boolean(caps && caps.updateModelContext);
  updateActiveTab();
  renderSessionPicker();
  renderBoard(currentSnapshot);
  updateScopeUi();
  syncSettingsUi();
  syncMarkdownUi();
  syncKeepAliveUi();
  syncCleanupUi();
  initialized = true;
  el.quotaStrip.disabled = false;
  await fetchSnapshot(false);
}

void init();
