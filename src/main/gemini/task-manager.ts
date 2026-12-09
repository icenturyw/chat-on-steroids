/**
 * Durable task lifecycle manager & sequential queue for Gemini Bridge (P3 & P4).
 *
 * Responsibilities:
 * - Uniform 8-state lifecycle: queued, running, verifying, completed, failed, cancelled, timeout, interrupted
 * - Durable persistence of task metadata across restarts (`<dataDir>/tasks.json`)
 * - Deduplication of identical in-flight tasks
 * - FIFO single-concurrency execution (matching GemLatch's single-active-task bus)
 * - Bounded retries ONLY for readonly tasks encountering transient gateway/network failures
 *   (NEVER auto-resubmits write tasks on ambiguous outcomes!)
 * - Read-only hard isolation (isolated worktree + zero-change verification)
 * - Write isolation (per-workspace write lock + optional dedicated Git worktree)
 * - Local independent verification (real git diff + real test exit codes)
 * - Honest cancellation reporting distinguishing local abort vs remote web generation
 */

import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_GEMINI_BRIDGE,
  GEMLATCH_UPSTREAM_MAX_CONCURRENCY,
  isTerminalGeminiTaskStatus,
  type GeminiBridgeSettings,
  type GeminiBridgeStatus,
  type GeminiCancelInfo,
  type GeminiCollaborationMode,
  type GeminiReviewFocusArea,
  type GeminiTaskMode,
  type GeminiTaskRecord,
  type GeminiTestCommandResult
} from '../../shared/gemini-bridge.js';
import type { Config } from '../../shared/types.js';
import { logInfo, logWarn } from '../logger.js';
import { GeminiBridgeClient, type GemLatchHealthPayload } from './client.js';
import { GeminiPermissionError, GeminiPermissionGuard } from './permission-guard.js';
import {
  buildCompactTaskResult,
  mapGemLatchExitCodeToStatus,
  parseGemLatchJsonOutput,
  parseStructuredReview,
  persistFullTaskReport,
  redactGeminiText
} from './result-parser.js';
import {
  captureWorkspaceBaseline,
  createIsolatedWorktree,
  getGitDiffSummary,
  removeIsolatedWorktree,
  runLocalVerificationCommand,
  verifyWorkspaceUnchanged,
  type IsolatedWorktreeHandle
} from './worktree.js';

const MAX_STORED_TASKS = 200;
const MAX_READONLY_TRANSIENT_RETRIES = 2;

function isCancelledStatus(record: GeminiTaskRecord): boolean {
  return record.status === 'cancelled';
}

export interface SubmitDelegateTaskInput {
  task: string;
  workspace?: string;
  mode?: GeminiTaskMode;
  collaboration_mode?: GeminiCollaborationMode;
  acceptance_criteria?: string[];
  test_commands?: string[];
  timeout_seconds?: number;
  context_files?: string[];
  approved_high_risk?: boolean;
  idempotency_key?: string;
  auto_review?: boolean;
  use_worktree?: boolean;
}

export interface SubmitReviewTaskInput {
  workspace?: string;
  focus?: GeminiReviewFocusArea[];
  files?: string[];
  requirements?: string;
  timeout_seconds?: number;
  idempotency_key?: string;
}

interface QueuedExecutionSpec {
  taskId: string;
  prompt: string;
  workspace: string;
  mode: GeminiTaskMode;
  collaborationMode: GeminiCollaborationMode;
  template: 'recon' | 'build' | 'test' | 'review';
  constraints: string[];
  acceptanceCriteria: string[];
  testCommands: string[];
  contextFiles: string[];
  timeoutSeconds: number;
  crossReview: boolean;
  useWorktree: boolean;
  isReviewTask: boolean;
}

export interface GeminiTaskManagerOptions {
  dataDir: string;
  getConfig: () => Config;
  guard?: GeminiPermissionGuard;
  client?: GeminiBridgeClient;
  /** Override retry delay in tests. */
  retryDelayMs?: number;
}

export class GeminiTaskManager {
  readonly guard: GeminiPermissionGuard;
  readonly client: GeminiBridgeClient;
  private readonly dataDir: string;
  private readonly getConfigFn: () => Config;
  private readonly retryDelayMs: number;

  private tasks = new Map<string, GeminiTaskRecord>();
  private queue: QueuedExecutionSpec[] = [];
  private activeTaskId: string | null = null;
  private activeAbortController: AbortController | null = null;
  private processing = false;
  private initialized = false;
  private persistChain: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();

