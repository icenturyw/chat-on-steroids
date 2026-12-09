/**
 * Security & permission guard for Gemini Bridge.
 *
 * Enforces CoS approved-root containment (including realpath / NTFS junction / symlink
 * escape detection), sensitive-file blocking, command policy and high-risk operation gates,
 * read-only mode enforcement, and per-workspace write locking.
 *
 * Note: Path allowlists and allowlist.toml presets are application-level boundaries,
 * NOT a complete OS kernel sandbox.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Config, Root } from '../../shared/types.js';
import type { GeminiTaskMode } from '../../shared/gemini-bridge.js';
import { evaluateCommandAllowlist } from '../../shared/command-allowlist.js';
import { isContained, nativePathIdentity, resolvePath, SandboxError } from '../sandbox.js';
import { rawRealpathNative } from '../rawfs.js';

export type GeminiPermissionErrorCode =
  | 'BRIDGE_DISABLED'
  | 'WORKSPACE_NOT_APPROVED'
  | 'WORKSPACE_NOT_FOUND'
  | 'REMOTE_WORKSPACE_FORBIDDEN'
  | 'PATH_ESCAPE_DETECTED'
  | 'SENSITIVE_FILE_BLOCKED'
  | 'READONLY_POLICY_VIOLATION'
  | 'COMMAND_NOT_ALLOWED'
  | 'HIGH_RISK_APPROVAL_REQUIRED'
  | 'WRITE_LOCK_CONFLICT'
  | 'INVALID_LOOPBACK_HOST';

export class GeminiPermissionError extends Error {
  readonly code: GeminiPermissionErrorCode;

  constructor(code: GeminiPermissionErrorCode, message: string) {
    super(message);
    this.name = 'GeminiPermissionError';
    this.code = code;
  }
}

const SENSITIVE_BASENAME_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /^secret\.key$/i,
  /^secrets\.bin$/i,
  /^allowlist(?:\.[^.]+)?\.toml$/i,
  /^current-mcp-url\.txt$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
  /^\.(?:npmrc|netrc|pypirc|dockercfg)$/i,
  /^(?:credentials|service[-_]?account.*)\.json$/i
];

const SENSITIVE_RELATIVE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.git\/config$/i,
  /(?:^|\/)\.aws\/credentials$/i,
  /(?:^|\/)\.ssh\/.+$/i,
  /(?:^|\/)\.runtime\/secret\.key$/i
];

interface HighRiskRule {
  category: string;
  pattern: RegExp;
}

const HIGH_RISK_COMMAND_RULES: readonly HighRiskRule[] = [
  { category: 'git_push_or_history_rewrite', pattern: /\bgit\s+(?:push|reset\s+--hard|clean\s+-[a-z]*f)/i },
  { category: 'destructive_delete', pattern: /\b(?:rm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r|del\s+\/[a-z]*s|rmdir\s+\/[a-z]*s|remove-item\b[^\r\n]*-recurse|format\s+[a-z]:)/i },
  { category: 'database_mutation', pattern: /\b(?:drop\s+(?:database|schema|table)|truncate\s+table|psql|mysql|mongosh|sqlite3\b[^\r\n]*drop|redis-cli\b[^\r\n]*flush)/i },
  { category: 'deployment_or_remote_server', pattern: /\b(?:kubectl\s+(?:apply|delete|patch|scale)|terraform\s+(?:apply|destroy)|helm\s+(?:install|upgrade|uninstall)|docker\s+push|ssh\s+|scp\s+|rsync\s+)/i },
  { category: 'shell_privilege_or_network_pipe', pattern: /\b(?:sudo\s+|runas\b|curl\b[^\r\n]*\|\s*(?:sh|bash|pwsh|powershell)|iwr\b[^\r\n]*\|\s*iex)/i }
];

const READONLY_COMMAND_PREFIXES: readonly RegExp[] = [
  /^git\s+(?:status|diff|log|show|branch|rev-parse)\b/i,
  /^preset:(?:git_readonly|cargo_check|tsc_check|eslint_check)$/i
];

async function canonicalPath(target: string): Promise<string> {
  return process.platform === 'win32' ? rawRealpathNative(target) : fs.realpath(target);
}

export function isSensitiveRelativePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const base = path.posix.basename(normalized);
  if (SENSITIVE_BASENAME_PATTERNS.some((re) => re.test(base))) return true;
  if (SENSITIVE_RELATIVE_PATTERNS.some((re) => re.test(normalized))) return true;
  return false;
}

export function detectHighRiskCommand(command: string): string | null {
  const trimmed = command.trim();
  for (const rule of HIGH_RISK_COMMAND_RULES) {
    if (rule.pattern.test(trimmed)) return rule.category;
  }
  return null;
}

export interface ValidatedWorkspace {
  /** Canonical real path on local disk. */
  realPath: string;
  /** Normalized virtual path under CoS roots. */
  virtualPath: string;
  /** Matching CoS approved root. */
  root: Root;
  /** Case/platform normalized identity used for locking. */
  lockKey: string;
}

