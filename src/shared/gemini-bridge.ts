/**
 * Shared types and defaults for the optional Gemini Bridge (GemLatch integration).
 *
 * All capabilities remain strictly opt-in (`enabled: false` by default) so existing
 * CoS Core, Desktop, Worker, Goal and Loop workflows stay completely untouched.
 */

export const GEMINI_BRIDGE_TOOLS = [
  'gemini_status',
  'gemini_delegate',
  'gemini_task_status',
  'gemini_task_result',
  'gemini_cancel',
  'gemini_review'
] as const;

export type GeminiBridgeToolName = (typeof GEMINI_BRIDGE_TOOLS)[number];

export const GEMINI_TASK_STATUSES = [
  'queued',
  'running',
  'verifying',
  'completed',
  'failed',
  'cancelled',
  'timeout',
  'interrupted'
] as const;

export type GeminiTaskStatus = (typeof GEMINI_TASK_STATUSES)[number];

export const GEMINI_TASK_MODES = ['readonly', 'write'] as const;
export type GeminiTaskMode = (typeof GEMINI_TASK_MODES)[number];

export const GEMINI_COLLABORATION_MODES = [
  'gpt_lead_gemini_exec',
  'gpt_dev_gemini_review',
  'dual_parallel_analysis',
  'gemini_subtask'
] as const;

export type GeminiCollaborationMode = (typeof GEMINI_COLLABORATION_MODES)[number];

export const GEMINI_BRIDGE_CONNECTION_MODES = ['managed_process', 'external_http'] as const;
export type GeminiBridgeConnectionMode = (typeof GEMINI_BRIDGE_CONNECTION_MODES)[number];

export const GEMINI_REVIEW_FOCUS_AREAS = [
  'git_diff',
  'files',
  'security',
  'performance',
  'bugs',
  'test_coverage',
  'requirements'
] as const;

export type GeminiReviewFocusArea = (typeof GEMINI_REVIEW_FOCUS_AREAS)[number];

/** GemLatch v0.5.2 enforces one active task at a time on its local task bus (HTTP 409 on overlap). */
export const GEMLATCH_UPSTREAM_MAX_CONCURRENCY = 1;

export const DEFAULT_GEMINI_BRIDGE_HOST = '127.0.0.1';
export const DEFAULT_GEMINI_BRIDGE_PORT = 3006;
export const DEFAULT_GEMINI_BRIDGE_CDP_PORT = 9222;
export const DEFAULT_GEMINI_BRIDGE_TIMEOUT_SECONDS = 600;
export const MIN_GEMINI_BRIDGE_TIMEOUT_SECONDS = 30;
export const MAX_GEMINI_BRIDGE_TIMEOUT_SECONDS = 3600;

export interface GeminiBridgeSettings {
  /** Master switch. Off by default; disabling hides all `gemini_*` tools and refuses calls. */
  enabled: boolean;
  /** Absolute path to the standalone `gemlatch` executable (e.g. `gemlatch.exe`). */
  executablePath: string;
  /** Whether CoS spawns/stops `gemlatch` itself or talks to an already-running loopback daemon. */
  connectionMode: GeminiBridgeConnectionMode;
  /** Loopback-only host (`127.0.0.1` or `localhost`). Non-loopback hosts are rejected. */
  host: '127.0.0.1' | 'localhost';
  /** Local GemLatch HTTP port (default 3006, separate from CoS MCP/bridge ports). */
  port: number;
  /** Local Chrome CDP port for GemLatch `delegate` mode (default 9222). */
  cdpPort: number;
  /** Registered Custom MCP App name in Gemini Web (without leading `@`). */
  mention: string;
  /** Default approved workspace folder (optional; must reside inside CoS approved roots). */
  defaultWorkspace: string;
  /** Default per-task timeout in seconds (30..3600). */
  defaultTimeoutSeconds: number;
  /** Default delegation mode when omitted: true => `readonly`, false => `write`. */
  defaultReadOnly: boolean;
  /** Run an independent read-only cross-review after write tasks when changes exist. */
  autoReview: boolean;
  /** Run local post-task verification (git diff + authorized test commands) after write tasks. */
  autoVerify: boolean;
  /**
   * Requested max concurrent tasks. Always clamped to `GEMLATCH_UPSTREAM_MAX_CONCURRENCY` (1)
   * while upstream GemLatch enforces a single-active-task bus.
   */
  maxConcurrentTasks: number;
  /** Optional explicit allowlist.toml path outside workspaces; empty uses CoS-managed allowlist. */
  allowlistPath: string;
  /** Optional explicit secret.key path outside workspaces; empty uses `<userData>/gemini-bridge/secret.key`. */
  keyFilePath: string;
  /** Optional Gemini Web UI mode gate passed to `gemlatch delegate --ui-mode` (e.g. `task`). */
  uiMode: string;
  /** Optional candidate Gemini Web models passed to `--web-model` (e.g. `Pro,Thinking`). */
  webModel: string;
  /** Isolate write tasks inside a dedicated Git worktree when target workspace is a Git repo. */
  useWorktreeForWrite: boolean;
}