  constructor(options: GeminiTaskManagerOptions) {
    this.dataDir = options.dataDir;
    this.getConfigFn = options.getConfig;
    this.guard = options.guard ?? new GeminiPermissionGuard();
    this.client = options.client ?? new GeminiBridgeClient({ dataDir: this.dataDir, guard: this.guard });
    this.retryDelayMs = options.retryDelayMs ?? 1200;

    this.client.onUnexpectedExit(({ code, signal }) => {
      void this.handleUnexpectedServiceExit(code, signal);
    });
  }

  getReportsDir(): string {
    return path.join(this.dataDir, 'reports');
  }

  getTasksFilePath(): string {
    return path.join(this.dataDir, 'tasks.json');
  }

  getWorktreesDir(): string {
    return path.join(this.dataDir, 'worktrees');
  }

  onStateChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emitChange(): void {
    for (const listener of this.listeners) {
      try { listener(); } catch { /* isolate UI/subscriber errors */ }
    }
  }

  private getSettings(): GeminiBridgeSettings {
    return { ...DEFAULT_GEMINI_BRIDGE, ...(this.getConfigFn().geminiBridge ?? {}) };
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    await fs.mkdir(this.dataDir, { recursive: true });
    await fs.mkdir(this.getReportsDir(), { recursive: true });

    try {
      const raw = await fs.readFile(this.getTasksFilePath(), 'utf8');
      const parsed = JSON.parse(raw) as { tasks?: GeminiTaskRecord[] };
      let mutated = false;
      for (const record of parsed.tasks ?? []) {
        if (!record || typeof record.task_id !== 'string') continue;
        if (!isTerminalGeminiTaskStatus(record.status)) {
          record.status = 'interrupted';
          record.phase = 'interrupted_on_restart';
          record.finished_at = new Date().toISOString();
          record.error = record.error ?? 'Chat On Steroids restarted while this task was in progress; execution was not automatically re-submitted.';
          mutated = true;
        }
        this.tasks.set(record.task_id, record);
      }
      if (mutated) {
        await this.persistNow();
      }
    } catch {
      // Fresh install or missing file starts empty.
    }
  }

  private async persistNow(): Promise<void> {
    const ordered = Array.from(this.tasks.values())
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, MAX_STORED_TASKS);
    const payload = JSON.stringify({ version: 1, tasks: ordered }, null, 2);
    const target = this.getTasksFilePath();
    const tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`;

    this.persistChain = this.persistChain.then(async () => {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(tmp, payload, 'utf8');
      await fs.rename(tmp, target);
    }).catch((err) => {
      logWarn(`gemini-bridge: failed to persist tasks.json: ${redactGeminiText(String(err))}`);
    });
    await this.persistChain;
    this.emitChange();
  }

  listTasks(limit = 50): GeminiTaskRecord[] {
    return Array.from(this.tasks.values())
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, Math.max(1, Math.min(200, limit)));
  }

  getTask(taskId: string): GeminiTaskRecord | null {
    return this.tasks.get(taskId) ?? null;
  }

  async getStatus(options?: { runDoctor?: boolean }): Promise<GeminiBridgeStatus> {
    await this.init();
    const settings = this.getSettings();
    const host = this.guard.assertLoopbackHost(settings.host);
    const endpoint = `http://${host}:${settings.port}`;

    let health: GemLatchHealthPayload | null = null;
    let healthErr: string | null = null;
    try {
      health = await this.client.getHealth(settings);
    } catch (error) {
      healthErr = redactGeminiText(error instanceof Error ? error.message : String(error));
    }

    const doctor = options?.runDoctor && settings.enabled
      ? await this.client.runDoctor(settings, false).catch(() => null)
      : null;

    let geminiConnected: boolean | null = null;
    let geminiConnectionDetail = 'Not probed (run connection test or doctor to inspect Chrome CDP & Gemini Web tab).';
    if (doctor) {
      const loginCheck = doctor.checks.find((c) => c.name === 'gemini_login');
      const inputCheck = doctor.checks.find((c) => c.name === 'gemini_input');
      const cdpCheck = doctor.checks.find((c) => c.name === 'cdp_connection');
      if (loginCheck?.status === 'pass' && inputCheck?.status === 'pass') {
        geminiConnected = true;
        geminiConnectionDetail = inputCheck.detail;
      } else if (cdpCheck?.status === 'fail' || loginCheck?.status === 'fail' || inputCheck?.status === 'fail') {
        geminiConnected = false;
        geminiConnectionDetail = inputCheck?.detail || loginCheck?.detail || cdpCheck?.detail || 'Gemini Web is not ready.';
      } else {
        geminiConnected = null;
        geminiConnectionDetail = 'Gemini Web state could not be conclusively verified.';
      }
    } else if (!health) {
      geminiConnected = false;
      geminiConnectionDetail = 'GemLatch local gateway is unreachable.';
    }

