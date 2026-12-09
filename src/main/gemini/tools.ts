/**
 * MCP tool registration for Gemini Bridge on the CoS Core surface.
 *
 * Registers 6 unified tools when `config.geminiBridge.enabled === true` (and never on
 * `buildGeminiCoreServer` to prevent recursion):
 * - gemini_status
 * - gemini_delegate
 * - gemini_task_status
 * - gemini_task_result
 * - gemini_cancel
 * - gemini_review
 */

import { z } from 'zod';
import {
  GEMINI_COLLABORATION_MODES,
  GEMINI_REVIEW_FOCUS_AREAS,
  GEMINI_TASK_MODES,
  MAX_GEMINI_BRIDGE_TIMEOUT_SECONDS,
  MIN_GEMINI_BRIDGE_TIMEOUT_SECONDS
} from '../../shared/gemini-bridge.js';
import { getConfig } from '../config.js';
import { fail, guard, ok, type SurfaceRegistrar } from '../mcp/kernel.js';
import { toolDeclaration } from '../mcp/tool-declarations.js';
import { getGeminiBridgeManager } from './index.js';
import { GeminiPermissionError } from './permission-guard.js';
import { redactGeminiText } from './result-parser.js';

function checkEnabled(): ReturnType<typeof fail> | null {
  if (!getConfig().geminiBridge?.enabled) {
    return fail('TOOL_DISABLED: Gemini Bridge is disabled. Enable it in Settings → Gemini Bridge and retry.');
  }
  return null;
}

function formatBridgeError(error: unknown): ReturnType<typeof fail> {
  if (error instanceof GeminiPermissionError) {
    return fail(`${error.code}: ${redactGeminiText(error.message)}`);
  }
  const message = error instanceof Error ? error.message : String(error);
  return fail(`GEMINI_BRIDGE_ERROR: ${redactGeminiText(message)}`);
}

const geminiStatusInputSchema = z.object({
  run_doctor: z.boolean().optional().describe(
    'When true, invokes `gemlatch doctor` to probe Chrome CDP and Gemini Web readiness (takes a few seconds).'
  )
});

const geminiDelegateInputSchema = z.object({
  task: z.string().min(1).max(32_000).describe('Detailed task instructions for Gemini.'),
  workspace: z.string().min(1).max(4096).optional().describe(
    'Approved local project path (virtual `/root/...` or native path inside an approved folder). Omit to use the configured default workspace.'
  ),
  mode: z.enum(GEMINI_TASK_MODES).optional().describe(
    'Execution mode: `readonly` (default; isolated read-only analysis) or `write` (isolated edits + verification).'
  ),
  collaboration_mode: z.enum(GEMINI_COLLABORATION_MODES).optional().describe(
    'Multi-model collaboration pattern: `gpt_lead_gemini_exec`, `gpt_dev_gemini_review`, `dual_parallel_analysis`, or `gemini_subtask`.'
  ),
  acceptance_criteria: z.array(z.string().min(1).max(1000)).max(20).optional().describe(
    'Human-readable acceptance conditions that Gemini must satisfy.'
  ),
  test_commands: z.array(z.string().min(1).max(500)).max(10).optional().describe(
    'Validated test commands executed locally for real verification (e.g. `node --test` or `preset:node_test`).'
  ),
  timeout_seconds: z.number().int().min(MIN_GEMINI_BRIDGE_TIMEOUT_SECONDS).max(MAX_GEMINI_BRIDGE_TIMEOUT_SECONDS).optional().describe(
    'Per-task timeout in seconds (30–3600).'
  ),
  context_files: z.array(z.string().min(1).max(512)).max(40).optional().describe(
    'Workspace-relative files Gemini should inspect first (checked against traversal and sensitive-file blocks).'
  ),
  auto_review: z.boolean().optional().describe(
    'When true on a write task, run an independent read-only cross-review session after completion.'
  ),
  use_worktree: z.boolean().optional().describe(
    'When true on a write task in a Git repo, isolate edits in a dedicated Git worktree to prevent concurrent write conflicts.'
  ),
  approved_high_risk: z.boolean().optional().describe(
    'Must be explicitly set to true only after the user has separately authorized a high-risk command (e.g. DB/deploy/delete/git push).'
  ),
  idempotency_key: z.string().min(1).max(128).optional().describe(
    'Optional caller-supplied deduplication key to prevent accidental duplicate submission.'
  )
});

const geminiTaskIdInputSchema = z.object({
  task_id: z.string().min(1).max(128).describe('Unique Gemini Bridge task ID returned by `gemini_delegate` or `gemini_review`.')
});

const geminiReviewInputSchema = z.object({
  workspace: z.string().min(1).max(4096).optional().describe(
    'Approved local project path to review. Omit to use the configured default workspace.'
  ),
  focus: z.array(z.enum(GEMINI_REVIEW_FOCUS_AREAS)).min(1).max(7).optional().describe(
    'Review dimensions: `git_diff`, `files`, `security`, `performance`, `bugs`, `test_coverage`, `requirements`.'
  ),
  files: z.array(z.string().min(1).max(512)).max(40).optional().describe(
    'Optional workspace-relative files to focus the read-only review on.'
  ),
  requirements: z.string().max(16_000).optional().describe(
    'Original requirements or acceptance expectations to verify the code against.'
  ),
  timeout_seconds: z.number().int().min(MIN_GEMINI_BRIDGE_TIMEOUT_SECONDS).max(MAX_GEMINI_BRIDGE_TIMEOUT_SECONDS).optional().describe(
    'Review timeout in seconds (30–3600).'
  ),
  idempotency_key: z.string().min(1).max(128).optional().describe(
    'Optional deduplication key.'
  )
});

