import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Scope } from './auth.js';
import type { DesktopBridge } from './bridge.js';
import { log } from './log.js';
import { describeMachineError, type MachineRouter, type Target } from './machines.js';
import { BridgeError, errorMessage, isRecord } from './util.js';

export const SERVER_NAME = 'chatgpt-desktop-mcp';

const INSTRUCTIONS = `Controls Codex chats in the ChatGPT desktop app on the user's Mac.
New chats and messages run in the desktop app by default: the message goes into the chat's queue and the app sends it, so the user sees it live and can type in the chat. If the chat is busy, the message waits in the queue (action "queued") and must not be sent again. Set execution to "background" explicitly for headless runs, which lock the chat until the run finishes.
Typical flow: list_chats or create_chat, then send_message, then wait_for_chat and read_chat.
Use list_models to discover valid model, reasoning effort, and speed values.`;

const DAEMON_INSTRUCTIONS = `Controls Codex chats in this Mac's Codex engine (the app-server daemon). The user's Codex apps reach the same engine over SSH or Remote, so chats created or continued here appear there live, and chats the user started there can be read, continued, steered, or stopped here.
Typical flow: create_chat (or find a chat with list_chats, where running shows which ones are working), then wait_for_chat and read_chat.
send_message on a busy chat queues the message by default (action "queued"): it is sent automatically as soon as the current turn ends, so do not send it again. Use whenBusy "steer" to add it to the running turn now, or "interrupt" to stop the turn and start the message instead.
Use list_models to discover valid model, effort, and speed values.`;

const AGENT_INSTRUCTIONS = `
To manage several agents: overview shows every chat that is working, waiting for an answer, or recently active, with its last message and context use; wait_for_chats waits for several chats at once; get_usage shows the capacity left on each account before heavy work.`;

const OPENCODEX_INSTRUCTIONS = `
OpenCodex runs on this Mac: Codex sends every model request through it, and it spreads them over several subscriptions (for example Anthropic and OpenAI accounts), switching to another account when one nears its limit. list_models shows each model's provider; get_usage shows every account's quota, which one is active, how OpenCodex rotates them, and the spend; get_chat_status and overview show which account serves each chat. switch_account picks the active account by hand. Everything else works the same with or without OpenCodex.`;

const MACHINE_INSTRUCTIONS = (localName: string, newChatMachine?: string) =>
  `
This server reaches several Macs. Call list_machines to see which are available. Pass "auto" for the first available Mac. Keep follow-ups on the machine returned when the chat was created. list_chats and list_pending_requests also accept "all".` +
  (newChatMachine
    ? ` When machine is omitted, create_chat, list_projects, and list_models use "${newChatMachine}". Other tools use "${localName}".`
    : ` Omit machine to use "${localName}".`);

type Args = Record<string, unknown>;
type Handler = (args: Args) => Promise<unknown>;

interface ToolOptions {
  control: boolean;
  /** Array field merged across machines when machine is "all". */
  all?: 'chats' | 'requests' | 'agents';
  /** Machine used when the caller omits one; "all" merges every Mac. */
  defaultMachine?: string;
}

