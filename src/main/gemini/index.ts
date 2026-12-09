/**
 * Main-process owner singleton for Gemini Bridge (GemLatch integration).
 */

import path from 'node:path';
import os from 'node:os';
import { getConfig } from '../config.js';
import { GeminiTaskManager } from './task-manager.js';

let manager: GeminiTaskManager | null = null;
let configuredDataDir: string | null = null;

export function initGeminiBridge(userDataDir: string): GeminiTaskManager {
  const targetDir = path.join(userDataDir, 'gemini-bridge');
  if (manager && configuredDataDir === targetDir) {
    return manager;
  }
  configuredDataDir = targetDir;
  manager = new GeminiTaskManager({
    dataDir: targetDir,
    getConfig
  });
  void manager.init();
  return manager;
}

export function getGeminiBridgeManager(): GeminiTaskManager {
  if (!manager) {
    const fallbackDir = path.join(os.tmpdir(), 'chat-on-steroids-gemini-bridge');
    configuredDataDir = fallbackDir;
    manager = new GeminiTaskManager({
      dataDir: fallbackDir,
      getConfig
    });
  }
  return manager;
}

/** Test seam to swap or reset the singleton manager cleanly in unit/integration tests. */
export function setGeminiBridgeManagerForTests(next: GeminiTaskManager | null): void {
  manager = next;
  configuredDataDir = null;
}

export async function shutdownGeminiBridge(): Promise<void> {
  if (!manager) return;
  await manager.shutdown();
}

export {
  GeminiBridgeClient,
  type GeminiClientTransport,
  type GemLatchDelegateCommandInput,
  type GemLatchDelegateExecResult,
  type GemLatchHealthPayload
} from './client.js';
export { GeminiPermissionError, GeminiPermissionGuard } from './permission-guard.js';
export { GeminiTaskManager } from './task-manager.js';
export * from './result-parser.js';
export * from './worktree.js';
