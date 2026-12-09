import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const base = process.env.GEMLATCH_RUNTIME_DIR || 'd:\\code\\others\\gemlatch-runtime';
const exe = path.join(base, 'bin', 'gemlatch.exe');
const ws = path.join(base, 'test-workspace');
const allowlist = path.join(base, 'config', 'allowlist.toml');
const keyFile = path.join(base, 'runtime', 'secret.key');
const port = Number(process.env.GEMLATCH_PORT || 3006);

async function waitHealth() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) return await r.json();
    } catch { /* retrying */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('GemLatch gateway failed to become healthy');
}

async function mcpCall(key, method, params, id) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp/${key}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-11-25'
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`MCP HTTP ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

const child = spawn(
  exe,
  [
    '--root', ws,
    '--host', '127.0.0.1',
    '--port', String(port),
    '--allowlist', allowlist,
    '--key-file', keyFile,
    '--enable-delegate'
  ],
  { stdio: 'ignore' }
);

try {
  const health = await waitHealth();
  const key = fs.readFileSync(keyFile, 'utf8').trim();
  const init = await mcpCall(key, 'initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'cos-p1-smoke', version: '1.0.0' }
  }, 1);
  const list = await mcpCall(key, 'tools/list', {}, 2);
  const toolNames = list.result.tools.map((t) => t.name);

  const readRes = await mcpCall(key, 'tools/call', {
    name: 'batch_read',
    arguments: { items: [{ path: 'src/calculator.js', start_line: 1, end_line: 30 }] }
  }, 3);
  const searchRes = await mcpCall(key, 'tools/call', {
    name: 'code_search',
    arguments: { pattern: 'calculateDiscountedTotal' }
  }, 4);
  const escapeRes = await mcpCall(key, 'tools/call', {
    name: 'batch_read',
    arguments: { items: [{ path: '../config/allowlist.toml', start_line: 1, end_line: 5 }] }
  }, 5);
  const execBefore = await mcpCall(key, 'tools/call', {
    name: 'scoped_exec',
    arguments: { preset: 'node_test' }
  }, 6);

  const submitResp = await fetch(`http://127.0.0.1:${port}/local/tasks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt: 'Fix discountPercent percentage calculation and 0..100 range check',
      template: 'build',
      acceptance_commands: ['preset:node_test']
    })
  });
  const submitted = await submitResp.json();
  const pending = await mcpCall(key, 'tools/call', { name: 'get_pending_task', arguments: {} }, 7);

  // Verify single-active-task conflict (409)
  const conflictResp = await fetch(`http://127.0.0.1:${port}/local/tasks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'Overlapping task should conflict' })
  });

  const patchRes = await mcpCall(key, 'tools/call', {
    name: 'safe_patch',
    arguments: {
      edits: [{
        path: 'src/calculator.js',
        old_str: [
          'export function calculateDiscountedTotal(items, discountPercent = 0) {',
          '  const subtotal = sumItems(items);',
          '  const discounted = subtotal * (1 - discountPercent);',
          '  return Math.round(discounted * 100) / 100;',
          '}'
        ].join('\n'),
        new_str: [
          'export function calculateDiscountedTotal(items, discountPercent = 0) {',
          "  if (typeof discountPercent !== 'number' || discountPercent < 0 || discountPercent > 100) {",
          "    throw new RangeError('discountPercent must be between 0 and 100');",
          '  }',
          '  const subtotal = sumItems(items);',
          '  const discounted = subtotal * (1 - discountPercent / 100);',
          '  return Math.round(discounted * 100) / 100;',
          '}'
        ].join('\n')
      }]
    }
  }, 8);

  const execAfter = await mcpCall(key, 'tools/call', {
    name: 'scoped_exec',
    arguments: { preset: 'node_test' }
  }, 9);

  const doneRes = await mcpCall(key, 'tools/call', {
    name: 'report_task_done',
    arguments: {
      task_id: submitted.task_id,
      status: 'completed',
      summary: 'Fixed percentage discount and 0..100 validation',
      changed_files: ['src/calculator.js'],
      verification: 'node --test passed (3/3)'
    }
  }, 10);

  const taskFinal = await (await fetch(`http://127.0.0.1:${port}/local/tasks/${submitted.task_id}`)).json();
  const rollbackRes = await mcpCall(key, 'tools/call', { name: 'rollback_last', arguments: {} }, 11);

  // Verify non-loopback proxy header rejection (403)
  const proxyRejected = await fetch(`http://127.0.0.1:${port}/health`, {
    headers: { 'X-Forwarded-For': '203.0.113.10' }
  });

  const textOf = (resp) => resp?.result?.content?.[0]?.text ?? resp?.error?.message ?? '';
  const summary = {
    health_ok: health.status === 'ok',
    version: health.version,
    init_server: init.result?.serverInfo,
    tool_count: toolNames.length,
    tools: toolNames,
    read_ok: textOf(readRes).includes('calculateDiscountedTotal'),
    search_ok: textOf(searchRes).includes('src/calculator.js'),
    escape_blocked: /outside|traversal|escape|invalid|error|forbidden|parent/i.test(textOf(escapeRes)) || escapeRes?.result?.isError === true || Boolean(escapeRes?.error),
    exec_before_failed: /fail 2|not ok 2|exit_code/i.test(textOf(execBefore)),
    conflict_status: conflictResp.status,
    pending_ok: textOf(pending).includes(submitted.task_id),
    patch_ok: textOf(patchRes).includes('[SNAPSHOT]'),
    exec_after_passed: /pass 3/i.test(textOf(execAfter)) && /fail 0/i.test(textOf(execAfter)),
    report_ok: doneRes?.result?.isError !== true && taskFinal.task.status === 'completed' && taskFinal.task.report?.acceptance_passed === true,
    rollback_ok: rollbackRes?.result?.isError !== true && !rollbackRes?.error,
    proxy_header_rejected_status: proxyRejected.status
  };
  console.log(JSON.stringify(summary, null, 2));
  const allGood = summary.health_ok && summary.tool_count === 10 && summary.read_ok && summary.search_ok
    && summary.escape_blocked && summary.exec_before_failed && summary.conflict_status === 409
    && summary.pending_ok && summary.patch_ok && summary.exec_after_passed && summary.report_ok
    && summary.rollback_ok && summary.proxy_header_rejected_status === 403;
  if (!allGood) process.exit(1);
} finally {
  child.kill();
}