export interface ValidateCommandOptions {
  mode: GeminiTaskMode;
  config: Config;
  approvedHighRisk?: boolean;
}

export class GeminiPermissionGuard {
  private readonly writeLocks = new Map<string, { taskId: string; acquiredAt: string }>();

  /** Ensures only loopback addresses are accepted for GemLatch local HTTP/CDP access. */
  assertLoopbackHost(host: string): '127.0.0.1' | 'localhost' {
    const normalized = host.trim().toLowerCase();
    if (normalized === '127.0.0.1' || normalized === 'localhost') {
      return normalized;
    }
    throw new GeminiPermissionError(
      'INVALID_LOOPBACK_HOST',
      `GemLatch local endpoint must be loopback (127.0.0.1 or localhost); rejected "${host}".`
    );
  }

  /**
   * Validates that `requestedWorkspace` resolves inside one of CoS's currently approved local roots,
   * exists as a directory, and does not escape via symlinks or Windows NTFS junctions.
   */
  async validateWorkspace(
    requestedWorkspace: string,
    config: Config
  ): Promise<ValidatedWorkspace> {
    const trimmed = requestedWorkspace.trim();
    if (!trimmed) {
      throw new GeminiPermissionError(
        'WORKSPACE_NOT_APPROVED',
        'Workspace path is required and must be inside an approved Chat On Steroids folder.'
      );
    }
    if (trimmed.includes('\0')) {
      throw new GeminiPermissionError('PATH_ESCAPE_DETECTED', 'Workspace path contains a null byte.');
    }

    const localRoots = config.roots.filter((r) => !r.remote);
    if (localRoots.length === 0) {
      throw new GeminiPermissionError(
        'WORKSPACE_NOT_APPROVED',
        'No local approved folders are configured in Chat On Steroids.'
      );
    }

    // Explicitly block remote SSH roots before invoking resolvePath/SFTP.
    const virtualMatch = /^\/([^/\\]+)(?:[/\\]|$)/.exec(trimmed);
    if (virtualMatch) {
      const matchedRoot = config.roots.find((r) => r.name === virtualMatch[1]);
      if (matchedRoot?.remote) {
        throw new GeminiPermissionError(
          'REMOTE_WORKSPACE_FORBIDDEN',
          `Remote folder "/${matchedRoot.name}" is not allowed for local GemLatch execution.`
        );
      }
    }

    let resolved;
    try {
      resolved = await resolvePath(config.roots, trimmed, { allowMissing: false });
    } catch (error) {
      const msg = error instanceof SandboxError ? error.message : String(error);
      throw new GeminiPermissionError(
        'WORKSPACE_NOT_APPROVED',
        `Workspace "${trimmed}" is outside approved folders or cannot be safely resolved: ${msg}`
      );
    }

    if (resolved.root.remote) {
      throw new GeminiPermissionError(
        'REMOTE_WORKSPACE_FORBIDDEN',
        `Remote folder "/${resolved.root.name}" is not allowed for local GemLatch execution.`
      );
    }

    const stat = await fs.stat(resolved.real).catch(() => null);
    if (!stat || !stat.isDirectory()) {
      throw new GeminiPermissionError(
        'WORKSPACE_NOT_FOUND',
        `Workspace "${trimmed}" does not exist or is not a directory.`
      );
    }

    // Re-verify realpath containment against canonical root to defeat NTFS junctions and symlinks.
    const realRoot = await canonicalPath(resolved.root.path);
    const realWorkspace = await canonicalPath(resolved.real);
    if (!isContained(realRoot, realWorkspace)) {
      throw new GeminiPermissionError(
        'PATH_ESCAPE_DETECTED',
        `Workspace "${trimmed}" resolves outside approved root "/${resolved.root.name}" after following links/junctions.`
      );
    }

    return {
      realPath: realWorkspace,
      virtualPath: resolved.virtual,
      root: resolved.root,
      lockKey: nativePathIdentity(realWorkspace)
    };
  }

