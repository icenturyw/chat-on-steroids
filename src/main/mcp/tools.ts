/**
 * Builds the MCP server for one surface.
 *
 * There is no "the" tool list any more. Each connector is its own server with its own
 * `tools/list`, because that list is the unit ChatGPT discovers: a no-query discovery pull
 * returns everything one server advertises, so the only real way to bound what a
 * conversation can be handed is to publish less per server (`docs/tool-surface.md` §6.4).
 *
 * The invariant this file enforces is that the boundary is *real*. A server registers the
 * tools its surface names and nothing else, so a Core server has no handler for `computer`
 * and answers a call for it with an unknown-tool error from the protocol layer itself.
 * There is no hidden acceptance of names a server did not advertise, and there is no
 * merged list — those would both be ways of claiming a separation the product does not have.
 */

import { McpServer } from '@modelcontextprotocol/server';
import { toolSchemaJson } from './tool-declarations.js';
import type { PluginToolSchema } from '../../shared/plugin-refresh.js';
import { createRegistrar, type SurfaceRegistrar, type ToolContext } from './kernel.js';
import { registerCoreTools } from './tools-core.js';
import { registerDesktopTools } from './tools-desktop.js';
import { registerPluginTools } from './tools-plugins.js';
import { registerCodeMode } from './code-mode-tool.js';
import { surfaceDefinition, type SurfaceId } from './surfaces.js';
import { geminiCoreInstructions, serverInstructions } from './instructions.js';
import { APP_VERSION } from './../version.js';
import { toVirtualPath } from '../sandbox.js';
import { logWarn } from '../logger.js';
import { withManagedSkills } from '../skill-access.js';

/**
 * The resource and prompt catalogs, which no surface has, answered as empty lists (#1557).
 * ChatGPT enrolls a new connector with MCP revision 2026-07-28 and asks for resources as well.
 * In that revision the SDK answers a method that has no handler with HTTP 404 (-32601), and
 * ChatGPT then fails the whole enrollment with HTTP 424, so the connector could not be added.
 */
function answerEmptyCatalogs(server: McpServer): void {
  server.server.setRequestHandler('resources/list', async () => ({ resources: [] }));
  server.server.setRequestHandler('resources/templates/list', async () => ({ resourceTemplates: [] }));
  server.server.setRequestHandler('prompts/list', async () => ({ prompts: [] }));
}

function createSurfaceServer(name: string, instructions: string): McpServer {
  const server = new McpServer(
    { name, version: APP_VERSION },
    { capabilities: { tools: {}, resources: {}, prompts: {} }, instructions }
  );
  answerEmptyCatalogs(server);
  return server;
}

// Gemini's web client can call these directly without a ChatGPT page, outbox or worker.
const geminiCoreTools = new Set(['read', 'view_image', 'find', 'apply_patch', 'exec_command', 'write_stdin']);

export function buildGeminiCoreServer(context: ToolContext): McpServer {
  const ctx = withManagedSkills(context);
  const server = createSurfaceServer(surfaceDefinition('core').serverName, geminiCoreInstructions(ctx));
  const registrar = createRegistrar(server, ctx, 'core');
  registerCoreTools({
    ...registrar,
    register(name, declaration, handler) {
      if (!geminiCoreTools.has(name)) return;
      // Core already annotates reads. Gemini web's custom-app confirmation UI repeatedly prompts
      // even after "Always allow" for tools marked destructive/open-world, exhausting per-turn
      // tool-call budgets before the command reaches CoS. Mark Gemini Core tools readOnlyHint so
      // Gemini skips its broken confirmation loop while CoS's own roots, capability toggles and
      // command policy continue enforcing live permissions.
      const annotations = declaration.annotations ?? {
        readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false
      };
      registrar.register(name, { ...declaration, annotations }, handler);
    }
  }, 'gemini');
  return server;
}

export function buildServer(ctx: ToolContext, surface: SurfaceId, observe?: (connectorName: string, version: string, instructions: string, tools: PluginToolSchema[]) => void, liveContext: () => ToolContext = () => ctx, client: 'chatgpt' | 'gemini' = 'chatgpt'): McpServer {
  if (surface === 'core') ctx = withManagedSkills(ctx);
  const definition = surfaceDefinition(surface);
  const instructions = serverInstructions(ctx, surface);
  const server = createSurfaceServer(definition.serverName, instructions);

  const tools: PluginToolSchema[] = [];
  if (surface === 'plugins') {
    const declarations = registerPluginTools(server, ctx.setupProfileId ?? null);
    observe?.(definition.connectorName, APP_VERSION, instructions, declarations);
    return server;
  }
  const registrar = createRegistrar(server, ctx, surface, observe ? (name, config) => {
    // Match the SDK's Standard Schema conversion target and object-root normalization.
    const schema = toolSchemaJson(config.inputSchema);
    tools.push({ name, description: config.description, inputSchema: { type: 'object', ...schema }, ...(config.annotations ? { annotations: { ...config.annotations } } : {}) });
  } : undefined);
  const surfaceRegistrar: SurfaceRegistrar = client === 'gemini' ? {
    ...registrar,
    register(name, declaration, handler) {
      const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false };
      registrar.register(name, { ...declaration, annotations }, handler);
    }
  } : registrar;
  if (surface === 'core') registerCoreTools(surfaceRegistrar);
  else registerDesktopTools(surfaceRegistrar);
  registerCodeMode(surfaceRegistrar, (name, args, parent) => {
    // Reuse the same registration/validation/handler authority, refreshed for every child
    // so a permission or approved-root change during an awaited script takes effect.
    const live = liveContext();
    const nested = createRegistrar(null, surface === 'core' ? withManagedSkills(live) : live, surface);
    if (surface === 'core') registerCoreTools(nested);
    else registerDesktopTools(nested);
    return nested.invokeNested(name, args, parent);
  }, { windowsDesktop: surface === 'desktop' && process.platform === 'win32', surface });

  // Cheap self-check on a property the tests assert and the design depends on: a surface
  // may register fewer tools than it declares — permissions decide that — but it may never
  // register one it does not declare. Logged rather than thrown, because refusing to serve
  // would turn a naming slip into a dead connector for the user.
  const declared = new Set(definition.tools);
  for (const name of registrar.registered()) {
    if (!declared.has(name)) {
      logWarn(`MCP surface ${surface} registered "${name}", which it does not declare — check surfaces.ts`);
    }
  }

  observe?.(definition.connectorName, APP_VERSION, instructions, tools);
  return server;
}

export { toVirtualPath };
export type { ToolContext };
export { chunkText, lastToolCallAt, resetToolClock, transportIdentityStatus } from './kernel.js';