export function registerGeminiBridgeTools(reg: SurfaceRegistrar): void {
  reg.register(
    'gemini_status',
    toolDeclaration('gemini_status', () => ({
      title: 'Gemini Bridge status',
      description:
        'Check the status of the local GemLatch service, Gemini Web readiness (when probed), version, active/queued tasks, capabilities, and current workspace.',
      inputSchema: geminiStatusInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    })),
    (input) =>
      guard('gemini_status', async () => {
        const disabled = checkEnabled();
        if (disabled) return disabled;
        try {
          const status = await getGeminiBridgeManager().getStatus({ runDoctor: input.run_doctor === true });
          return ok(JSON.stringify(status, null, 2));
        } catch (error) {
          return formatBridgeError(error);
        }
      })
  );

  reg.register(
    'gemini_delegate',
    toolDeclaration('gemini_delegate', () => ({
      title: 'Delegate task to Gemini',
      description:
        'Submit a development or analysis task to Gemini via local GemLatch. Defaults to `readonly` mode. Enforces approved-workspace containment, sensitive-file blocking, sequential single-task queuing, worktree isolation, and local post-task verification.',
      inputSchema: geminiDelegateInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    })),
    (input) =>
      guard('gemini_delegate', async () => {
        const disabled = checkEnabled();
        if (disabled) return disabled;
        try {
          const { record, deduplicated } = await getGeminiBridgeManager().submitDelegateTask(input);
          return ok(JSON.stringify({
            task_id: record.task_id,
            status: record.status,
            mode: record.mode,
            collaboration_mode: record.collaboration_mode,
            workspace: record.workspace,
            deduplicated,
            note: deduplicated
              ? 'An identical active task is already queued or running; returning existing task_id.'
              : 'Task accepted into Gemini Bridge queue. Poll `gemini_task_status` and fetch final output with `gemini_task_result`.'
          }, null, 2));
        } catch (error) {
          return formatBridgeError(error);
        }
      })
  );

  reg.register(
    'gemini_task_status',
    toolDeclaration('gemini_task_status', () => ({
      title: 'Check Gemini task status',
      description: 'Query current status, phase, timing, and progress metadata of a delegated Gemini task.',
      inputSchema: geminiTaskIdInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    })),
    (input) =>
      guard('gemini_task_status', async () => {
        const disabled = checkEnabled();
        if (disabled) return disabled;
        const manager = getGeminiBridgeManager();
        await manager.init();
        const record = manager.getTask(input.task_id);
        if (!record) return fail(`TASK_NOT_FOUND: Gemini task "${input.task_id}" does not exist.`);
        return ok(JSON.stringify({
          task_id: record.task_id,
          status: record.status,
          phase: record.phase,
          mode: record.mode,
          collaboration_mode: record.collaboration_mode,
          workspace: record.workspace,
          worktree_path: record.worktree_path,
          created_at: record.created_at,
          started_at: record.started_at,
          finished_at: record.finished_at,
          duration_ms: record.duration_ms,
          attempts: record.attempts,
          upstream_task_id: record.upstream_task_id,
          verified_locally: record.verified_locally,
          report_path: record.report_path,
          error: record.error
        }, null, 2));
      })
  );

  reg.register(
    'gemini_task_result',
    toolDeclaration('gemini_task_result', () => ({
      title: 'Get Gemini task result',
      description:
        'Retrieve the compact structured result, real changed files, local test verification results, review summary, and local full-report path of a Gemini task.',
      inputSchema: geminiTaskIdInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    })),
    (input) =>
      guard('gemini_task_result', async () => {
        const disabled = checkEnabled();
        if (disabled) return disabled;
        try {
          const manager = getGeminiBridgeManager();
          await manager.init();
          return ok(JSON.stringify(manager.getCompactResult(input.task_id), null, 2));
        } catch (error) {
          return formatBridgeError(error);
        }
      })
  );

  reg.register(
    'gemini_cancel',
    toolDeclaration('gemini_cancel', () => ({
      title: 'Cancel Gemini task',
      description:
        'Cancel a queued or running Gemini task. Clearly distinguishes between cancelling a queued task before dispatch vs stopping local waiting & GemLatch in-flight tools while remote Gemini Web text generation may still finish.',
      inputSchema: geminiTaskIdInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    })),
    (input) =>
      guard('gemini_cancel', async () => {
        const disabled = checkEnabled();
        if (disabled) return disabled;
        try {
          const { record, cancel_info } = await getGeminiBridgeManager().cancelTask(input.task_id);
          return ok(JSON.stringify({
            task_id: record.task_id,
            status: record.status,
            cancel_info
          }, null, 2));
        } catch (error) {
          return formatBridgeError(error);
        }
      })
  );

  reg.register(
    'gemini_review',
    toolDeclaration('gemini_review', () => ({
      title: 'Delegate read-only code review to Gemini',
      description:
        'Delegate an independent, strictly read-only code review to Gemini covering Git diff, specified files, security, performance, potential bugs, test coverage, and requirement alignment.',
      inputSchema: geminiReviewInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    })),
    (input) =>
      guard('gemini_review', async () => {
        const disabled = checkEnabled();
        if (disabled) return disabled;
        try {
          const { record, deduplicated } = await getGeminiBridgeManager().submitReviewTask(input);
          return ok(JSON.stringify({
            task_id: record.task_id,
            status: record.status,
            mode: record.mode,
            collaboration_mode: record.collaboration_mode,
            workspace: record.workspace,
            deduplicated,
            note: 'Independent read-only review queued. Poll `gemini_task_status` and read structured findings via `gemini_task_result`.'
          }, null, 2));
        } catch (error) {
          return formatBridgeError(error);
        }
      })
  );
}
