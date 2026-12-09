/**
 * Git inspection, isolated worktree management, and local test verification for Gemini Bridge.
 *
 * - Provides true filesystem/Git truth (never trusts a model's self-reported pass/diff).
 * - Isolates write tasks in dedicated Git worktrees when enabled so GPT and Gemini
 *   cannot concurrently write to the same working tree.
 * - Isolates readonly tasks on Git repositories in temporary detached worktrees
 *   so any unexpected mutation attempt can never touch the user's working tree.
 */

import { execFile, spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { GeminiTestCommandResult } from '../../shared/gemini-bridge.js';
import { redactSecretText } from '../redaction.js';

const execFileAsync = promisify(execFile);

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0'
};

const MAX_GIT_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_TEST_EXCERPT_CHARS = 4000;

async function runGit(cwd: string, args: string[], timeoutMs = 15_000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      env: GIT_ENV,
      timeout: timeoutMs,
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
      windowsHide: true
    });
    return { ok: true, stdout: stdout ?? '', stderr: stderr ?? '' };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr: typeof err.stderr === 'string' ? err.stderr : (err.message ?? String(error))
    };
  }
}

export async function isGitRepository(dir: string): Promise<boolean> {
  const res = await runGit(dir, ['rev-parse', '--is-inside-work-tree']);
  return res.ok && res.stdout.trim() === 'true';
}

export async function getGitHead(dir: string): Promise<string | null> {
  const res = await runGit(dir, ['rev-parse', '--short', 'HEAD']);
  const value = res.stdout.trim();
  return res.ok && value ? value : null;
}

export async function getGitStatusPorcelain(dir: string): Promise<string[]> {
  const res = await runGit(dir, ['status', '--porcelain', '--untracked-files=all']);
  if (!res.ok) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0 && !line.includes('.mcp-trash'));
}

export function extractChangedFilesFromPorcelain(lines: readonly string[]): string[] {
  const files: string[] = [];
  for (const line of lines) {
    if (line.length < 4) continue;
    const rawPath = line.slice(3).trim();
    if (!rawPath || rawPath.startsWith('.mcp-trash')) continue;
    const arrow = rawPath.indexOf(' -> ');
    const file = arrow >= 0 ? rawPath.slice(arrow + 4).trim() : rawPath;
    if (file && !files.includes(file)) files.push(file);
  }
  return files;
}