  /**
   * Validates context files relative to the validated workspace:
   * blocks traversal (`..`), junction/symlink escape, Windows ADS (`:`), and sensitive files.
   */
  async validateContextFiles(
    workspaceRealPath: string,
    contextFiles: readonly string[]
  ): Promise<string[]> {
    const canonicalWorkspace = await canonicalPath(workspaceRealPath);
    const validated: string[] = [];

    for (const rawFile of contextFiles) {
      const candidate = rawFile.trim();
      if (!candidate) continue;
      if (candidate.includes('\0')) {
        throw new GeminiPermissionError('PATH_ESCAPE_DETECTED', `Context file contains null byte: ${candidate}`);
      }
      if (path.isAbsolute(candidate) || /^[a-zA-Z]:/.test(candidate)) {
        throw new GeminiPermissionError(
          'PATH_ESCAPE_DETECTED',
          `Context file "${candidate}" must be workspace-relative, not absolute.`
        );
      }
      const segments = candidate.split(/[/\\]+/).filter(Boolean);
      if (segments.some((seg) => seg === '..' || seg.includes(':'))) {
        throw new GeminiPermissionError(
          'PATH_ESCAPE_DETECTED',
          `Context file "${candidate}" contains forbidden traversal or Windows stream syntax.`
        );
      }

      const relPosix = segments.join('/');
      if (isSensitiveRelativePath(relPosix)) {
        throw new GeminiPermissionError(
          'SENSITIVE_FILE_BLOCKED',
          `Context file "${relPosix}" is blocked by sensitive-file policy.`
        );
      }

      const joined = path.resolve(canonicalWorkspace, ...segments);
      if (!isContained(canonicalWorkspace, joined)) {
        throw new GeminiPermissionError(
          'PATH_ESCAPE_DETECTED',
          `Context file "${candidate}" escapes workspace "${canonicalWorkspace}".`
        );
      }

      // If file exists, follow symlinks/junctions and verify final realpath stays inside workspace.
      const exists = await fs.lstat(joined).catch(() => null);
      if (exists) {
        const realTarget = await canonicalPath(joined).catch(() => null);
        if (!realTarget || !isContained(canonicalWorkspace, realTarget)) {
          throw new GeminiPermissionError(
            'PATH_ESCAPE_DETECTED',
            `Context file "${candidate}" follows a symlink/junction outside the workspace.`
          );
        }
      }

      validated.push(relPosix);
    }

    return validated;
  }