export const DEFAULT_GEMINI_BRIDGE: GeminiBridgeSettings = {
  enabled: false,
  executablePath: '',
  connectionMode: 'managed_process',
  host: DEFAULT_GEMINI_BRIDGE_HOST,
  port: DEFAULT_GEMINI_BRIDGE_PORT,
  cdpPort: DEFAULT_GEMINI_BRIDGE_CDP_PORT,
  mention: 'gemlatch',
  defaultWorkspace: '',
  defaultTimeoutSeconds: DEFAULT_GEMINI_BRIDGE_TIMEOUT_SECONDS,
  defaultReadOnly: true,
  autoReview: false,
  autoVerify: true,
  maxConcurrentTasks: GEMLATCH_UPSTREAM_MAX_CONCURRENCY,
  allowlistPath: '',
  keyFilePath: '',
  uiMode: '',
  webModel: '',
  useWorktreeForWrite: true
};

export interface GeminiTestCommandResult {
  command: string;
  passed: boolean;
  exit_code: number | null;
  timed_out: boolean;
  duration_ms: number;
  output_excerpt: string;
  source: 'local_verifier' | 'gemlatch_acceptance';
}

export interface GeminiReviewFinding {
  severity: 'blocker' | 'warning' | 'nit' | 'info';
  text: string;
}

export interface GeminiReviewResult {
  verdict: 'APPROVE' | 'CHANGES_REQUESTED' | 'NEEDS_REVIEW' | 'SKIPPED';
  blocker_count: number;
  warning_count: number;
  nit_count: number;
  summary: string;
  findings: GeminiReviewFinding[];
  review_task_id?: string | null;
  review_report_path?: string | null;
}

export interface GeminiCancelInfo {
  requested_at: string;
  queue_cancelled: boolean;
  gateway_cancelled: boolean;
  aborted_inflight: number;
  delegate_process_stopped: boolean;
  /** GemLatch cannot guarantee stopping remote Gemini Web text generation once dispatched. */
  remote_web_generation_stopped: boolean;
  note: string;
}

export interface GeminiTaskRecord {
  task_id: string;
  provider: 'gemlatch';
  collaboration_mode: GeminiCollaborationMode;
  workspace: string;
  effective_workspace: string;
  worktree_path: string | null;
  mode: GeminiTaskMode;
  status: GeminiTaskStatus;
  phase: string;
  task_preview: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  summary: string | null;
  changed_files: string[];
  diff_stat: string | null;
  test_results: GeminiTestCommandResult[];
  verified_locally: boolean;
  review_result: GeminiReviewResult | null;
  report_path: string | null;
  log_path: string | null;
  error: string | null;
  upstream_task_id: string | null;
  upstream_exit_code: number | null;
  chat_url: string | null;
  ui_mode: string | null;
  web_model: string | null;
  attempts: number;
  cancel_info: GeminiCancelInfo | null;
  dedupe_key: string;
}

export type GeminiServiceState = 'stopped' | 'starting' | 'running' | 'error';

export interface GeminiDoctorCheck {
  name: string;
  status: 'pass' | 'warn' | 'fail' | 'skip';
  detail: string;
  hint?: string;
}

export interface GeminiBridgeStatus {
  enabled: boolean;
  service_state: GeminiServiceState;
  service_reachable: boolean;
  /** `true` if Chrome CDP + Gemini tab + logged-in input passed; `false` if proven failed; `null` if unknown/unprobed. */
  gemini_connected: boolean | null;
  gemini_connection_detail: string;
  gemlatch_version: string | null;
  delegate_enabled: boolean | null;
  shell_exec_enabled: boolean | null;
  fs_mode: string | null;
  current_workspace: string | null;
  active_task_id: string | null;
  active_task_status: GeminiTaskStatus | null;
  queued_count: number;
  max_concurrency: number;
  upstream_concurrency_limit: number;
  capabilities: {
    readonly_analysis: boolean;
    write_delegation: boolean;
    code_review: boolean;
    local_verification: boolean;
    worktree_isolation: boolean;
    true_remote_cancel: false;
  };
  doctor_checks: GeminiDoctorCheck[];
  last_error: string | null;
  log_dir: string | null;
  reports_dir: string | null;
  endpoint: string;
}

export function isTerminalGeminiTaskStatus(status: GeminiTaskStatus): boolean {
  return status === 'completed'
    || status === 'failed'
    || status === 'cancelled'
    || status === 'timeout'
    || status === 'interrupted';
}

export function normalizeGeminiBridgeHost(host: string | undefined): '127.0.0.1' | 'localhost' {
  const trimmed = (host ?? '').trim().toLowerCase();
  if (trimmed === 'localhost') return 'localhost';
  return '127.0.0.1';
}

export function clampGeminiConcurrency(requested: number | undefined): number {
  const n = typeof requested === 'number' && Number.isFinite(requested) ? Math.floor(requested) : 1;
  return Math.max(1, Math.min(GEMLATCH_UPSTREAM_MAX_CONCURRENCY, n));
}