function ok(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function fail(error: unknown): CallToolResult {
  const message = error instanceof BridgeError ? error.message : `Error: ${errorMessage(error)}`;
  return { content: [{ type: 'text', text: message }], isError: true };
}

function withMachine(value: unknown, machine: string): unknown {
  return isRecord(value) ? { machine, ...value } : value;
}

/** Turns a forwarded tool result back into a value, or throws the remote error. */
function remoteValue(result: CallToolResult, machine: string): unknown {
  const text = result.content
    .filter((part) => part.type === 'text')
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('\n');
  if (result.isError) throw new BridgeError(`${machine}: ${text.replace(/^Error: /, '')}`);
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

const REMOTE_WAIT_CHUNK_SECONDS = 60;

/**
 * A forwarded call names no machine, so the receiving Mac would apply its own default,
 * which may be "auto" or "all" and send the call on again. "local" runs it right there.
 */
const HERE = { machine: 'local' } as const;

/** Errors that mean a chat id does not exist on the machine that was asked. */
const MISSING_CHAT = /not loaded|not found|no rollout|unknown (thread|chat)/i;

/** Which machine each recently used chat lives on, so follow-ups without machine reach it directly. */
const chatMachines = new Map<string, string>();
const CHAT_MACHINE_CACHE_SIZE = 1000;

function rememberChatMachine(chatId: string, machine: string): void {
  chatMachines.delete(chatId);
  chatMachines.set(chatId, machine);
  if (chatMachines.size > CHAT_MACHINE_CACHE_SIZE) {
    const oldest = chatMachines.keys().next().value;
    if (oldest !== undefined) chatMachines.delete(oldest);
  }
}

/** Waits on a remote chat in short calls, so tunnels and proxies with request time limits do not cut the wait. */
async function waitRemote(target: Extract<Target, { kind: 'remote' }>, chatId: string, seconds: number): Promise<unknown> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const chunk = Math.max(1, Math.min(REMOTE_WAIT_CHUNK_SECONDS, Math.ceil((deadline - Date.now()) / 1000)));
    const value = remoteValue(await target.remote.callTool('wait_for_chat', { chatId, timeoutSeconds: chunk, ...HERE }, (chunk + 60) * 1000), target.name);
    if (!isRecord(value) || value.timedOut !== true || Date.now() >= deadline) return value;
  }
}

async function forward(name: string, target: Extract<Target, { kind: 'remote' }>, args: Args, readOnly: boolean): Promise<unknown> {
  if (name === 'wait_for_chat') {
    const seconds = typeof args.timeoutSeconds === 'number' ? args.timeoutSeconds : 60;
    return waitRemote(target, String(args.chatId), seconds);
  }
  if (name === 'wait_for_chats') {
    // Wait in short calls, like wait_for_chat, so tunnels do not cut a long wait.
    const deadline = Date.now() + (typeof args.timeoutSeconds === 'number' ? args.timeoutSeconds : 60) * 1000;
    for (;;) {
      const chunk = Math.max(1, Math.min(REMOTE_WAIT_CHUNK_SECONDS, Math.ceil((deadline - Date.now()) / 1000)));
      const value = remoteValue(await target.remote.callTool(name, { ...args, timeoutSeconds: chunk, ...HERE }, (chunk + 60) * 1000, readOnly), target.name);
      if (!isRecord(value) || value.timedOut !== true || Date.now() >= deadline) return value;
    }
  }
  if ((name === 'create_chat' || name === 'send_message') && args.wait === true) {
    const { wait: _wait, waitSeconds, ...rest } = args;
    const sent = remoteValue(await target.remote.callTool(name, { ...rest, ...HERE }), target.name);
    const chatId = name === 'send_message' ? String(args.chatId) : isRecord(sent) && typeof sent.chatId === 'string' ? sent.chatId : null;
    const started = name === 'send_message' || (isRecord(sent) && (sent.turnStarted === true || typeof sent.turnId === 'string'));
    if (!chatId || !started || !isRecord(sent)) return sent;
    return { ...sent, result: await waitRemote(target, chatId, typeof waitSeconds === 'number' ? waitSeconds : 60) };
  }
  return remoteValue(await target.remote.callTool(name, { ...args, ...HERE }, undefined, readOnly), target.name);
}

const chatId = z.string().min(1).describe('Chat id from list_chats or create_chat.');
const executionFor = (daemon: boolean) =>
  z
    .enum(['app', 'background'])
    .optional()
    .describe(
      daemon
        ? 'Ignored on this Mac: every chat runs in its Codex engine, shared with the Codex apps connected to it.'
        : 'Default app: the desktop app runs the message, live in its window. Background explicitly uses the headless engine and locks the chat while running.',
    );
const turnOptions = {
  model: z.string().optional().describe('Model id from list_models. Defaults to the chat or app default.'),
  effort: z.string().optional().describe('Reasoning effort supported by the model, for example low, medium, high, xhigh.'),
  reasoningEffort: z.string().optional().describe('Same as effort (the name used in results).'),
  speed: z
    .string()
    .optional()
    .describe('Speed tier from list_models, for example "standard", "fast" (priority), or "ultrafast" when the model offers it.'),
};