  /** Enforces CoS global read-only mode and capability toggles before admitting write tasks. */
  validateTaskMode(mode: GeminiTaskMode, config: Config): void {
    if (mode === 'readonly') return;
    if (config.readOnly) {
      throw new GeminiPermissionError(
        'READONLY_POLICY_VIOLATION',
        'Chat On Steroids is in Read-only mode; Gemini write tasks are blocked.'
      );
    }
    if (!config.capabilities.edit && !config.capabilities.create) {
      throw new GeminiPermissionError(
        'READONLY_POLICY_VIOLATION',
        'File edit/create capabilities are disabled in Chat On Steroids; Gemini write tasks are blocked.'
      );
    }
  }

  /** Validates test/acceptance commands against mode, high-risk rules, and CoS command allowlist. */
  validateCommands(
    commands: readonly string[],
    options: ValidateCommandOptions
  ): string[] {
    const sanitized: string[] = [];
    for (const raw of commands) {
      const cmd = raw.trim();
      if (!cmd) continue;
      if (cmd.includes('\0') || /[\r\n]/.test(cmd)) {
        throw new GeminiPermissionError('COMMAND_NOT_ALLOWED', 'Test commands must be single-line strings.');
      }

      if (options.mode === 'readonly') {
        const isAllowedReadOnly = READONLY_COMMAND_PREFIXES.some((re) => re.test(cmd));
        if (!isAllowedReadOnly) {
          throw new GeminiPermissionError(
            'READONLY_POLICY_VIOLATION',
            `Command "${cmd}" is not permitted in readonly mode.`
          );
        }
      } else if (!options.config.capabilities.command) {
        throw new GeminiPermissionError(
          'COMMAND_NOT_ALLOWED',
          'Command execution capability is disabled in Chat On Steroids.'
        );
      }

      const highRiskCategory = detectHighRiskCommand(cmd);
      if (highRiskCategory && !options.approvedHighRisk) {
        throw new GeminiPermissionError(
          'HIGH_RISK_APPROVAL_REQUIRED',
          `Command "${cmd}" triggers high-risk category "${highRiskCategory}" and requires explicit human authorization (approved_high_risk: true).`
        );
      }

      // Respect existing CoS command allowlist when enabled (never weaken CoS security).
      if (options.config.commandAllowlist?.enabled && !cmd.startsWith('preset:')) {
        const shell = process.platform === 'win32' ? 'powershell' : 'sh';
        const decision = evaluateCommandAllowlist(options.config.commandAllowlist, [cmd], shell);
        if (!decision.allowed) {
          throw new GeminiPermissionError(
            'COMMAND_NOT_ALLOWED',
            `Command "${cmd}" is blocked by Chat On Steroids command allowlist: ${decision.detail}`
          );
        }
      }

      sanitized.push(cmd);
    }
    return sanitized;
  }

  /** Acquires a per-workspace exclusive write lock to prevent concurrent modifications. */
  acquireWriteLock(workspacePath: string, taskId: string): string {
    const key = nativePathIdentity(workspacePath);
    const holder = this.writeLocks.get(key);
    if (holder && holder.taskId !== taskId) {
      throw new GeminiPermissionError(
        'WRITE_LOCK_CONFLICT',
        `Workspace "${workspacePath}" is locked for writing by active task "${holder.taskId}". Use an isolated Git worktree or wait for completion.`
      );
    }
    this.writeLocks.set(key, { taskId, acquiredAt: new Date().toISOString() });
    return key;
  }

  releaseWriteLock(workspacePath: string, taskId: string): void {
    const key = nativePathIdentity(workspacePath);
    const holder = this.writeLocks.get(key);
    if (holder && holder.taskId === taskId) {
      this.writeLocks.delete(key);
    }
  }

  getWriteLockHolder(workspacePath: string): { taskId: string; acquiredAt: string } | null {
    return this.writeLocks.get(nativePathIdentity(workspacePath)) ?? null;
  }

  listWriteLocks(): Array<{ workspaceKey: string; taskId: string; acquiredAt: string }> {
    return Array.from(this.writeLocks.entries()).map(([workspaceKey, info]) => ({
      workspaceKey,
      ...info
    }));
  }
}