export async function getGitDiffSummary(
  dir: string,
  options?: { files?: readonly string[]; maxBytes?: number }
): Promise<{ diff: string; diffStat: string; changedFiles: string[]; truncated: boolean }> {
  const isRepo = await isGitRepository(dir);
  if (!isRepo) {
    return { diff: '', diffStat: '', changedFiles: [], truncated: false };
  }
  const pathArgs = options?.files && options.files.length > 0 ? ['--', ...options.files] : [];
  const [statusLines, statRes, diffRes] = await Promise.all([
    getGitStatusPorcelain(dir),
    runGit(dir, ['diff', '--stat', '--no-ext-diff', '--no-color', 'HEAD', ...pathArgs]),
    runGit(dir, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', 'HEAD', ...pathArgs])
  ]);
  const maxBytes = options?.maxBytes ?? 256 * 1024;
  const rawDiff = redactSecretText(diffRes.ok ? diffRes.stdout : '');
  const truncated = Buffer.byteLength(rawDiff, 'utf8') > maxBytes;
  const diff = truncated ? rawDiff.slice(0, maxBytes) + '\n[diff truncated]' : rawDiff;
  return {
    diff,
    diffStat: redactSecretText(statRes.ok ? statRes.stdout.trim() : ''),
    changedFiles: extractChangedFilesFromPorcelain(statusLines),
    truncated
  };
}

export interface IsolatedWorktreeHandle {
  repoDir: string;
  worktreePath: string;
  branchName: string | null;
  mode: 'readonly' | 'write';
}

/**
 * Creates an isolated Git worktree under `worktreeRootDir/<taskId>`.
 * For `readonly` tasks, uses `--detach HEAD` so no branch is created.
 * For `write` tasks, uses a task-specific branch `gemini/<taskId>` if possible,
 * falling back to `--detach HEAD` if branch creation fails.
 */
export async function createIsolatedWorktree(
  repoDir: string,
  worktreeRootDir: string,
  taskId: string,
  mode: 'readonly' | 'write'
): Promise<IsolatedWorktreeHandle | null> {
  if (!(await isGitRepository(repoDir))) return null;
  const head = await getGitHead(repoDir);
  if (!head) return null;

  await fs.mkdir(worktreeRootDir, { recursive: true });
  const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const worktreePath = path.join(worktreeRootDir, safeId);

  if (mode === 'write') {
    const branchName = `gemini/${safeId}`;
    const res = await runGit(repoDir, ['worktree', 'add', '-b', branchName, worktreePath, 'HEAD'], 30_000);
    if (res.ok) {
      return { repoDir, worktreePath, branchName, mode };
    }
  }

  const detachRes = await runGit(repoDir, ['worktree', 'add', '--detach', worktreePath, 'HEAD'], 30_000);
  if (!detachRes.ok) return null;
  return { repoDir, worktreePath, branchName: null, mode };
}

export async function removeIsolatedWorktree(handle: IsolatedWorktreeHandle): Promise<void> {
  await runGit(handle.repoDir, ['worktree', 'remove', '--force', handle.worktreePath], 20_000);
  await fs.rm(handle.worktreePath, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * Computes a lightweight snapshot of a directory's Git status (or top-level file mtimes/sizes
 * for non-Git folders) so readonly tasks can prove zero unauthorized modifications occurred.
 */
export async function captureWorkspaceBaseline(dir: string): Promise<{ isGit: boolean; signature: string }> {
  if (await isGitRepository(dir)) {
    const [head, status] = await Promise.all([getGitHead(dir), getGitStatusPorcelain(dir)]);
    return { isGit: true, signature: JSON.stringify({ head, status }) };
  }
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const items: string[] = [];
  for (const entry of entries) {
    if (entry.name === '.mcp-trash' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    const stat = await fs.lstat(full).catch(() => null);
    if (stat) items.push(`${entry.name}:${stat.size}:${Math.floor(stat.mtimeMs)}`);
  }
  items.sort();
  return { isGit: false, signature: items.join('|') };
}

export async function verifyWorkspaceUnchanged(
  dir: string,
  baseline: { isGit: boolean; signature: string }
): Promise<{ unchanged: boolean; changedFiles: string[] }> {
  const after = await captureWorkspaceBaseline(dir);
  if (after.signature === baseline.signature) {
    return { unchanged: true, changedFiles: [] };
  }
  const changedFiles = baseline.isGit ? extractChangedFilesFromPorcelain(await getGitStatusPorcelain(dir)) : ['<workspace modified>'];
  return { unchanged: false, changedFiles };
}

function sanitizeEnvForLocalTest(): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {};
  const secretKeyPattern = /(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|COOKIE|PRIVATE_KEY|CREDENTIAL)/i;
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (secretKeyPattern.test(k)) continue;
    safe[k] = v;
  }
  return safe;
}

/**
 * Executes an already-validated command locally inside `cwd` and returns real exit code
 * and redacted bounded output. Never trusts model self-reports.
 */
export async function runLocalVerificationCommand(
  cwd: string,
  command: string,
  timeoutSec: number,
  signal?: AbortSignal
): Promise<GeminiTestCommandResult> {
  const started = Date.now();
  const effectiveCmd = command.startsWith('preset:') ? mapPresetToCommand(command) : command;
  if (!effectiveCmd) {
    return {
      command,
      passed: false,
      exit_code: null,
      timed_out: false,
      duration_ms: 0,
      output_excerpt: `Unsupported local verification preset: ${command}`,
      source: 'local_verifier'
    };
  }

  return new Promise<GeminiTestCommandResult>((resolve) => {
    const isWin = process.platform === 'win32';
    const child = isWin
      ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', effectiveCmd], {
          cwd,
          env: sanitizeEnvForLocalTest(),
          windowsHide: true
        })
      : spawn('sh', ['-c', effectiveCmd], {
          cwd,
          env: sanitizeEnvForLocalTest()
        });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const append = (buf: Buffer, target: 'out' | 'err'): void => {
      const chunk = buf.toString('utf8');
      if (target === 'out' && stdout.length < 32_768) stdout += chunk;
      if (target === 'err' && stderr.length < 32_768) stderr += chunk;
    };

    child.stdout?.on('data', (d: Buffer) => append(d, 'out'));
    child.stderr?.on('data', (d: Buffer) => append(d, 'err'));

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, Math.max(1000, timeoutSec * 1000));
    timer.unref?.();

    const onAbort = (): void => {
      child.kill();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (code: number | null, errMsg?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const combined = redactSecretText(
        [stdout.trim(), stderr.trim(), errMsg ?? ''].filter(Boolean).join('\n')
      );
      const excerpt = combined.length > MAX_TEST_EXCERPT_CHARS
        ? combined.slice(0, 1000) + '\n...[truncated]...\n' + combined.slice(-2800)
        : combined;
      resolve({
        command,
        passed: !timedOut && code === 0,
        exit_code: code,
        timed_out: timedOut,
        duration_ms: Date.now() - started,
        output_excerpt: excerpt,
        source: 'local_verifier'
      });
    };

    child.on('error', (error) => finish(null, error.message));
    child.on('close', (code) => finish(code));
  });
}

function mapPresetToCommand(presetSpec: string): string | null {
  const name = presetSpec.slice('preset:'.length).trim();
  switch (name) {
    case 'node_test':
      return 'node --test';
    case 'git_readonly':
      return 'git status --short';
    case 'cargo_check':
      return 'cargo check --message-format=short';
    case 'cargo_test':
      return 'cargo test';
    case 'npm_test':
      return 'npm test';
    default:
      return null;
  }
}