/** Accepts reasoningEffort, the name results use, as well as effort. */
function withEffort<T extends { effort?: string; reasoningEffort?: string }>(args: T): Omit<T, 'reasoningEffort'> {
  const { reasoningEffort, ...rest } = args;
  if (rest.effort && reasoningEffort && rest.effort !== reasoningEffort) {
    throw new BridgeError(`effort "${rest.effort}" and reasoningEffort "${reasoningEffort}" disagree; pass only one.`);
  }
  return { ...rest, effort: rest.effort ?? reasoningEffort };
}

export function createMcpServer(bridge: DesktopBridge, scope: Scope, version: string, router?: MachineRouter, newChatMachine?: string): McpServer {
  const routed = router?.hasMachines() ?? false;
  const localName = router?.localName() ?? null;
  const daemon = bridge.runsInDaemon;
  const base = (daemon ? DAEMON_INSTRUCTIONS : INSTRUCTIONS) + AGENT_INSTRUCTIONS + (bridge.openCodex ? OPENCODEX_INSTRUCTIONS : '');
  const instructions = routed && localName ? base + MACHINE_INSTRUCTIONS(localName, newChatMachine) : base;
  const execution = executionFor(daemon);
  const server = new McpServer({ name: SERVER_NAME, version }, { instructions });
  const readOnly = { readOnlyHint: true, openWorldHint: false };

  const gatherAll = async (name: string, args: Args, field: 'chats' | 'requests' | 'agents', handler: Handler): Promise<unknown> => {
    if (args.cursor !== undefined) throw new BridgeError('cursor cannot be combined with machine "all". Page through one machine at a time.');
    const targets = router?.targets() ?? [];
    const results = await Promise.all(
      targets.map(async (target) => {
        try {
          const value = target.kind === 'local' ? await handler(args) : remoteValue(await target.remote.callTool(name, { ...args, ...HERE }, 30_000), target.name);
          return { machine: target.name, ok: true as const, value };
        } catch (error) {
          return { machine: target.name, ok: false as const, error: describeMachineError(error) };
        }
      }),
    );
    let items = results.flatMap((result) =>
      result.ok && isRecord(result.value) && Array.isArray(result.value[field])
        ? (result.value[field] as unknown[]).map((item) => withMachine(item, result.machine))
        : [],
    );
    if (field === 'chats') {
      const updated = (item: unknown) => (isRecord(item) && typeof item.updatedAt === 'string' ? item.updatedAt : '');
      items = items.sort((a, b) => updated(b).localeCompare(updated(a))).slice(0, typeof args.limit === 'number' ? args.limit : 20);
    }
    let summary: Record<string, number> | undefined;
    if (field === 'agents') {
      const order = ['needsAnswer', 'working', 'queued', 'failed', 'stopped', 'idle', 'unknown'];
      const state = (item: unknown) => (isRecord(item) && typeof item.state === 'string' ? item.state : 'unknown');
      const updated = (item: unknown) => (isRecord(item) && typeof item.updatedAt === 'string' ? item.updatedAt : '');
      items = items
        .sort((a, b) => order.indexOf(state(a)) - order.indexOf(state(b)) || updated(b).localeCompare(updated(a)))
        .slice(0, typeof args.limit === 'number' ? args.limit : 20);
      summary = Object.fromEntries(order.map((value) => [value, items.filter((item) => state(item) === value).length]));
    }
    return {
      machines: results.map((result) =>
        result.ok
          ? { machine: result.machine, ok: true, nextCursor: isRecord(result.value) ? (result.value.nextCursor ?? null) : null }
          : { machine: result.machine, ok: false, error: result.error },
      ),
      ...(summary ? { summary } : {}),
      [field]: items,
    };
  };

  /** Registers a tool that runs here, or on the machine named in its machine argument. */
  const register = <S extends z.ZodRawShape>(
    name: string,
    config: { title: string; description: string; inputSchema?: S; annotations: Record<string, boolean> },
    options: ToolOptions,
    typedHandler: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
  ): void => {
    const handler: Handler = (args) => typedHandler(args as z.infer<z.ZodObject<S>>);
    const defaultMachine = options.defaultMachine ?? (name === 'list_projects' || name === 'list_models' || name === 'create_chat' ? newChatMachine : undefined);
    const machineArgument = z
      .string()
      .optional()
      .describe(`Machine from list_machines. Omission selects ${defaultMachine ?? localName}; "auto" picks the first available Mac${options.all ? '; "all" lists every Mac' : ''}.`);
    const inputSchema: z.ZodRawShape = routed ? { ...(config.inputSchema ?? {}), machine: machineArgument } : { ...(config.inputSchema ?? {}) };
    const run = async (rawArgs: Args): Promise<CallToolResult> => {
      try {
        if (!routed || !router) return ok(await handler(rawArgs));
        const { machine, ...args } = rawArgs;
        const requested = typeof machine === 'string' && machine.trim() ? machine.trim().toLowerCase() : options.all && defaultMachine === 'all' ? 'all' : undefined;
        if (options.all && requested === 'all') return ok(await gatherAll(name, args, options.all, handler));
        const firstChat = Array.isArray(args.chatIds) ? args.chatIds[0] : undefined;
        const chat = typeof args.chatId === 'string' ? args.chatId : typeof firstChat === 'string' ? firstChat : null;
        const runOn = async (target: Target): Promise<unknown> => {
          const value =
            target.kind === 'local' ? await handler(args) : await forward(name, target, args, !options.control).catch((error: unknown) => {
              if (error instanceof BridgeError) throw error;
              throw new BridgeError(`${target.name}: ${describeMachineError(error)}`, { cause: error });
            });
          const created = name === 'create_chat' && isRecord(value) && typeof value.chatId === 'string' ? value.chatId : null;
          if (chat ?? created) rememberChatMachine((chat ?? created) as string, target.name);
          return withMachine(value, target.name);
        };
        // Without machine, a chat id goes where it was last seen, else to the default machine.
        const remembered = !requested && chat ? chatMachines.get(chat) : undefined;
        const target = await router.resolve(requested || remembered || defaultMachine, options.control);
        try {
          return ok(await runOn(target));
        } catch (error) {
          if (requested || !chat || !MISSING_CHAT.test(errorMessage(error))) throw error;
          // The agent did not say where the chat lives: look for it on the other machines.
          for (const other of router.targets()) {
            if (other.name === target.name) continue;
            try {
              const resolved = await router.resolve(other.name, options.control);
              return ok(await runOn(resolved));
            } catch (otherError) {
              log.debug('chat not on machine', { tool: name, machine: other.name, message: errorMessage(otherError) });
            }
          }
          throw new BridgeError(`${errorMessage(error)}. No reachable Mac has chat ${chat}; check the id with list_chats (machine "all").`, { cause: error });
        }
      } catch (error) {
        log.warn('tool failed', { tool: name, message: errorMessage(error) });
        return fail(error);
      }
    };
    // The schema is built at runtime, so the handler receives plain validated arguments.
    server.registerTool(name, { ...config, inputSchema }, run as never);
  };

  if (router) {
    server.registerTool(
      'list_machines',
      {
        title: 'List machines',
        description:
          'Lists the Macs this server can control, in the order machine "auto" tries them, with whether each is reachable, its access level, whether its ChatGPT app is open for live control, and whether OpenCodex routes its Codex.',
        inputSchema: { includeOthers: z.boolean().optional().describe('Default true. False reports only this Mac.') },
        annotations: readOnly,
      },
      async ({ includeOthers }) => {
        try {
          if (includeOthers === false) return ok({ machines: [await router.localStatus(scope)] });
          return ok({ thisMachine: router.localName(), machines: await router.statuses(scope) });
        } catch (error) {
          return fail(error);
        }
      },
    );
  }

  register(
    'list_models',
    {
      title: 'List models',
      description:
        'Lists the models Codex can use, with supported reasoning efforts and speed tiers. Each model names its provider (openai, anthropic, …) and via: "opencodex" when OpenCodex serves it, "codex" for the Codex sign-in. With OpenCodex, providers shows how many accounts each provider has, how many can take work, and the active one.',
      inputSchema: { refresh: z.boolean().optional().describe('Bypass the five-minute cache.') },
      annotations: readOnly,
    },
    { control: false },
    async ({ refresh }) => bridge.listModelsWithRouting(refresh ?? false),
  );

  register(
    'list_projects',
    {
      title: 'List projects',
      description: 'Lists projects saved in the ChatGPT app and folders used by recent chats.',
      annotations: readOnly,
    },
    { control: false },
    async () => bridge.listProjects(),
  );

  register(
    'list_chats',
    {
      title: 'List chats',
      description: daemon
        ? 'Lists Codex chats, most recently updated first. running is true for every chat with a turn in progress, whoever started it.'
        : 'Lists Codex chats, most recently updated first.',
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe('Default 20.'),
        cursor: z.string().optional().describe('nextCursor from a previous call.'),
        project: z.string().optional().describe('Project name from list_projects or an absolute folder path.'),
        search: z.string().optional().describe('Text to search for in chat titles and content.'),
        archived: z.boolean().optional().describe('List archived chats instead of active ones.'),
        includeBackground: z.boolean().optional().describe('Also include exec runs and sub-agent chats.'),
      },
      annotations: readOnly,
    },
    { control: false, all: 'chats' },
    async (args) => bridge.listChats(args),
  );

  register(
    'read_chat',
    {
      title: 'Read chat',
      description: 'Reads the latest turns of a chat in chronological order. Use olderCursor to page back.',
      inputSchema: {
        chatId,
        turns: z.number().int().min(1).max(50).optional().describe('Number of most recent turns. Default 5.'),
        cursor: z.string().optional().describe('olderCursor from a previous read_chat call.'),
        includeToolCalls: z.boolean().optional().describe('Include one-line summaries of commands, edits, and tool calls. Default true.'),
        includeToolOutputs: z.boolean().optional().describe('Include command and tool outputs. Default false.'),
        includeReasoning: z.boolean().optional().describe('Include reasoning summaries. Default false.'),
        maxCharsPerItem: z.number().int().min(200).max(50000).optional().describe('Default 4000.'),
      },
      annotations: readOnly,
    },
    { control: false },
    async (args) => bridge.readChat(args),
  );

  register(
    'get_chat_status',
    {
      title: 'Get chat status',
      description:
        "Reports whether a chat is running and since when, where it runs (app window, bridge, the shared Codex engine, or stored only), its model settings, pending approvals, queued messages, how full its context window is, and the latest assistant message. With OpenCodex, openCodex shows the account and model that served its latest request, failed requests, fallbacks to another account, and the estimated cost.",
      inputSchema: { chatId },
      annotations: readOnly,
    },
    { control: false },
    async ({ chatId: id }) => bridge.getChatStatus(id),
  );

  register(
    'wait_for_chat',
    {
      title: 'Wait for chat',
      description: 'Waits until the chat stops running or the timeout passes, then returns its status and latest assistant message.',
      inputSchema: {
        chatId,
        timeoutSeconds: z.number().int().min(1).max(300).optional().describe('Default 60. Call again if timedOut is true.'),
      },
      annotations: readOnly,
    },
    { control: false },
    async ({ chatId: id, timeoutSeconds }) => bridge.waitForChat(id, (timeoutSeconds ?? 60) * 1000),
  );

  register(
    'wait_for_chats',
    {
      title: 'Wait for chats',
      description:
        'Waits until one (mode any, the default) or every (mode all) of several chats has stopped running and has nothing queued, then returns their status and latest messages. Use it to follow several agents at once.',
      inputSchema: {
        chatIds: z.array(z.string().min(1)).min(1).max(20).describe('Chat ids, all on the same Mac.'),
        mode: z.enum(['any', 'all']).optional().describe('Default any: return as soon as one chat is done.'),
        timeoutSeconds: z.number().int().min(1).max(300).optional().describe('Default 60. Call again if timedOut is true.'),
      },
      annotations: readOnly,
    },
    { control: false },
    async ({ chatIds, mode, timeoutSeconds }) => bridge.waitForChats(chatIds, mode ?? 'any', (timeoutSeconds ?? 60) * 1000),
  );

  register(
    'overview',
    {
      title: 'Overview of agents',
      description:
        'One call to see what every agent is doing: chats that are working, waiting for an approval or answer, queued, failed, or active in the last hours, with model, how long they have been running, their last message, how full their context is, and, with OpenCodex, the provider and account serving them. Without machine it covers every Mac.',
      inputSchema: {
        hours: z.number().min(0).max(168).optional().describe('Also include chats active in the last hours. Default 6.'),
        limit: z.number().int().min(1).max(50).optional().describe('Default 20.'),
      },
      annotations: readOnly,
    },
    { control: false, all: 'agents', defaultMachine: 'all' },
    async (args) => bridge.overview(args),
  );

  register(
    'get_usage',
    {
      title: 'Get usage',
      description:
        "Shows the capacity left before heavy work. summary gives the gist in a few lines. codexAccount has the Codex sign-in's limits, reset times and credits. With OpenCodex: openCodex tells whether it routes Codex, how it rotates accounts, and the usage over period valued at API prices (subscriptions are flat-rate); openCodexAccounts lists every account (Anthropic, OpenAI, …) with its quota windows, including per-model weekly limits, and whether it can take work. Pass chatId to add that chat's context use, estimated cost, and serving account.",
      inputSchema: {
        chatId: chatId.optional(),
        refresh: z.boolean().optional().describe('Ask the providers for fresh quotas instead of the last cached values (slower).'),
        period: z.enum(['today', '7d', '30d']).optional().describe('Spend period with OpenCodex. Default today.'),
      },
      annotations: readOnly,
    },
    { control: false, defaultMachine: newChatMachine },
    async ({ chatId: id, refresh, period }) => bridge.getUsage({ chatId: id, refresh, period }),
  );

  register(
    'list_pending_requests',
    {
      title: 'List pending requests',
      description: 'Lists approvals and questions waiting for an answer in chats run by this bridge.',
      inputSchema: { chatId: chatId.optional() },
      annotations: readOnly,
    },
    { control: false, all: 'requests' },
    async ({ chatId: id }) => ({ requests: bridge.listPendingRequests(id) }),
  );

  if (scope !== 'control') return server;

  register(
    'create_chat',
    {
      title: 'Create chat',
      description: daemon
        ? "Creates a Codex chat in this Mac's Codex engine with the requested model, effort, and speed, and runs the prompt. It appears live in the Codex apps connected to this Mac. Without a project, creates a folder under the workspace root. Pass wait true to get the first answer in the same call."
        : 'Creates a Codex chat in the desktop app with the requested model, effort, and speed, and runs the prompt there. Returns turnStarted false with a note if the prompt is still queued; it will run without being sent again. Use execution background explicitly for headless runs. Without a project, creates a folder under the workspace root.',
      inputSchema: {
        prompt: z.string().optional().describe('First message. Omit to create an empty chat.'),
        project: z.string().optional().describe('Project name from list_projects or an absolute folder path.'),
        title: z.string().optional(),
        execution,
        ...turnOptions,
        sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional().describe('Requires execution background. Desktop chats use the app permissions.'),
        approvalPolicy: z.enum(['untrusted', 'on-request', 'never']).optional().describe('Requires execution background. Desktop chats use the app permissions.'),
        wait: z.boolean().optional().describe('Wait for the first turn to finish (up to waitSeconds).'),
        waitSeconds: z.number().int().min(1).max(300).optional().describe('Default 60.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    { control: true },
    async ({ wait, waitSeconds, ...params }) => {
      const created = await bridge.createChat(withEffort(params));
      if (!wait || !created.turnStarted) return created;
      return { ...created, result: await bridge.waitForChat(created.chatId, (waitSeconds ?? 60) * 1000) };
    },
  );

  register(
    'send_message',
    {
      title: 'Send message',
      description: daemon
        ? 'Sends a message to an existing chat, including one started from a Codex app, where it appears live. If the chat is busy, the message is queued by default and sent as soon as the current turn ends.'
        : 'Sends a message to an existing chat through the ChatGPT app, where it appears live. Model, effort, or speed can only be changed while the chat is not loaded in the app.',
      inputSchema: {
        chatId,
        message: z.string().min(1),
        execution,
        ...turnOptions,
        whenBusy: z
          .enum(['reject', 'queue', 'steer', 'interrupt'])
          .optional()
          .describe(
            daemon
              ? 'If the chat is running: queue (default) sends it right after the current turn, steer adds it to the running turn now, interrupt stops the turn and starts this message, reject returns an error.'
              : 'If the chat is already running: reject (default), queue it to run after the current turn, steer the running turn, or interrupt it first. Steer and interrupt only work for background runs.',
          ),
        wait: z.boolean().optional().describe('Wait for the turn to finish (up to waitSeconds).'),
        waitSeconds: z.number().int().min(1).max(300).optional().describe('Default 60.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    { control: true },
    async ({ wait, waitSeconds, ...params }) => {
      const sent = await bridge.sendMessage(withEffort(params));
      if (!wait) return sent;
      return { ...sent, result: await bridge.waitForChat(params.chatId, (waitSeconds ?? 60) * 1000) };
    },
  );

  register(
    'interrupt_chat',
    {
      title: 'Interrupt chat',
      description: daemon
        ? 'Stops the running turn of a chat, including one started from a Codex app. Messages queued with send_message are sent next.'
        : 'Stops the running turn of a chat.',
      inputSchema: { chatId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    { control: true },
    async ({ chatId: id }) => bridge.interruptChat(id),
  );

  register(
    'rename_chat',
    {
      title: 'Rename chat',
      description: 'Sets the title of a chat.',
      inputSchema: { chatId, title: z.string().min(1).max(200) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    { control: true },
    async ({ chatId: id, title }) => bridge.renameChat(id, title),
  );

  register(
    'archive_chat',
    {
      title: 'Archive chat',
      description: 'Archives a chat, or restores it with archived=false.',
      inputSchema: { chatId, archived: z.boolean().optional().describe('Default true.') },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    { control: true },
    async ({ chatId: id, archived }) => bridge.archiveChat(id, archived ?? true),
  );

  register(
    'respond_to_request',
    {
      title: 'Respond to request',
      description: 'Answers an approval or question from list_pending_requests.',
      inputSchema: {
        requestId: z.string().min(1),
        answer: z.string().min(1).describe('One of the answers listed for the request, for example accept or decline.'),
        answers: z
          .record(z.string(), z.array(z.string()))
          .optional()
          .describe('For questions: answers keyed by question id.'),
        content: z.record(z.string(), z.unknown()).optional().describe('For MCP elicitations accepted with "accept".'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    { control: true },
    async ({ requestId, answer, answers, content }) => bridge.respondToRequest(requestId, answer, answers, content),
  );

  register(
    'switch_account',
    {
      title: 'Switch OpenCodex account',
      description:
        'Makes one OpenCodex account the active one for a provider, for example to keep an account free or move work off one that fails. OpenCodex already moves to another account by itself near the limit, so this is rarely needed. Running chats move on their next request. Needs OpenCodex on the Mac.',
      inputSchema: {
        provider: z.string().min(1).describe('Provider from get_usage, for example anthropic or openai.'),
        account: z
          .string()
          .min(1)
          .describe('Account label or id from get_usage (a unique part of the label is enough). For openai, "main" is the Codex sign-in and "auto" returns to automatic selection.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    { control: true, defaultMachine: newChatMachine },
    async ({ provider, account }) => bridge.switchAccount(provider, account),
  );

  return server;
}