    const active = this.activeTaskId ? this.tasks.get(this.activeTaskId) ?? null : null;
    const serviceState = health
      ? 'running'
      : this.client.getServiceState();

    return {
      enabled: settings.enabled,
      service_state: serviceState,
      service_reachable: health !== null,
      gemini_connected: geminiConnected,
      gemini_connection_detail: geminiConnectionDetail,
      gemlatch_version: health?.version ?? null,
      delegate_enabled: health?.delegate ?? null,
      shell_exec_enabled: health?.shell_exec ?? null,
      fs_mode: health?.fs_mode ?? null,
      current_workspace: health?.root ?? (settings.defaultWorkspace || null),
      active_task_id: active?.task_id ?? health?.active_task_id ?? null,
      active_task_status: active?.status ?? null,
      queued_count: this.queue.length,
      max_concurrency: GEMLATCH_UPSTREAM_MAX_CONCURRENCY,
      upstream_concurrency_limit: GEMLATCH_UPSTREAM_MAX_CONCURRENCY,
      capabilities: {
        readonly_analysis: settings.enabled && health !== null && health.delegate === true,
        write_delegation: settings.enabled && health !== null && health.delegate === true && !this.getConfigFn().readOnly,
        code_review: settings.enabled && health !== null && health.delegate === true,
        local_verification: true,
        worktree_isolation: settings.useWorktreeForWrite,
        true_remote_cancel: false
      },
      doctor_checks: doctor?.checks ?? [],
      last_error: health ? null : (this.client.getLastError() ?? healthErr),
      log_dir: this.client.getLogDir(),
      reports_dir: this.getReportsDir(),
      endpoint
    };
  }

  async submitDelegateTask(input: SubmitDelegateTaskInput): Promise<{ record: GeminiTaskRecord; deduplicated: boolean }> {
    await this.init();
    const config = this.getConfigFn();
    const settings = this.getSettings();
    if (!settings.enabled) {
      throw new GeminiPermissionError('BRIDGE_DISABLED', 'Gemini Bridge is disabled in Chat On Steroids settings.');
    }

    const taskText = input.task.trim();
    if (!taskText) {
      throw new Error('Task description must not be empty.');
    }

    const mode: GeminiTaskMode = input.mode ?? (settings.defaultReadOnly ? 'readonly' : 'write');
    this.guard.validateTaskMode(mode, config);

    const requestedWorkspace = (input.workspace?.trim() || settings.defaultWorkspace.trim());
    const validatedWorkspace = await this.guard.validateWorkspace(requestedWorkspace, config);
    const contextFiles = await this.guard.validateContextFiles(
      validatedWorkspace.realPath,
      input.context_files ?? []
    );
    const testCommands = this.guard.validateCommands(input.test_commands ?? [], {
      mode,
      config,
      approvedHighRisk: input.approved_high_risk === true
    });

    const timeoutSeconds = Math.max(
      30,
      Math.min(3600, Math.floor(input.timeout_seconds ?? settings.defaultTimeoutSeconds))
    );
    const collaborationMode: GeminiCollaborationMode = input.collaboration_mode
      ?? (mode === 'readonly' ? 'dual_parallel_analysis' : 'gpt_lead_gemini_exec');
    const acceptanceCriteria = (input.acceptance_criteria ?? []).map((s) => s.trim()).filter(Boolean);

    const dedupeKey = this.computeDedupeKey({
      idempotencyKey: input.idempotency_key,
      workspace: validatedWorkspace.lockKey,
      mode,
      task: taskText,
      acceptanceCriteria,
      testCommands,
      contextFiles
    });

    const existing = this.findActiveByDedupeKey(dedupeKey);
    if (existing) {
      return { record: existing, deduplicated: true };
    }

    const taskId = this.generateTaskId();
    const now = new Date().toISOString();
    const template = mode === 'readonly' ? 'recon' : (collaborationMode === 'gemini_subtask' && /test/i.test(taskText) ? 'test' : 'build');
    const constraints = mode === 'readonly'
      ? [
          'STRICT READ-ONLY MODE: Do NOT call safe_patch, rollback_last, or any mutating command.',
          'Return concrete file paths, line numbers, root-cause analysis, and structured findings.'
        ]
      : [
          'Stay strictly inside the assigned workspace.',
          'Do NOT run git commit or git push.',
          'Batch edits cleanly and report actual changed files and verification output.'
        ];

    const record: GeminiTaskRecord = {
      task_id: taskId,
      provider: 'gemlatch',
      collaboration_mode: collaborationMode,
      workspace: validatedWorkspace.realPath,
      effective_workspace: validatedWorkspace.realPath,
      worktree_path: null,
      mode,
      status: 'queued',
      phase: 'queued',
      task_preview: redactGeminiText(taskText).slice(0, 240),
      created_at: now,
      started_at: null,
      finished_at: null,
      duration_ms: null,
      summary: null,
      changed_files: [],
      diff_stat: null,
      test_results: [],
      verified_locally: false,
      review_result: null,
      report_path: null,
      log_path: this.client.getLogFilePath(),
      error: null,
      upstream_task_id: null,
      upstream_exit_code: null,
      chat_url: null,
      ui_mode: null,
      web_model: null,
      attempts: 0,
      cancel_info: null,
      dedupe_key: dedupeKey
    };

    const spec: QueuedExecutionSpec = {
      taskId,
      prompt: this.formatPrompt(taskText, collaborationMode, mode, acceptanceCriteria, contextFiles),
      workspace: validatedWorkspace.realPath,
      mode,
      collaborationMode,
      template,
      constraints,
      acceptanceCriteria,
      testCommands,
      contextFiles,
      timeoutSeconds,
      crossReview: mode === 'write' && (input.auto_review ?? settings.autoReview),
      useWorktree: mode === 'write' ? (input.use_worktree ?? settings.useWorktreeForWrite) : true,
      isReviewTask: false
    };

    this.tasks.set(taskId, record);
    this.queue.push(spec);
    await this.persistNow();
    void this.drainQueue();
    return { record, deduplicated: false };
  }

  async submitReviewTask(input: SubmitReviewTaskInput): Promise<{ record: GeminiTaskRecord; deduplicated: boolean }> {
    await this.init();
    const config = this.getConfigFn();
    const settings = this.getSettings();
    if (!settings.enabled) {
      throw new GeminiPermissionError('BRIDGE_DISABLED', 'Gemini Bridge is disabled in Chat On Steroids settings.');
    }

    const requestedWorkspace = (input.workspace?.trim() || settings.defaultWorkspace.trim());
    const validatedWorkspace = await this.guard.validateWorkspace(requestedWorkspace, config);
    const validatedFiles = await this.guard.validateContextFiles(validatedWorkspace.realPath, input.files ?? []);
    const focus: GeminiReviewFocusArea[] = input.focus && input.focus.length > 0
      ? input.focus
      : ['git_diff', 'security', 'performance', 'bugs', 'test_coverage', 'requirements'];

    const diffInfo = await getGitDiffSummary(validatedWorkspace.realPath, { files: validatedFiles, maxBytes: 32_768 });
    const promptLines = [
      'Perform an independent, strictly READ-ONLY code review.',
      `Focus areas: ${focus.join(', ')}.`,
      ...(validatedFiles.length > 0 ? [`Target files: ${validatedFiles.join(', ')}`] : ['Inspect current git diff and modified files.']),
      ...(input.requirements?.trim() ? [`Requirements to verify:\n${input.requirements.trim()}`] : []),
      ...(diffInfo.diffStat ? [`Current git diff --stat:\n${diffInfo.diffStat}`] : []),
      '',
      'Categorize every concrete finding using prefixes BLOCKER / WARNING / NIT with exact file paths and line numbers, and end with an explicit verdict: APPROVE or CHANGES_REQUESTED.'
    ];
    const prompt = promptLines.join('\n');
    const timeoutSeconds = Math.max(
      30,
      Math.min(3600, Math.floor(input.timeout_seconds ?? Math.min(300, settings.defaultTimeoutSeconds)))
    );

    const dedupeKey = this.computeDedupeKey({
      idempotencyKey: input.idempotency_key,
      workspace: validatedWorkspace.lockKey,
      mode: 'readonly',
      task: `review:${focus.join(',')}:${validatedFiles.join(',')}:${input.requirements ?? ''}`,
      acceptanceCriteria: [],
      testCommands: [],
      contextFiles: validatedFiles
    });
    const existing = this.findActiveByDedupeKey(dedupeKey);
    if (existing) {
      return { record: existing, deduplicated: true };
    }

    const taskId = this.generateTaskId();
    const now = new Date().toISOString();
    const record: GeminiTaskRecord = {
      task_id: taskId,
      provider: 'gemlatch',
      collaboration_mode: 'gpt_dev_gemini_review',
      workspace: validatedWorkspace.realPath,
      effective_workspace: validatedWorkspace.realPath,
      worktree_path: null,
      mode: 'readonly',
      status: 'queued',
      phase: 'queued_review',
      task_preview: `Code review (${focus.join(', ')})`.slice(0, 240),
      created_at: now,
      started_at: null,
      finished_at: null,
      duration_ms: null,
      summary: null,
      changed_files: diffInfo.changedFiles,
      diff_stat: diffInfo.diffStat || null,
      test_results: [],
      verified_locally: false,
      review_result: null,
      report_path: null,
      log_path: this.client.getLogFilePath(),
      error: null,
      upstream_task_id: null,
      upstream_exit_code: null,
      chat_url: null,
      ui_mode: null,
      web_model: null,
      attempts: 0,
      cancel_info: null,
      dedupe_key: dedupeKey
    };

    const spec: QueuedExecutionSpec = {
      taskId,
      prompt,
      workspace: validatedWorkspace.realPath,
      mode: 'readonly',
      collaborationMode: 'gpt_dev_gemini_review',
      template: 'review',
      constraints: [
        'STRICT READ-ONLY REVIEW: Do NOT edit files or execute mutating commands.',
        'Use git_diff, batch_read, and code_search only.'
      ],
      acceptanceCriteria: [],
      testCommands: [],
      contextFiles: validatedFiles,
      timeoutSeconds,
      crossReview: false,
      useWorktree: false, // Review needs to inspect uncommitted working-tree git diff in place, verified unchanged after.
      isReviewTask: true
    };

    this.tasks.set(taskId, record);
    this.queue.push(spec);
    await this.persistNow();
    void this.drainQueue();
    return { record, deduplicated: false };
  }

  async cancelTask(taskId: string): Promise<{ record: GeminiTaskRecord; cancel_info: GeminiCancelInfo }> {
    await this.init();
    const record = this.tasks.get(taskId);
    if (!record) {
      throw new Error(`Gemini task "${taskId}" not found.`);
    }

    const now = new Date().toISOString();
    if (isTerminalGeminiTaskStatus(record.status)) {
      const info: GeminiCancelInfo = record.cancel_info ?? {
        requested_at: now,
        queue_cancelled: false,
        gateway_cancelled: false,
        aborted_inflight: 0,
        delegate_process_stopped: false,
        remote_web_generation_stopped: false,
        note: `Task was already in terminal status "${record.status}".`
      };
      return { record, cancel_info: info };
    }

    // Case 1: still queued (never sent to Gemini Web) — true clean cancellation.
    const queueIndex = this.queue.findIndex((item) => item.taskId === taskId);
    if (queueIndex >= 0) {
      this.queue.splice(queueIndex, 1);
      const info: GeminiCancelInfo = {
        requested_at: now,
        queue_cancelled: true,
        gateway_cancelled: false,
        aborted_inflight: 0,
        delegate_process_stopped: false,
        remote_web_generation_stopped: true,
        note: 'Cancelled while queued before dispatch to GemLatch or Gemini Web.'
      };
      record.status = 'cancelled';
      record.phase = 'cancelled_in_queue';
      record.finished_at = now;
      record.cancel_info = info;
      await this.persistNow();
      return { record, cancel_info: info };
    }

    // Case 2: active running/verifying task — abort local subprocess + gateway task bus.
    const settings = this.getSettings();
    let gatewayCancelled = false;
    let abortedInflight = 0;

    if (record.upstream_task_id) {
      const res = await this.client.cancelTask(settings, record.upstream_task_id, true);
      gatewayCancelled = res.cancelled;
      abortedInflight = res.abortedInflight;
    } else {
      const aborted = await this.client.abortInflight(settings).catch(() => ({ cancelled: 0 }));
      abortedInflight = aborted.cancelled;
    }

    let delegateProcessStopped = false;
    if (this.activeTaskId === taskId && this.activeAbortController) {
      this.activeAbortController.abort();
      delegateProcessStopped = true;
    }

    const info: GeminiCancelInfo = {
      requested_at: now,
      queue_cancelled: false,
      gateway_cancelled: gatewayCancelled,
      aborted_inflight: abortedInflight,
      delegate_process_stopped: delegateProcessStopped,
      remote_web_generation_stopped: false,
      note:
        'Stopped local waiting, aborted GemLatch in-flight tool calls, and terminated the local delegate process. ' +
        'Because GemLatch cannot guarantee clicking Stop in Gemini Web, remote browser text generation may still finish its current turn without executing further local tools.'
    };
    record.status = 'cancelled';
    record.phase = 'cancelled';
    record.finished_at = now;
    record.duration_ms = record.started_at ? Math.max(0, Date.now() - Date.parse(record.started_at)) : null;
    record.cancel_info = info;
    this.guard.releaseWriteLock(record.effective_workspace, taskId);
    await this.persistNow();
    return { record, cancel_info: info };
  }

  /** Wait until all queued/running tasks finish (helper for tests & synchronous callers). */
  async waitForIdle(timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while ((this.processing || this.queue.length > 0 || this.activeTaskId !== null) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  getCompactResult(taskId: string): Record<string, unknown> {
    const record = this.tasks.get(taskId);
    if (!record) throw new Error(`Gemini task "${taskId}" not found.`);
    return buildCompactTaskResult(record);
  }

  async shutdown(): Promise<void> {
    if (this.activeAbortController) {
      this.activeAbortController.abort();
    }
    await this.client.stopService();
  }

  private async handleUnexpectedServiceExit(code: number | null, signal: NodeJS.Signals | null): Promise<void> {
    if (!this.activeTaskId) return;
    const record = this.tasks.get(this.activeTaskId);
    if (!record || isTerminalGeminiTaskStatus(record.status)) return;
    record.status = 'interrupted';
    record.phase = 'service_exited';
    record.finished_at = new Date().toISOString();
    record.duration_ms = record.started_at ? Math.max(0, Date.now() - Date.parse(record.started_at)) : null;
    record.error = `GemLatch process exited unexpectedly during task execution (code=${code ?? 'null'}, signal=${signal ?? 'null'}).`;
    this.activeAbortController?.abort();
    this.guard.releaseWriteLock(record.effective_workspace, record.task_id);
    await this.persistNow();
  }

  private async drainQueue(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        await this.executeTask(next);
      }
    } finally {
      this.processing = false;
    }
  }

  private async executeTask(spec: QueuedExecutionSpec): Promise<void> {
    const record = this.tasks.get(spec.taskId);
    if (!record || isTerminalGeminiTaskStatus(record.status)) return;

    const settings = this.getSettings();
    const startedMs = Date.now();
    this.activeTaskId = spec.taskId;
    const abortController = new AbortController();
    this.activeAbortController = abortController;

    let worktreeHandle: IsolatedWorktreeHandle | null = null;
    let effectiveWorkspace = spec.workspace;
    let writeLockAcquired = false;

    try {
      record.status = 'running';
      record.phase = 'preparing_workspace';
      record.started_at = new Date(startedMs).toISOString();
      await this.persistNow();

      // Workspace isolation:
      // - Readonly analysis on a Git repo uses a temporary detached worktree so writes can never touch main tree.
      // - Review tasks inspect uncommitted working-tree git diff in place, protected by baseline zero-change check.
      // - Write tasks acquire a workspace write lock; if useWorktree is on for a Git repo, isolate on a dedicated branch worktree.
      if (spec.mode === 'readonly' && spec.useWorktree && !spec.isReviewTask) {
        worktreeHandle = await createIsolatedWorktree(spec.workspace, this.getWorktreesDir(), spec.taskId, 'readonly');
        if (worktreeHandle) {
          effectiveWorkspace = worktreeHandle.worktreePath;
          record.worktree_path = worktreeHandle.worktreePath;
        }
      } else if (spec.mode === 'write') {
        if (spec.useWorktree) {
          worktreeHandle = await createIsolatedWorktree(spec.workspace, this.getWorktreesDir(), spec.taskId, 'write');
          if (worktreeHandle) {
            effectiveWorkspace = worktreeHandle.worktreePath;
            record.worktree_path = worktreeHandle.worktreePath;
          }
        }
        this.guard.acquireWriteLock(effectiveWorkspace, spec.taskId);
        writeLockAcquired = true;
      }

      record.effective_workspace = effectiveWorkspace;
      const baseline = await captureWorkspaceBaseline(effectiveWorkspace);

      // Ensure local GemLatch gateway is reachable (auto-start in managed_process mode).
      record.phase = 'connecting_gateway';
      await this.persistNow();
      let reachable = await this.client.getHealth(settings).then((h) => h.status === 'ok').catch(() => false);
      if (!reachable && settings.connectionMode === 'managed_process' && settings.executablePath.trim()) {
        const started = await this.client.startService(settings, effectiveWorkspace);
        reachable = started.started;
      }
      if (!reachable) {
        throw new Error(`GemLatch local gateway at ${settings.host}:${settings.port} is unreachable.`);
      }

      // Execute delegate with bounded retry ONLY for readonly transient connection/gateway failures.
      // Write tasks MUST NEVER be automatically re-submitted when outcome is ambiguous.
      const maxAttempts = spec.mode === 'readonly' ? 1 + MAX_READONLY_TRANSIENT_RETRIES : 1;
      let execResult = null;
      let rawReport = null;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (abortController.signal.aborted || isCancelledStatus(record)) break;
        record.attempts = attempt;
        record.phase = attempt === 1 ? 'delegating_to_gemini' : `retrying_readonly_attempt_${attempt}`;
        await this.persistNow();

        const switched = await this.client.switchWorkspace(settings, effectiveWorkspace);
        if (!switched.ok) {
          logWarn(`gemini-bridge: workspace switch note for ${spec.taskId}: ${switched.error}`);
        }

        const acceptanceForUpstream = spec.mode === 'write'
          ? spec.testCommands.filter((c) => c.startsWith('preset:'))
          : [];

        execResult = await this.client.runDelegate(
          settings,
          {
            localTaskId: spec.taskId,
            prompt: spec.prompt,
            workspace: effectiveWorkspace,
            template: spec.template,
            constraints: spec.constraints,
            acceptanceCriteria: spec.acceptanceCriteria,
            acceptanceCommands: acceptanceForUpstream,
            contextFiles: spec.contextFiles,
            timeoutSeconds: spec.timeoutSeconds,
            crossReview: spec.crossReview,
            uiMode: settings.uiMode || undefined,
            webModel: settings.webModel || undefined,
            mention: settings.mention
          },
          { signal: abortController.signal }
        );

        rawReport = parseGemLatchJsonOutput(execResult.stdout);
        if (rawReport?.task_id) record.upstream_task_id = rawReport.task_id;
        record.upstream_exit_code = execResult.exitCode;

        const transientFailure = spec.mode === 'readonly'
          && !abortController.signal.aborted
          && (execResult.exitCode === 10 || Boolean(execResult.spawnError && /ECONNREFUSED|ETIMEDOUT|EPIPE/i.test(execResult.spawnError)));

        if (!transientFailure || attempt >= maxAttempts) {
          break;
        }
        await new Promise((r) => setTimeout(r, this.retryDelayMs * attempt));
      }

      if (isTerminalGeminiTaskStatus(record.status) || abortController.signal.aborted) {
        if (!isTerminalGeminiTaskStatus(record.status)) {
          record.status = 'cancelled';
          record.phase = 'cancelled';
        }
        record.finished_at = record.finished_at ?? new Date().toISOString();
        record.duration_ms = Math.max(0, Date.now() - startedMs);
        await this.persistNow();
        return;
      }

      // Inspect upstream outcome.
      const exitCode = execResult?.exitCode ?? null;
      const mappedStatus = mapGemLatchExitCodeToStatus(exitCode, rawReport?.status);
      record.chat_url = rawReport?.chat_url ?? null;
      record.ui_mode = rawReport?.ui_mode ?? null;
      record.web_model = rawReport?.web_model ?? null;

      // Hard read-only enforcement check: prove zero modifications occurred.
      if (spec.mode === 'readonly') {
        const unchangedCheck = await verifyWorkspaceUnchanged(effectiveWorkspace, baseline);
        if (!unchangedCheck.unchanged) {
          record.status = 'failed';
          record.phase = 'readonly_violation';
          record.error = `Read-only integrity violation: unexpected file changes detected (${unchangedCheck.changedFiles.join(', ')}).`;
          record.changed_files = unchangedCheck.changedFiles;
          record.verified_locally = true;
          record.finished_at = new Date().toISOString();
          record.duration_ms = Math.max(0, Date.now() - startedMs);
          const persisted = await persistFullTaskReport({
            reportsDir: this.getReportsDir(),
            record,
            rawStdout: execResult?.stdout ?? '',
            rawStderr: execResult?.stderr ?? '',
            rawReport,
            gitDiff: '',
            testResults: []
          });
          record.report_path = persisted.reportPath;
          await this.persistNow();
          return;
        }
      }

      // Independent local verification phase (real git diff + real local test commands).
      record.status = 'verifying';
      record.phase = 'verifying_locally';
      await this.persistNow();

      const diffSummary = await getGitDiffSummary(effectiveWorkspace);
      const localTestResults: GeminiTestCommandResult[] = [];
      let allLocalTestsPassed = true;

      if (spec.mode === 'write' && settings.autoVerify && spec.testCommands.length > 0 && mappedStatus === 'completed') {
        for (const cmd of spec.testCommands) {
          if (abortController.signal.aborted) break;
          const res = await runLocalVerificationCommand(
            effectiveWorkspace,
            cmd,
            Math.min(180, spec.timeoutSeconds),
            abortController.signal
          );
          localTestResults.push(res);
          if (!res.passed) allLocalTestsPassed = false;
        }
      }

      record.changed_files = diffSummary.changedFiles.length > 0
        ? diffSummary.changedFiles
        : (rawReport?.changed_files ?? []);
      record.diff_stat = diffSummary.diffStat || null;
      record.test_results = localTestResults;
      record.verified_locally = true;

      const summaryText = rawReport?.summary
        ?? rawReport?.web_reply_excerpt
        ?? (execResult?.stdout ? redactGeminiText(execResult.stdout).slice(0, 1200) : null);
      record.summary = summaryText ? redactGeminiText(summaryText) : null;

      if (spec.isReviewTask || rawReport?.cross_review) {
        const reviewSource = [rawReport?.summary ?? '', rawReport?.web_reply_excerpt ?? ''].filter(Boolean).join('\n');
        record.review_result = parseStructuredReview(reviewSource, rawReport?.cross_review);
      }

      // Final truth-based status decision: never accept a model's "completed" claim if local tests failed.
      if (mappedStatus === 'completed' && !allLocalTestsPassed) {
        record.status = 'failed';
        record.phase = 'verification_failed';
        const failedCmds = localTestResults.filter((t) => !t.passed).map((t) => `${t.command} (exit=${t.exit_code})`).join('; ');
        record.error = `Local acceptance verification failed despite model completion report: ${failedCmds}`;
      } else {
        record.status = mappedStatus;
        record.phase = mappedStatus;
        if (mappedStatus !== 'completed') {
          record.error = redactGeminiText(
            rawReport?.error
              ?? rawReport?.blockers?.join('; ')
              ?? execResult?.spawnError
              ?? (execResult?.stderr?.trim() || `GemLatch exited with code ${exitCode ?? 'null'}`)
          );
        }
      }

      record.finished_at = new Date().toISOString();
      record.duration_ms = Math.max(0, Date.now() - startedMs);

      const persisted = await persistFullTaskReport({
        reportsDir: this.getReportsDir(),
        record,
        rawStdout: execResult?.stdout ?? '',
        rawStderr: execResult?.stderr ?? '',
        rawReport,
        gitDiff: diffSummary.diff,
        testResults: localTestResults
      });
      record.report_path = persisted.reportPath;
      await this.persistNow();
      logInfo(`gemini-bridge: task ${record.task_id} finished with status=${record.status} (${record.duration_ms}ms)`);
    } catch (error) {
      if (record.status !== 'cancelled') {
        record.status = record.status === 'interrupted' ? 'interrupted' : 'failed';
        record.phase = 'error';
        record.error = redactGeminiText(error instanceof Error ? error.message : String(error));
        record.finished_at = new Date().toISOString();
        record.duration_ms = Math.max(0, Date.now() - startedMs);
        const persisted = await persistFullTaskReport({
          reportsDir: this.getReportsDir(),
          record,
          rawStdout: '',
          rawStderr: record.error,
          rawReport: null,
          gitDiff: '',
          testResults: record.test_results
        }).catch(() => null);
        if (persisted) record.report_path = persisted.reportPath;
        await this.persistNow();
      }
    } finally {
      if (writeLockAcquired) {
        this.guard.releaseWriteLock(effectiveWorkspace, spec.taskId);
      }
      // Clean up temporary readonly worktree immediately; keep write worktree so user/GPT can inspect & merge.
      if (worktreeHandle && worktreeHandle.mode === 'readonly') {
        await removeIsolatedWorktree(worktreeHandle).catch(() => undefined);
      }
      if (this.activeTaskId === spec.taskId) {
        this.activeTaskId = null;
        this.activeAbortController = null;
      }
    }
  }

  private generateTaskId(): string {
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
    return `gem_${stamp}_${randomBytes(3).toString('hex')}`;
  }

  private computeDedupeKey(input: {
    idempotencyKey?: string;
    workspace: string;
    mode: GeminiTaskMode;
    task: string;
    acceptanceCriteria: string[];
    testCommands: string[];
    contextFiles: string[];
  }): string {
    if (input.idempotencyKey?.trim()) {
      return `key:${input.idempotencyKey.trim()}`;
    }
    return createHash('sha256')
      .update(JSON.stringify({
        workspace: input.workspace,
        mode: input.mode,
        task: input.task,
        acceptanceCriteria: input.acceptanceCriteria,
        testCommands: input.testCommands,
        contextFiles: input.contextFiles
      }))
      .digest('hex')
      .slice(0, 24);
  }

  private findActiveByDedupeKey(dedupeKey: string): GeminiTaskRecord | null {
    for (const record of this.tasks.values()) {
      if (record.dedupe_key === dedupeKey && !isTerminalGeminiTaskStatus(record.status)) {
        return record;
      }
    }
    return null;
  }

  private formatPrompt(
    task: string,
    collaborationMode: GeminiCollaborationMode,
    mode: GeminiTaskMode,
    acceptanceCriteria: string[],
    contextFiles: string[]
  ): string {
    const sections = [
      `[CoS Gemini Bridge | mode=${mode} | collaboration=${collaborationMode}]`,
      '',
      '## Task',
      task
    ];
    if (contextFiles.length > 0) {
      sections.push('', '## Context Files', ...contextFiles.map((f) => `- ${f}`));
    }
    if (acceptanceCriteria.length > 0) {
      sections.push('', '## Acceptance Criteria', ...acceptanceCriteria.map((c) => `- ${c}`));
    }
    return sections.join('\n');
  }
}
