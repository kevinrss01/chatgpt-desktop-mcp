import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { APP_SERVER_TIMEOUT, AppServerError } from './appServer.js';
import { findModel, parseModel, resolveSpeed, validateEffort } from './catalog.js';
import { formatTurn, lastAgentMessage, summarizeThread } from './format.js';
import { IpcRequestError } from './ipc.js';
import { log } from './log.js';
import { globalStatePath } from './paths.js';
import { BridgeError, asArray, asString, errorMessage, isRecord, sleep, truncate } from './util.js';
import { describeOpenCodex, describePolicy, OpenCodex } from './opencodex.js';
import { formatCodexLimits, readContextUsage, usageSummary } from './usage.js';
/** Desktop chats are tagged "vscode" by app-server; CLI and app-server chats are user-facing too. */
const USER_SOURCE_KINDS = ['vscode', 'cli', 'appServer'];
const ALL_SOURCE_KINDS = [
    'cli',
    'vscode',
    'exec',
    'appServer',
    'subAgent',
    'subAgentReview',
    'subAgentCompact',
    'subAgentThreadSpawn',
    'subAgentOther',
    'unknown',
];
const MODEL_CACHE_MS = 5 * 60_000;
/**
 * Codex lets only one process write to a chat. The runner process holds chats it
 * runs until it exits, so it is stopped shortly after its last turn ends; the
 * desktop app can then open those chats again.
 */
const RUNNER_IDLE_STOP_MS = 2_000;
/** A turn whose start was never confirmed stops blocking the runner after this long. */
const UNCONFIRMED_TURN_TIMEOUT_MS = 120_000;
/** How long to wait for the app to pick up a queued message; it may need to launch first. */
const APP_PICKUP_TIMEOUT_MS = 30_000;
/** Daemon mode: how often a busy chat is checked while messages wait for its turn to end. */
const DAEMON_QUEUE_POLL_MS = 1_500;
/** Daemon mode: how long an interrupted turn may take to stop before the new message is abandoned. */
const DAEMON_STOP_TIMEOUT_MS = 20_000;
/**
 * Daemon mode: the daemon sends queued messages itself when a turn ends. A message that
 * still waits after the chat has been idle this long is started by this server.
 */
const DAEMON_QUEUE_NUDGE_MS = 5_000;
/** Errors that mean a chat does not exist on this Mac. */
const MISSING_CHAT = /not loaded|not found|no rollout|unknown (thread|chat)/i;
/**
 * Daemon mode: right after turn/start the daemon can still report the chat idle. A turn
 * this server started counts as running until the daemon shows it finished, or this long.
 */
const DAEMON_START_GRACE_MS = 60_000;
const APP_LIVE_CONTROL_REMOVED = 'The ChatGPT app (26.1120 and later) no longer lets other processes steer or interrupt a turn it is running.';
const AGENT_STATE_ORDER = ['needsAnswer', 'working', 'queued', 'failed', 'stopped', 'idle', 'unknown'];
/** Provider of a Codex model id: "anthropic/claude-…" is anthropic, a bare id is an OpenAI model. */
function providerOf(modelId) {
    return modelId.includes('/') ? (modelId.split('/')[0] ?? 'openai') : 'openai';
}
function dollars(amount) {
    return amount === null ? 'unpriced' : `$${amount.toFixed(2)}`;
}
function spendLine(spend) {
    const period = spend.period === 'today' ? 'today' : `over the last ${spend.period}`;
    const providers = spend.byProvider.filter((row) => row.requests > 0 && row.estimatedCostUsd !== null).map((row) => `${row.provider} ${dollars(row.estimatedCostUsd)}`);
    // Subscriptions are flat-rate: the estimate values the tokens at API prices.
    return `Usage through OpenCodex ${period}: ${spend.requests} requests, worth about ${dollars(spend.estimatedCostUsd)} at API prices${providers.length > 0 ? ` (${providers.join(', ')})` : ''}.`;
}
/** One line per provider: how many accounts, how many can take work, and the active one. */
function providerHeadroom(accounts) {
    const result = {};
    for (const provider of [...new Set(accounts.map((account) => account.provider))]) {
        const mine = accounts.filter((account) => account.provider === provider);
        const active = mine.find((account) => account.active);
        const windows = active?.windows.filter((window) => !window.window.startsWith('weekly ')).map((window) => `${window.window} ${window.usedPercent}%`) ?? [];
        result[provider] = `${mine.length} account${mine.length === 1 ? '' : 's'}, ${mine.filter((account) => account.usable).length} usable${active ? `; active ${active.label}${windows.length > 0 ? `: ${windows.join(', ')}` : ''}` : ''}`;
    }
    return result;
}
/** Runs at most limit tasks at a time, keeping the order of the input. */
async function mapLimit(items, limit, task) {
    const results = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const index = next++;
            results[index] = await task(items[index]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}
function slugFromPrompt(prompt) {
    const words = (prompt ?? '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .split(' ')
        .filter(Boolean)
        .slice(0, 5);
    return words.length > 0 ? words.join('-').slice(0, 48) : 'chat';
}
function today() {
    const now = new Date();
    const pad = (value) => String(value).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
function expandHome(path) {
    return path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path;
}
function textInput(text) {
    return [{ type: 'text', text, text_elements: [] }];
}
/**
 * History written by another process shows a turn that is still running as
 * "interrupted" with no completion time; finished turns always have one.
 */
function looksRunning(turn) {
    return Boolean(turn && !turn.completedAt && (turn.status === 'inProgress' || turn.status === 'interrupted'));
}
/** Codex allows one writer per chat; explain the lock instead of surfacing the raw error. */
function explainWriterLock(error, action) {
    if (/active writer/i.test(errorMessage(error))) {
        throw new BridgeError(`Cannot ${action}: another Codex process has this chat loaded, usually the ChatGPT app because the chat is open there. Do it from the app, or try again after the app releases the chat.`, { cause: error });
    }
    throw error;
}
/** Thread status from app-server: idle, active (with flags such as waitingOnApproval), notLoaded, or systemError. */
function threadStatus(thread) {
    if (!isRecord(thread))
        return { type: null, activeFlags: [] };
    const status = thread.status;
    if (typeof status === 'string')
        return { type: status, activeFlags: [] };
    if (!isRecord(status))
        return { type: null, activeFlags: [] };
    return { type: asString(status.type), activeFlags: asArray(status.activeFlags).filter((flag) => typeof flag === 'string') };
}
const STATUS_FORMAT = { includeToolCalls: false, includeToolOutputs: false, includeReasoning: false, maxCharsPerItem: 8000 };
/**
 * High-level operations exposed as MCP tools. Chats open in a ChatGPT window
 * are driven through the app (live in its UI); everything else goes through a
 * private app-server process that shares the app's chat storage.
 */
export class DesktopBridge {
    reader;
    runner;
    desktop;
    options;
    turns = new Map();
    pending = new Map();
    waiters = new Map();
    chatLocks = new Map();
    runnerStopTimer = null;
    runnerOperations = 0;
    modelCache = null;
    nextPendingKey = 1;
    /**
     * Daemon mode: chats with messages this server queued, kept on disk so a restart goes
     * on watching them. The messages themselves live in the daemon's queue.
     */
    watchedQueues = new Map();
    daemonPumps = new Set();
    daemonQueueErrors = new Map();
    /** OpenCodex on this Mac, or null when Codex talks to its providers directly. */
    openCodex;
    /**
     * @param reader long-lived app-server for lists, history, and models; it never loads chats.
     * @param runner app-server that starts and runs turns; stopped when idle to release chats.
     */
    constructor(reader, runner, desktop, options) {
        this.reader = reader;
        this.runner = runner;
        this.desktop = desktop;
        this.options = options;
        this.openCodex =
            options.openCodex !== undefined ? options.openCodex : options.openCodexCli ? OpenCodex.detect({ cli: options.openCodexCli, run: options.commandRunner }) : null;
        runner.on('notification', (notification) => this.onNotification(notification));
        runner.on('serverRequest', (request) => this.onServerRequest(request));
        runner.on('exit', () => this.onRunnerExit());
        if (options.daemon) {
            this.loadWatchedQueues();
            for (const chatId of this.watchedQueues.keys())
                this.pumpDaemonQueue(chatId);
        }
    }
    /** True when chats run in the app-server daemon that Codex apps reach over SSH or Remote. */
    get runsInDaemon() {
        return Boolean(this.options.daemon);
    }
    // ---------------------------------------------------------------- catalog
    async listModels(refresh = false) {
        if (!refresh && this.modelCache && Date.now() - this.modelCache.at < MODEL_CACHE_MS)
            return this.modelCache.models;
        const models = [];
        let cursor = null;
        do {
            const page = await this.reader.request('model/list', { includeHidden: false, ...(cursor ? { cursor } : {}) });
            const data = isRecord(page) ? asArray(page.data) : [];
            for (const entry of data) {
                const model = parseModel(entry);
                if (model)
                    models.push(model);
            }
            cursor = isRecord(page) ? asString(page.nextCursor) : null;
        } while (cursor);
        this.modelCache = { at: Date.now(), models };
        return models;
    }
    async listProjects() {
        const saved = new Map();
        try {
            let cursor = null;
            do {
                const page = await this.reader.request('project/list', { limit: 100, ...(cursor ? { cursor } : {}) });
                if (!isRecord(page) || !Array.isArray(page.data))
                    break;
                for (const project of page.data.filter(isRecord)) {
                    for (const root of asArray(project.roots).filter(isRecord)) {
                        const path = asString(root.path);
                        if (path && !saved.has(path)) {
                            saved.set(path, asString(project.name) ?? path.split('/').filter(Boolean).at(-1) ?? path);
                        }
                    }
                }
                cursor = asString(page.nextCursor);
            } while (cursor);
        }
        catch (error) {
            log.debug('could not list app-server projects', { message: errorMessage(error) });
        }
        const projects = saved.size > 0
            ? [...saved].map(([path, label]) => ({ path, label, exists: existsSync(path) }))
            : this.readLegacyProjects();
        const recent = new Map();
        const page = await this.listChats({ limit: 100 });
        for (const chat of page.chats) {
            if (!chat.cwd)
                continue;
            const entry = recent.get(chat.cwd) ?? { chats: 0, lastActivity: null };
            entry.chats += 1;
            if (!entry.lastActivity || (chat.updatedAt && chat.updatedAt > entry.lastActivity))
                entry.lastActivity = chat.updatedAt;
            recent.set(chat.cwd, entry);
        }
        return {
            projects,
            recentFolders: [...recent.entries()]
                .map(([path, entry]) => ({ path, ...entry }))
                .sort((a, b) => (b.lastActivity ?? '').localeCompare(a.lastActivity ?? ''))
                .slice(0, 30),
        };
    }
    readLegacyProjects() {
        const projects = [];
        try {
            const state = JSON.parse(readFileSync(globalStatePath(), 'utf8'));
            if (isRecord(state)) {
                const labels = isRecord(state['electron-workspace-root-labels']) ? state['electron-workspace-root-labels'] : {};
                for (const root of asArray(state['electron-saved-workspace-roots'])) {
                    if (typeof root !== 'string')
                        continue;
                    const label = asString(labels[root]) ?? root.split('/').filter(Boolean).at(-1) ?? root;
                    projects.push({ path: root, label, exists: existsSync(root) });
                }
            }
        }
        catch (error) {
            log.debug('could not read desktop project list', { message: errorMessage(error) });
        }
        return projects;
    }
    // ------------------------------------------------------------------ reads
    async listChats(params) {
        const request = {
            limit: Math.min(Math.max(params.limit ?? 20, 1), 100),
            sortKey: 'updated_at',
            sortDirection: 'desc',
            sourceKinds: params.includeBackground ? ALL_SOURCE_KINDS : USER_SOURCE_KINDS,
            archived: params.archived ?? false,
        };
        if (params.cursor)
            request.cursor = params.cursor;
        if (params.search)
            request.searchTerm = params.search;
        if (params.project)
            request.cwd = await this.resolveProjectPath(params.project, false);
        const result = await this.reader.request('thread/list', request);
        const chats = (isRecord(result) ? asArray(result.data) : []).flatMap((thread) => {
            const chat = summarizeThread(thread);
            if (!chat)
                return [];
            if (this.options.daemon) {
                // The daemon reports every running chat, including ones started from a Codex app.
                const running = threadStatus(thread).type === 'active' || this.turns.get(chat.id)?.status === 'inProgress';
                return [{ ...chat, running }];
            }
            return [this.turns.get(chat.id)?.status === 'inProgress' ? { ...chat, runningViaBridge: true } : chat];
        });
        return { chats, nextCursor: isRecord(result) ? asString(result.nextCursor) : null };
    }
    async readChat(params) {
        const options = {
            includeToolCalls: params.includeToolCalls ?? true,
            includeToolOutputs: params.includeToolOutputs ?? false,
            includeReasoning: params.includeReasoning ?? false,
            maxCharsPerItem: Math.min(Math.max(params.maxCharsPerItem ?? 4000, 200), 50_000),
        };
        const [thread, page] = await Promise.all([
            this.reader.request('thread/read', { threadId: params.chatId, includeTurns: false }),
            this.reader.request('thread/turns/list', {
                threadId: params.chatId,
                limit: Math.min(Math.max(params.turns ?? 5, 1), 50),
                sortDirection: 'desc',
                itemsView: 'full',
                ...(params.cursor ? { cursor: params.cursor } : {}),
            }),
        ]);
        const turns = (isRecord(page) ? asArray(page.data) : [])
            .map((turn) => formatTurn(turn, options))
            .filter((turn) => turn !== null)
            .reverse();
        await this.markRunningTurn(params.chatId, turns);
        return {
            chat: isRecord(thread) ? summarizeThread(thread.thread) : null,
            turns,
            olderCursor: isRecord(page) ? asString(page.nextCursor) : null,
        };
    }
    /** Status with context use, read from the end of the chat's rollout file. */
    async getChatStatus(chatId) {
        const [status, context, openCodex] = await Promise.all([this.statusWithoutContext(chatId), this.contextFor(chatId), this.routingFor(chatId)]);
        return { ...status, context, ...(openCodex ? { openCodex } : {}) };
    }
    /** Which OpenCodex account served a chat; null without OpenCodex or before its first request through it. */
    routingFor(chatId) {
        return this.openCodex ? this.openCodex.chatRouting(chatId).catch(() => null) : Promise.resolve(null);
    }
    async contextFor(chatId, path) {
        if (path !== undefined)
            return readContextUsage(path);
        const thread = await this.reader.request('thread/read', { threadId: chatId, includeTurns: false }).catch(() => null);
        return readContextUsage(isRecord(thread) && isRecord(thread.thread) ? asString(thread.thread.path) : null);
    }
    async statusWithoutContext(chatId) {
        if (this.options.daemon)
            return this.daemonChatStatus(chatId);
        const tracked = this.turns.get(chatId);
        if (tracked?.status === 'inProgress') {
            const meta = await this.threadMeta(chatId);
            return {
                chatId,
                location: 'bridge',
                running: true,
                activeTurnId: tracked.turnId,
                title: meta?.title ?? null,
                cwd: meta?.cwd ?? null,
                model: meta?.model ?? null,
                reasoningEffort: meta?.reasoningEffort ?? null,
                speed: null,
                lastTurn: null,
                lastAgentMessage: tracked.lastAgentMessage,
                pendingRequests: this.pendingFor(chatId).map((request) => ({ type: request.kind, requestId: request.requestId })),
            };
        }
        let live;
        try {
            live = await this.desktop.liveState(chatId, 'quick');
        }
        catch (error) {
            if (error instanceof IpcRequestError && error.code === 'snapshot-unavailable') {
                const meta = await this.threadMeta(chatId);
                return {
                    chatId,
                    location: 'app',
                    running: false,
                    stateUnknown: true,
                    activeTurnId: null,
                    title: meta?.title ?? null,
                    cwd: meta?.cwd ?? null,
                    model: meta?.model ?? null,
                    reasoningEffort: meta?.reasoningEffort ?? null,
                    speed: null,
                    lastTurn: null,
                    lastAgentMessage: null,
                    pendingRequests: [],
                    note: error.message,
                };
            }
            log.debug('live state unavailable', { message: errorMessage(error) });
            live = { state: null, uncertain: true };
        }
        if (live.state)
            return this.statusFromLive(live.state);
        const [meta, history, queued] = await Promise.all([
            this.threadMeta(chatId),
            this.recentTurns(chatId, 1),
            this.queuedMessageIds(chatId).catch(() => []),
        ]);
        const last = history.at(-1) ?? null;
        // Without live control, a turn the app is running shows up only in stored history.
        const runningElsewhere = looksRunning(last);
        let note;
        if (runningElsewhere) {
            note = 'The last turn has no completion record yet, so it is treated as running (usually in the ChatGPT app). A turn that crashed also looks like this.';
        }
        else if (queued.length > 0) {
            note = 'Messages are queued; the ChatGPT app sends them when it opens or wakes the chat.';
        }
        return {
            chatId,
            location: runningElsewhere ? 'app' : 'stored',
            running: runningElsewhere,
            activeTurnId: runningElsewhere ? last?.id ?? null : null,
            title: meta?.title ?? null,
            cwd: meta?.cwd ?? null,
            model: meta?.model ?? null,
            reasoningEffort: meta?.reasoningEffort ?? null,
            speed: null,
            lastTurn: last ? { id: last.id, status: last.status, completedAt: last.completedAt } : null,
            lastAgentMessage: lastAgentMessage(history) ?? tracked?.lastAgentMessage ?? null,
            pendingRequests: [],
            queuedMessages: queued.length,
            note,
        };
    }
    async waitForChat(chatId, timeoutMs) {
        const deadline = Date.now() + timeoutMs;
        let status = await this.statusWithoutContext(chatId);
        while ((status.running || status.stateUnknown || (status.queuedMessages ?? 0) > 0) && Date.now() < deadline) {
            const remaining = deadline - Date.now();
            if (status.location === 'bridge')
                await this.waitForBridgeTurn(chatId, remaining);
            else
                await sleep(Math.min(status.location === 'daemon' ? this.daemonPollMs() : 2_500, remaining));
            status = await this.statusWithoutContext(chatId);
        }
        if (!status.running && status.location !== 'stored' && status.location !== 'daemon' && status.lastAgentMessage === null) {
            const history = await this.recentTurns(chatId, 1).catch(() => []);
            status = { ...status, lastAgentMessage: lastAgentMessage(history) };
        }
        return { ...status, context: await this.contextFor(chatId), timedOut: status.running || status.stateUnknown === true || (status.queuedMessages ?? 0) > 0 };
    }
    // ---------------------------------------------------------------- agents
    /**
     * One entry per chat that is working or was active in the last hours: what it is doing,
     * whether it waits for an answer, its last message, and how full its context is.
     */
    async overview(params) {
        const hours = Math.min(Math.max(params.hours ?? 6, 0), 168);
        const limit = Math.min(Math.max(params.limit ?? 20, 1), 50);
        const since = Date.now() - hours * 3_600_000;
        const { chats } = await this.listChats({ limit: 50 });
        const candidates = chats
            .filter((chat) => chat.running === true || chat.runningViaBridge === true || (chat.updatedAt !== null && Date.parse(chat.updatedAt) >= since))
            .slice(0, limit);
        const agents = (await mapLimit(candidates, 6, (chat) => this.agentEntry(chat))).sort((a, b) => AGENT_STATE_ORDER.indexOf(a.state) - AGENT_STATE_ORDER.indexOf(b.state) || (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
        if (this.openCodex) {
            const active = agents.filter((agent) => agent.state === 'working' || agent.state === 'needsAnswer' || agent.state === 'queued').map((agent) => agent.chatId);
            const routes = await this.openCodex
                .recentRouting(agents.map((agent) => agent.chatId), active)
                .catch(() => new Map());
            for (const agent of agents) {
                const route = routes.get(agent.chatId);
                if (route)
                    Object.assign(agent, route);
            }
        }
        const summary = Object.fromEntries(AGENT_STATE_ORDER.map((state) => [state, agents.filter((agent) => agent.state === state).length]));
        return { summary, agents };
    }
    async agentEntry(chat) {
        const [status, context] = await Promise.all([this.statusWithoutContext(chat.id).catch(() => null), this.contextFor(chat.id).catch(() => null)]);
        if (!status)
            return { chatId: chat.id, title: chat.title, state: 'unknown', updatedAt: chat.updatedAt };
        const waiting = status.pendingRequests.length > 0 || (status.waitingFor?.length ?? 0) > 0;
        const state = waiting
            ? 'needsAnswer'
            : status.running || status.stateUnknown
                ? 'working'
                : (status.queuedMessages ?? 0) > 0
                    ? 'queued'
                    : status.lastTurn?.status === 'failed'
                        ? 'failed'
                        : status.lastTurn?.status === 'interrupted'
                            ? 'stopped'
                            : 'idle';
        return {
            chatId: chat.id,
            title: status.title ?? chat.title,
            state,
            model: status.model,
            effort: status.reasoningEffort,
            cwd: status.cwd,
            ...(status.runningSince ? { runningForMinutes: Math.max(0, Math.round((Date.now() - Date.parse(status.runningSince)) / 60_000)) } : {}),
            updatedAt: chat.updatedAt,
            lastMessage: status.lastAgentMessage ? truncate(status.lastAgentMessage, 300) : null,
            contextUsedPercent: context?.usedPercent ?? null,
            ...((status.queuedMessages ?? 0) > 0 ? { queuedMessages: status.queuedMessages } : {}),
            ...(status.pendingRequests.length > 0 ? { pendingRequests: status.pendingRequests.length } : {}),
            ...(status.waitingFor ? { waitingFor: status.waitingFor } : {}),
        };
    }
    /** Waits until one (any) or every (all) chat has stopped running and has nothing queued. */
    async waitForChats(chatIds, mode, timeoutMs) {
        const ids = [...new Set(chatIds)];
        const deadline = Date.now() + timeoutMs;
        const busy = (status) => status.running || status.stateUnknown === true || (status.queuedMessages ?? 0) > 0;
        for (;;) {
            const results = await Promise.all(ids.map(async (id) => {
                try {
                    return { id, status: await this.statusWithoutContext(id) };
                }
                catch (error) {
                    if (MISSING_CHAT.test(errorMessage(error)))
                        return { id, status: null };
                    throw error;
                }
            }));
            const missing = results.filter((result) => result.status === null).map((result) => result.id);
            if (missing.length === ids.length)
                throw new BridgeError(`Chats not found: ${missing.join(', ')}.`);
            const found = results.flatMap((result) => (result.status ? [result.status] : []));
            const finished = found.filter((status) => !busy(status));
            const done = mode === 'all' ? finished.length === found.length : finished.length > 0;
            if (done || Date.now() >= deadline) {
                return {
                    finished,
                    running: found.filter(busy).map((status) => ({ chatId: status.chatId, title: status.title })),
                    missing,
                    timedOut: !done,
                };
            }
            await sleep(Math.min(this.options.daemon ? this.daemonPollMs() : 2_500, Math.max(0, deadline - Date.now())));
        }
    }
    /**
     * Capacity left: Codex account limits and, with OpenCodex, every account it rotates with
     * its quotas, how it rotates, and what was spent; optionally one chat.
     */
    async getUsage(params) {
        const [codex, openCodex, chat] = await Promise.all([
            this.reader
                .request('account/rateLimits/read', { excludeResetCreditDetails: true })
                .then((response) => formatCodexLimits(response))
                .catch((error) => ({ error: errorMessage(error) })),
            this.openCodex ? this.openCodexUsage(this.openCodex, params.refresh ?? false, params.period ?? 'today') : Promise.resolve(null),
            params.chatId ? this.chatUsage(params.chatId) : Promise.resolve(null),
        ]);
        return {
            summary: [...(openCodex?.summary ?? ['OpenCodex is not installed on this Mac: chats use the Codex sign-in only.']), ...usageSummary(codex, openCodex?.accounts ?? [])],
            codexAccount: codex,
            openCodex: openCodex ? openCodex.details : { installed: false },
            ...(openCodex ? { openCodexAccounts: openCodex.accounts } : {}),
            ...(chat ? { chat } : {}),
        };
    }
    async openCodexUsage(openCodex, refresh, period) {
        const [status, accounts, spend] = await Promise.all([
            openCodex.status(),
            openCodex.accounts(refresh).catch((error) => new Error(errorMessage(error).split('\n')[0])),
            openCodex.spend(period).catch(() => null),
        ]);
        const list = Array.isArray(accounts) ? accounts : [];
        const rotation = await openCodex.policies(list);
        const version = status.version ? `OpenCodex ${status.version}` : 'OpenCodex';
        const providers = [...new Set(list.map((account) => account.provider))];
        const summary = [
            status.problem
                ? `${version}: ${status.problem}`
                : `${version} routes every Codex chat on this Mac through ${list.length} accounts (${providers.join(', ') || 'none listed'}).`,
            ...(rotation.length > 0 ? [`Rotation: ${rotation.map(describePolicy).join('; ')}.`] : []),
            ...(spend ? [spendLine(spend)] : []),
        ];
        return {
            summary,
            accounts: list,
            details: {
                ...status,
                providers: providerHeadroom(list),
                rotation,
                ...(spend ? { spend } : {}),
                ...(accounts instanceof Error ? { accountsError: accounts.message } : {}),
            },
        };
    }
    /** Models with their provider, whether OpenCodex serves them, and what serves them. */
    async listModelsWithRouting(refresh = false) {
        const models = await this.listModels(refresh);
        if (!this.openCodex) {
            return {
                routing: 'Codex sign-in only: OpenCodex is not installed on this Mac.',
                models: models.map((model) => ({ ...model, provider: providerOf(model.id), via: 'codex' })),
            };
        }
        const [status, routes, accounts] = await Promise.all([
            this.openCodex.status(),
            this.openCodex.modelRoutes(models.map((model) => model.id)),
            this.openCodex.accounts().catch(() => []),
        ]);
        return {
            routing: status.problem ?? `OpenCodex${status.version ? ` ${status.version}` : ''} serves every model below and picks the account for each request; switch_account changes the active one.`,
            providers: providerHeadroom(accounts),
            models: models.map((model) => ({ ...model, ...(routes.get(model.id) ?? { provider: providerOf(model.id), via: 'codex' }) })),
        };
    }
    /** Makes an OpenCodex account the active one for its provider. */
    async switchAccount(provider, account) {
        if (!this.openCodex)
            throw new BridgeError('OpenCodex is not installed on this Mac, so chats use the Codex sign-in and there is no account to switch.');
        const [result, policies] = await Promise.all([this.openCodex.switchAccount(provider, account), this.openCodex.accounts().then((list) => this.openCodex?.policies(list) ?? [])]);
        const policy = policies.find((entry) => entry.provider === result.provider);
        return {
            ...result,
            note: 'Running chats move to this account on their next request; requests already in flight finish on their account.' +
                (policy?.enabled && policy.switchAtPercent !== null ? ` OpenCodex still moves on by itself at ${policy.switchAtPercent}% usage.` : ''),
        };
    }
    /** One line about OpenCodex for list_machines. */
    openCodexSummary() {
        return describeOpenCodex(this.openCodex);
    }
    async chatUsage(chatId) {
        const thread = await this.reader.request('thread/read', { threadId: chatId, includeTurns: false });
        const raw = isRecord(thread) && isRecord(thread.thread) ? thread.thread : null;
        const summary = summarizeThread(raw);
        if (!raw || !summary)
            throw new BridgeError(`Chat ${chatId} was not found.`);
        const usage = await this.reader.request('account/usage/read', { threadId: chatId }).catch(() => null);
        const estimate = isRecord(usage) && isRecord(usage.threadUsage) ? usage.threadUsage : null;
        const fromMicros = (value) => (typeof value === 'number' ? Math.round(value) / 1e6 : null);
        return {
            chatId,
            title: summary.title,
            model: summary.model,
            context: readContextUsage(asString(raw.path)),
            ...(estimate
                ? { estimatedCredits: fromMicros(estimate.estimatedUsageCreditsMicros), estimatedUsd: fromMicros(estimate.estimatedUsageUsdMicros ?? estimate.nativeUsageUsdMicros) }
                : {}),
            ...(await this.routingFor(chatId).then((openCodex) => (openCodex ? { openCodex } : {}))),
        };
    }
    // --------------------------------------------------------------- controls
    async createChat(params) {
        const inApp = params.execution !== 'background' && !this.options.daemon;
        const sandbox = this.forcedSetting('sandbox', params.sandbox);
        const approvalPolicy = this.forcedSetting('approvalPolicy', params.approvalPolicy);
        if (inApp && (sandbox || approvalPolicy)) {
            throw new BridgeError('Desktop chats use the permissions selected in the app. Explicit sandbox or approvalPolicy overrides require execution "background"; they cannot be silently applied to an app-owned chat.');
        }
        const cwd = params.project ? await this.resolveProjectPath(params.project, true) : this.newChatFolder(params.prompt);
        const models = await this.listModels();
        const model = params.model ? findModel(models, params.model) : models.find((entry) => entry.isDefault);
        if (params.model && !model)
            throw new BridgeError(`Unknown model "${params.model}". Use list_models to see available models.`);
        const effort = validateEffort(model, params.effort);
        const speed = resolveSpeed(model, params.speed);
        const start = { cwd, serviceName: 'chatgpt-desktop-mcp', ...(inApp ? { config: { thread_unload_delay_secs: 0 } } : {}) };
        if (params.model && model)
            start.model = model.id;
        if (speed)
            start.serviceTier = speed;
        if (sandbox)
            start.sandbox = sandbox;
        if (approvalPolicy)
            start.approvalPolicy = approvalPolicy;
        const { started, chatId, turnId: bridgeTurnId, settings } = await this.withRunner(async () => {
            const response = await this.runner.request('thread/start', start);
            const thread = isRecord(response) && isRecord(response.thread) ? response.thread : null;
            const id = asString(thread?.id);
            if (!id)
                throw new BridgeError('codex app-server did not return a chat id.');
            if (params.title)
                await this.runner.request('thread/name/set', { threadId: id, name: params.title });
            let applied = null;
            if (inApp) {
                // thread/start settings live only in this process until a turn runs, so the
                // app would open the chat with its own defaults. Persist them in the chat first.
                applied = {
                    model: (params.model ? model?.id : null) ?? asString(isRecord(response) ? response.model : null) ?? model?.id ?? null,
                    effort: effort ?? asString(isRecord(response) ? response.reasoningEffort : null),
                    speed: speed ?? asString(isRecord(response) ? response.serviceTier : null),
                };
                if (applied.model)
                    await this.persistSettings(id, { model: applied.model, effort: applied.effort, speed: speed ?? null });
                // The app must own the chat before anything runs. Unsubscribe only this idle
                // chat, so other background jobs are not interrupted.
                await this.runner.request('thread/unsubscribe', { threadId: id });
                await this.waitUntilRunnerReleases(id);
            }
            const firstTurn = !inApp && params.prompt
                ? await this.startBridgeTurn(id, params.prompt, { model: params.model ? model?.id : undefined, effort, speed })
                : null;
            return { started: response, chatId: id, turnId: firstTurn, settings: applied };
        });
        let turnId = bridgeTurnId;
        let turnStarted = Boolean(params.prompt);
        let queuedMessageId;
        let note;
        if (inApp) {
            if (params.prompt) {
                const delivered = await this.withChatLock(chatId, () => this.queueForApp(chatId, params.prompt, { discardChatOnFailure: true }));
                turnId = delivered.turnId;
                turnStarted = delivered.action === 'started';
                queuedMessageId = delivered.queuedMessageId;
                note = delivered.note;
            }
            else {
                await this.desktop.revealChat(chatId).catch((error) => {
                    note = `The chat was created but could not be shown in the app: ${errorMessage(error)}`;
                });
            }
        }
        return {
            chatId,
            turnId,
            turnStarted,
            deliveredVia: inApp ? 'app' : 'bridge',
            cwd,
            model: settings?.model ?? (params.model ? model?.id ?? null : asString(isRecord(started) ? started.model : null) ?? model?.id ?? null),
            reasoningEffort: settings ? settings.effort : effort ?? asString(isRecord(started) ? started.reasoningEffort : null),
            speed: settings ? settings.speed : speed ?? asString(isRecord(started) ? started.serviceTier : null),
            ...(queuedMessageId ? { queuedMessageId } : {}),
            ...(note ? { note } : {}),
        };
    }
    /** Writes model, effort, and speed into a chat this runner has loaded, so whoever opens it next uses them. */
    async persistSettings(chatId, settings) {
        await this.runner.request('thread/settings/update', {
            threadId: chatId,
            model: settings.model,
            effort: settings.effort,
            ...(settings.speed ? { serviceTier: settings.speed } : {}),
            collaborationMode: { mode: 'default', settings: { model: settings.model, reasoning_effort: settings.effort, developer_instructions: null } },
        });
    }
    /**
     * Delivers a message through the app: adds it to the chat's server-side queue,
     * then asks the app to wake the chat. The app sends queued messages itself,
     * one per turn, so the chat runs live in its window. Resolves "queued" when the
     * app has not picked the message up yet; it stays queued and is never resent.
     */
    async queueForApp(chatId, text, options = {}) {
        const previousTurnId = (await this.recentTurns(chatId, 1).catch(() => [])).at(-1)?.id ?? null;
        let queuedMessageId;
        try {
            const added = await this.reader.request('thread/queue/add', { threadId: chatId, clientUserMessageId: randomUUID(), input: textInput(text) });
            queuedMessageId = isRecord(added) && isRecord(added.queuedSubmission) ? asString(added.queuedSubmission.id) : null;
            if (!queuedMessageId)
                throw new BridgeError('codex app-server did not confirm the queued message.');
        }
        catch (error) {
            if (options.discardChatOnFailure) {
                // Nothing was sent, so do not leave an empty chat behind in the sidebar.
                const discarded = await this.withRunner(() => this.runner.request('thread/archive', { threadId: chatId })).then(() => true, () => false);
                throw new BridgeError(`Could not queue the message for the ChatGPT app: ${errorMessage(error)}. ${discarded ? 'The new empty chat was archived; it is safe to retry.' : `Chat ${chatId} was created but is empty; reuse it with send_message instead of creating a duplicate.`}`, { cause: error });
            }
            throw error;
        }
        try {
            await this.desktop.wakeChat(chatId);
        }
        catch (error) {
            return {
                chatId,
                deliveredVia: 'app',
                action: 'queued',
                turnId: null,
                queuedMessageId,
                note: `The message is queued in the chat, but the ChatGPT app could not be woken (${errorMessage(error)}). It is sent when the chat is opened in the app. Do not send it again.`,
            };
        }
        const picked = await this.waitForQueuePickup(chatId, queuedMessageId, this.options.appPickupTimeoutMs ?? APP_PICKUP_TIMEOUT_MS);
        if (picked) {
            const turnId = await this.waitForNewTurn(chatId, previousTurnId, 10_000);
            return { chatId, deliveredVia: 'app', action: 'started', turnId, queuedMessageId };
        }
        return {
            chatId,
            deliveredVia: 'app',
            action: 'queued',
            turnId: null,
            queuedMessageId,
            note: 'The message is queued. The ChatGPT app sends it when the current turn ends, or when the chat is opened in the app. Do not send it again.',
        };
    }
    /** Resolves true once the app has taken the message off the queue (it starts a turn when it does). */
    async waitForQueuePickup(chatId, queuedMessageId, timeoutMs) {
        const deadline = Date.now() + timeoutMs;
        do {
            await sleep(500);
            const queued = await this.queuedMessageIds(chatId).catch(() => null);
            if (queued && !queued.includes(queuedMessageId))
                return true;
        } while (Date.now() < deadline);
        return false;
    }
    /** The started turn reaches stored history shortly after pickup; wait for it so callers never read the previous turn. */
    async waitForNewTurn(chatId, previousTurnId, timeoutMs) {
        const deadline = Date.now() + timeoutMs;
        do {
            const last = (await this.recentTurns(chatId, 1).catch(() => [])).at(-1);
            if (last && last.id !== previousTurnId)
                return last.id;
            await sleep(300);
        } while (Date.now() < deadline);
        return null;
    }
    async queuedMessageIds(chatId) {
        const ids = [];
        let cursor = null;
        do {
            const page = await this.reader.request('thread/queue/list', { threadId: chatId, limit: 100, ...(cursor ? { cursor } : {}) });
            for (const item of isRecord(page) ? asArray(page.data) : []) {
                const id = isRecord(item) ? asString(item.id) : null;
                if (id)
                    ids.push(id);
            }
            cursor = isRecord(page) ? asString(page.nextCursor) : null;
        } while (cursor);
        return ids;
    }
    async waitUntilRunnerReleases(chatId) {
        const deadline = Date.now() + 10_000;
        do {
            let cursor = null;
            let loaded = false;
            do {
                const page = await this.runner.request('thread/loaded/list', { limit: 100, ...(cursor ? { cursor } : {}) });
                if (!isRecord(page) || !Array.isArray(page.data))
                    throw new BridgeError('Could not confirm that the background engine released the chat.');
                loaded = page.data.includes(chatId);
                cursor = asString(page.nextCursor);
            } while (!loaded && cursor && Date.now() < deadline);
            if (!loaded && !cursor)
                return;
            await sleep(100);
        } while (Date.now() < deadline);
        throw new BridgeError(`The background engine has not released chat ${chatId}. No prompt was sent.`);
    }
    sendMessage(params) {
        // Serialize actions per chat so two callers cannot both see it idle and start two turns.
        return this.withChatLock(params.chatId, () => this.sendMessageLocked(params));
    }
    async sendMessageLocked(params) {
        if (this.options.daemon)
            return this.sendInDaemon(params, params.whenBusy ?? 'queue');
        const whenBusy = params.whenBusy ?? 'reject';
        const tracked = this.turns.get(params.chatId);
        if (tracked?.status === 'inProgress') {
            return this.handleBusyBridgeChat(params, tracked, whenBusy);
        }
        let live;
        try {
            live = (await this.desktop.liveState(params.chatId, 'definitive')).state;
        }
        catch (error) {
            throw new BridgeError(`The ChatGPT app did not confirm whether it has this chat open (${errorMessage(error)}). The message was not sent, to avoid running it twice.`, { cause: error });
        }
        if (!live && params.execution !== 'background') {
            if (this.options.sandbox || this.options.approvalPolicy) {
                throw new BridgeError('This bridge forces permission overrides. Use execution "background" or open the chat in the app and use its permissions.');
            }
            return this.sendThroughAppQueue(params, whenBusy);
        }
        if (live) {
            const turn = await this.resolveTurnOptions(params, live.model);
            const startInApp = async () => {
                if (turn.model || turn.effort) {
                    const model = turn.model ?? live.model;
                    if (!model)
                        throw new BridgeError('The app did not report a model for this chat, so the reasoning effort cannot be changed.');
                    const applied = await this.desktop.updateNextTurnSettings(params.chatId, { model, effort: turn.effort ?? live.reasoningEffort });
                    if (!applied)
                        throw new BridgeError('The ChatGPT app did not apply the model settings; the message was not sent.');
                }
                await this.desktop.startTurn(params.chatId, { text: params.message, speed: turn.speed }).catch((error) => {
                    if (error instanceof IpcRequestError && error.code === 'timeout') {
                        throw new BridgeError('The ChatGPT app did not confirm the message in time. It may still have been sent; check get_chat_status or read_chat before sending it again.', { cause: error });
                    }
                    throw error;
                });
            };
            if (live.running) {
                if (whenBusy === 'reject') {
                    throw new BridgeError('This chat is busy in the ChatGPT app. Use whenBusy "steer" to add the message to the running turn, or "interrupt" to stop it first.');
                }
                if (whenBusy === 'steer') {
                    await this.desktop.steerTurn(params.chatId, params.message, live.cwd);
                    return { chatId: params.chatId, deliveredVia: 'app', action: 'steered', turnId: live.activeTurnId };
                }
                if (live.activeTurnId)
                    await this.desktop.interruptTurn(params.chatId, live.activeTurnId);
                await this.waitUntilAppIdle(params.chatId, 20_000);
                await startInApp();
                return { chatId: params.chatId, deliveredVia: 'app', action: 'interruptedAndStarted', turnId: null };
            }
            await startInApp();
            return { chatId: params.chatId, deliveredVia: 'app', action: 'started', turnId: null };
        }
        return this.sendThroughRunner(params);
    }
    /** Resumes the chat in the runner and starts the turn there. */
    async sendThroughRunner(params) {
        const meta = await this.threadMeta(params.chatId);
        if (!meta)
            throw new BridgeError(`Chat ${params.chatId} was not found.`);
        const turn = await this.resolveTurnOptions(params, meta.model);
        const resume = { threadId: params.chatId, excludeTurns: true };
        if (turn.model)
            resume.model = turn.model;
        if (this.options.sandbox)
            resume.sandbox = this.options.sandbox;
        if (this.options.approvalPolicy)
            resume.approvalPolicy = this.options.approvalPolicy;
        const turnId = await this.withRunner(async () => {
            await this.runner.request('thread/resume', resume).catch((error) => explainWriterLock(error, 'send the message'));
            return this.startBridgeTurn(params.chatId, params.message, turn);
        });
        return { chatId: params.chatId, deliveredVia: 'bridge', action: 'started', turnId };
    }
    // ------------------------------------------------------------ daemon mode
    /**
     * Daemon mode: the daemon knows every running turn, including turns started from a
     * Codex app over SSH or Remote, so busy chats are detected from its state.
     */
    async sendInDaemon(params, whenBusy) {
        const state = await this.daemonState(params.chatId);
        if (!state.summary)
            throw new BridgeError(`Chat ${params.chatId} was not found.`);
        // Check model, effort, and speed now, so a queued message cannot fail on them later.
        await this.resolveTurnOptions(params, state.summary.model);
        // Earlier queued messages go first, even if the chat has just become free.
        if (whenBusy === 'queue' && (await this.queuedMessageIds(params.chatId).catch(() => [])).length > 0) {
            return this.enqueueForDaemon(params, state);
        }
        if (!state.running)
            return this.sendThroughRunner(params);
        switch (whenBusy) {
            case 'queue':
                return this.enqueueForDaemon(params, state);
            case 'steer': {
                const turnId = this.requireActiveTurn(state);
                await this.withRunner(async () => {
                    await this.runner.request('thread/resume', { threadId: params.chatId, excludeTurns: true });
                    await this.runner.request('turn/steer', { threadId: params.chatId, expectedTurnId: turnId, input: textInput(params.message) });
                });
                return { chatId: params.chatId, deliveredVia: 'bridge', action: 'steered', turnId };
            }
            case 'interrupt': {
                await this.stopDaemonTurn(params.chatId, this.requireActiveTurn(state));
                const sent = await this.sendThroughRunner(params);
                return { ...sent, action: 'interruptedAndStarted' };
            }
            default:
                throw new BridgeError('This chat is busy. Use whenBusy "queue" (the default) to send the message after the current turn, "steer" to add it to the running turn, or "interrupt" to stop the turn first.');
        }
    }
    requireActiveTurn(state) {
        if (!state.activeTurnId)
            throw new BridgeError('The running turn has not reported its id yet. Try again in a moment.');
        return state.activeTurnId;
    }
    /**
     * Adds the message to the daemon's queue for the chat. The daemon keeps it across restarts
     * of this server and of itself, the Codex apps show it as queued, and the daemon sends it
     * when the current turn ends.
     */
    async enqueueForDaemon(params, state) {
        const turn = await this.resolveTurnOptions(params, state.summary?.model ?? null);
        const queuedMessageId = await this.withRunner(async () => {
            await this.runner.request('thread/resume', { threadId: params.chatId, excludeTurns: true });
            // A queued message carries only its text, so requested settings apply to the chat itself.
            if (turn.model || turn.effort || turn.speed) {
                const model = turn.model ?? state.summary?.model;
                if (!model)
                    throw new BridgeError('The chat reports no model, so its settings cannot be changed for the queued message.');
                await this.persistSettings(params.chatId, { model, effort: turn.effort ?? state.summary?.reasoningEffort ?? null, speed: turn.speed ?? null });
            }
            const added = await this.runner.request('thread/queue/add', { threadId: params.chatId, clientUserMessageId: randomUUID(), input: textInput(params.message) });
            const id = isRecord(added) && isRecord(added.queuedSubmission) ? asString(added.queuedSubmission.id) : null;
            if (!id)
                throw new BridgeError('codex app-server did not confirm the queued message.');
            return id;
        });
        const position = (await this.queuedMessageIds(params.chatId).catch(() => [])).indexOf(queuedMessageId) + 1;
        this.daemonQueueErrors.delete(params.chatId);
        this.watchQueue(params.chatId);
        this.pumpDaemonQueue(params.chatId);
        return {
            chatId: params.chatId,
            deliveredVia: 'bridge',
            action: 'queued',
            turnId: state.activeTurnId,
            queuedMessageId,
            ...(position > 0 ? { position } : {}),
            note: "The chat is busy. The message waits in the chat's queue (shown in the Codex apps) and is sent automatically when the current turn ends, even if this server restarts. Do not send it again; use wait_for_chat to follow it.",
        };
    }
    /**
     * Watches a chat that has messages this server queued. The daemon sends them itself as
     * turns end; a message still waiting on an idle chat is started from here.
     */
    pumpDaemonQueue(chatId) {
        if (this.daemonPumps.has(chatId))
            return;
        this.daemonPumps.add(chatId);
        void (async () => {
            let idleSince = null;
            let failures = 0;
            try {
                for (;;) {
                    let waiting;
                    let running;
                    try {
                        [waiting, running] = await Promise.all([
                            this.queuedMessageIds(chatId).then((ids) => ids.length),
                            this.daemonState(chatId).then((state) => state.running),
                        ]);
                        failures = 0;
                    }
                    catch (error) {
                        if (MISSING_CHAT.test(errorMessage(error))) {
                            this.unwatchQueue(chatId);
                            return;
                        }
                        failures += 1;
                        log.debug('queued chat state unavailable', { chatId, message: errorMessage(error) });
                        await sleep(Math.min(30_000, this.daemonPollMs() * 2 ** Math.min(failures, 5)));
                        continue;
                    }
                    if (waiting === 0) {
                        this.unwatchQueue(chatId);
                        return;
                    }
                    if (running) {
                        idleSince = null;
                    }
                    else if (idleSince === null) {
                        idleSince = Date.now();
                    }
                    else if (Date.now() - idleSince >= (this.options.daemonQueueNudgeMs ?? DAEMON_QUEUE_NUDGE_MS)) {
                        idleSince = null;
                        await this.startNextQueued(chatId).catch((error) => {
                            this.daemonQueueErrors.set(chatId, errorMessage(error));
                            log.warn('could not start a queued message', { chatId, message: errorMessage(error) });
                        });
                    }
                    await sleep(this.daemonPollMs());
                }
            }
            finally {
                this.daemonPumps.delete(chatId);
            }
        })();
    }
    async startNextQueued(chatId) {
        await this.withChatLock(chatId, async () => {
            if ((await this.daemonState(chatId)).running)
                return;
            await this.withRunner(async () => {
                await this.runner.request('thread/resume', { threadId: chatId, excludeTurns: true });
                const started = await this.runner.request('thread/queue/start', { threadId: chatId });
                const turnId = isRecord(started) && isRecord(started.turn) ? asString(started.turn.id) : null;
                this.turns.set(chatId, { chatId, turnId, status: 'inProgress', startedAt: new Date().toISOString(), completedAt: null, lastAgentMessage: null, error: null });
            });
            this.daemonQueueErrors.delete(chatId);
        });
    }
    watchFile() {
        return this.options.stateDir ? join(this.options.stateDir, 'daemon-queue.json') : null;
    }
    loadWatchedQueues() {
        const file = this.watchFile();
        if (!file || !existsSync(file))
            return;
        try {
            const data = JSON.parse(readFileSync(file, 'utf8'));
            const chats = isRecord(data) && isRecord(data.chats) ? data.chats : {};
            for (const [chatId, since] of Object.entries(chats))
                if (typeof since === 'string')
                    this.watchedQueues.set(chatId, since);
        }
        catch (error) {
            log.warn('could not read the watched queues', { file, message: errorMessage(error) });
        }
    }
    saveWatchedQueues() {
        const file = this.watchFile();
        if (!file)
            return;
        try {
            mkdirSync(dirname(file), { recursive: true });
            const temporary = `${file}.${process.pid}.tmp`;
            writeFileSync(temporary, `${JSON.stringify({ version: 1, chats: Object.fromEntries(this.watchedQueues) }, null, 2)}\n`, { mode: 0o600 });
            renameSync(temporary, file);
        }
        catch (error) {
            log.warn('could not save the watched queues', { file, message: errorMessage(error) });
        }
    }
    watchQueue(chatId) {
        if (this.watchedQueues.has(chatId))
            return;
        this.watchedQueues.set(chatId, new Date().toISOString());
        this.saveWatchedQueues();
    }
    unwatchQueue(chatId) {
        if (this.watchedQueues.delete(chatId))
            this.saveWatchedQueues();
    }
    async stopDaemonTurn(chatId, turnId) {
        await this.withRunner(async () => {
            await this.runner.request('thread/resume', { threadId: chatId, excludeTurns: true });
            await this.runner.request('turn/interrupt', { threadId: chatId, turnId });
        });
        const deadline = Date.now() + DAEMON_STOP_TIMEOUT_MS;
        do {
            if (!(await this.daemonState(chatId)).running)
                return;
            await sleep(300);
        } while (Date.now() < deadline);
        throw new BridgeError('The running turn did not stop in time; the new message was not sent.');
    }
    /** Reads a chat's live state from the daemon. The summary view keeps messages and drops tool output. */
    async daemonState(chatId) {
        const [thread, page] = await Promise.all([
            this.runner.request('thread/read', { threadId: chatId, includeTurns: false }),
            this.runner.request('thread/turns/list', { threadId: chatId, limit: 2, sortDirection: 'desc', itemsView: 'summary' }),
        ]);
        const raw = isRecord(thread) ? thread.thread : null;
        const { type, activeFlags } = threadStatus(raw);
        const history = (isRecord(page) ? asArray(page.data) : [])
            .map((turn) => formatTurn(turn, STATUS_FORMAT))
            .filter((turn) => turn !== null)
            .reverse();
        const last = history.at(-1) ?? null;
        const daemonRunning = type === 'active' || (type !== 'idle' && last?.status === 'inProgress');
        // The daemon is the source of truth, but it can report a turn this server just started
        // a moment late. Count that turn as running until the daemon shows it finished, and
        // settle the record here, since the completion notice can be missed after a reconnect.
        const tracked = this.turns.get(chatId);
        let startedHere = false;
        if (tracked?.status === 'inProgress') {
            const seen = tracked.turnId ? history.find((turn) => turn.id === tracked.turnId) : undefined;
            const age = Date.now() - Date.parse(tracked.startedAt);
            if (seen && seen.status !== 'inProgress' && !daemonRunning)
                this.completeTrackedTurn(tracked, seen.status, null);
            else if (!seen && !daemonRunning && age > DAEMON_START_GRACE_MS)
                this.completeTrackedTurn(tracked, 'completed', null);
            else
                startedHere = !daemonRunning;
        }
        const running = daemonRunning || startedHere;
        const activeTurnId = running ? (last?.status === 'inProgress' ? last.id : (tracked?.status === 'inProgress' ? tracked.turnId : null)) : null;
        return { summary: summarizeThread(raw), running, activeTurnId, activeFlags, history, path: isRecord(raw) ? asString(raw.path) : null };
    }
    async daemonChatStatus(chatId) {
        const [state, queuedIds] = await Promise.all([this.daemonState(chatId), this.queuedMessageIds(chatId).catch(() => [])]);
        if (!state.summary)
            throw new BridgeError(`Chat ${chatId} was not found.`);
        const queued = queuedIds.length;
        const last = state.history.at(-1) ?? null;
        const notes = [];
        if (state.activeFlags.length > 0) {
            notes.push(`The turn is paused (${state.activeFlags.join(', ')}). Answer it with respond_to_request if this server started it, otherwise from the Codex app.`);
        }
        if (queued > 0)
            notes.push(`${queued} message(s) wait in the chat's queue; the Codex engine sends them one by one as turns end.`);
        const queueError = this.daemonQueueErrors.get(chatId);
        if (queueError)
            notes.push(`A queued message could not be started: ${queueError}`);
        return {
            chatId,
            location: 'daemon',
            running: state.running,
            activeTurnId: state.activeTurnId,
            runningSince: state.running ? (state.history.find((turn) => turn.id === state.activeTurnId)?.startedAt ?? null) : null,
            ...(state.activeFlags.length > 0 ? { waitingFor: state.activeFlags } : {}),
            title: state.summary.title,
            cwd: state.summary.cwd,
            model: state.summary.model,
            reasoningEffort: state.summary.reasoningEffort,
            speed: null,
            lastTurn: last ? { id: last.id, status: last.status, completedAt: last.completedAt } : null,
            lastAgentMessage: lastAgentMessage(state.history) ?? this.turns.get(chatId)?.lastAgentMessage ?? null,
            pendingRequests: this.pendingFor(chatId).map((request) => ({ type: request.kind, requestId: request.requestId })),
            queuedMessages: queued,
            ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
        };
    }
    daemonPollMs() {
        return this.options.daemonQueuePollMs ?? DAEMON_QUEUE_POLL_MS;
    }
    /** Follow-ups for chats the app cannot be driven live for: queue the message and let the app send it. */
    async sendThroughAppQueue(params, whenBusy) {
        const meta = await this.threadMeta(params.chatId);
        if (!meta)
            throw new BridgeError(`Chat ${params.chatId} was not found.`);
        const [history, queued] = await Promise.all([
            this.recentTurns(params.chatId, 1).catch(() => []),
            this.queuedMessageIds(params.chatId).catch(() => []),
        ]);
        const busy = looksRunning(history.at(-1)) || queued.length > 0;
        if (busy && whenBusy === 'reject') {
            throw new BridgeError('This chat is running in the ChatGPT app or already has queued messages. Use whenBusy "queue" to send this message after the current work.');
        }
        if (busy && (whenBusy === 'steer' || whenBusy === 'interrupt')) {
            throw new BridgeError(`${APP_LIVE_CONTROL_REMOVED} Use whenBusy "queue" to send this message after the current turn, or steer it from the app.`);
        }
        if (params.model || params.effort || params.speed) {
            const turn = await this.resolveTurnOptions(params, meta.model);
            const model = turn.model ?? meta.model;
            if (!model)
                throw new BridgeError('This chat has no recorded model, so its reasoning effort cannot be changed.');
            await this.withRunner(async () => {
                await this.runner
                    .request('thread/resume', { threadId: params.chatId, excludeTurns: true, config: { thread_unload_delay_secs: 0 } })
                    .catch((error) => {
                    if (/active writer/i.test(errorMessage(error))) {
                        throw new BridgeError('The chat is loaded in the ChatGPT app, which owns its model settings, so they cannot be changed from here. The message was not sent. Send it without model, effort, or speed, or change them in the app.', { cause: error });
                    }
                    throw error;
                });
                await this.persistSettings(params.chatId, { model, effort: turn.effort ?? meta.reasoningEffort ?? null, speed: turn.speed ?? null });
                await this.runner.request('thread/unsubscribe', { threadId: params.chatId });
                await this.waitUntilRunnerReleases(params.chatId);
            });
        }
        return this.queueForApp(params.chatId, params.message);
    }
    interruptChat(chatId) {
        return this.withChatLock(chatId, () => this.interruptChatLocked(chatId));
    }
    async interruptChatLocked(chatId) {
        if (this.options.daemon) {
            const state = await this.daemonState(chatId);
            if (!state.running)
                return { chatId, interrupted: false, via: null, turnId: null };
            const turnId = this.requireActiveTurn(state);
            await this.withRunner(async () => {
                await this.runner.request('thread/resume', { threadId: chatId, excludeTurns: true });
                await this.runner.request('turn/interrupt', { threadId: chatId, turnId });
            });
            const queued = (await this.queuedMessageIds(chatId).catch(() => [])).length;
            return {
                chatId,
                interrupted: true,
                via: 'daemon',
                turnId,
                ...(queued > 0 ? { note: `${queued} queued message(s) will now be sent.` } : {}),
            };
        }
        const tracked = this.turns.get(chatId);
        if (tracked?.status === 'inProgress' && tracked.turnId) {
            await this.runner.request('turn/interrupt', { threadId: chatId, turnId: tracked.turnId });
            return { chatId, interrupted: true, via: 'bridge', turnId: tracked.turnId };
        }
        const live = (await this.desktop.liveState(chatId, 'definitive')).state;
        if (live?.running && live.activeTurnId) {
            await this.desktop.interruptTurn(chatId, live.activeTurnId);
            return { chatId, interrupted: true, via: 'app', turnId: live.activeTurnId };
        }
        if (!live && looksRunning((await this.recentTurns(chatId, 1).catch(() => [])).at(-1))) {
            throw new BridgeError(`${APP_LIVE_CONTROL_REMOVED} Stop it from the app.`);
        }
        return { chatId, interrupted: false, via: null, turnId: null };
    }
    async renameChat(chatId, title) {
        await this.withChatLock(chatId, () => this.withRunner(() => this.runner.request('thread/name/set', { threadId: chatId, name: title }).catch((error) => explainWriterLock(error, 'rename the chat'))));
        return { chatId, title };
    }
    archiveChat(chatId, archived) {
        return this.withChatLock(chatId, () => this.archiveChatLocked(chatId, archived));
    }
    async archiveChatLocked(chatId, archived) {
        if (archived) {
            const status = await this.getChatStatus(chatId);
            if (status.running || status.stateUnknown)
                throw new BridgeError('This chat is running. Interrupt it before archiving.');
            await this.withRunner(() => this.runner.request('thread/archive', { threadId: chatId }).catch((error) => explainWriterLock(error, 'archive the chat')));
        }
        else {
            await this.withRunner(() => this.runner.request('thread/unarchive', { threadId: chatId }).catch((error) => explainWriterLock(error, 'restore the chat')));
        }
        return { chatId, archived };
    }
    listPendingRequests(chatId) {
        return [...this.pending.values()].filter((request) => !chatId || request.chatId === chatId).map((request) => this.describePending(request));
    }
    respondToRequest(requestId, answer, answers, content) {
        const request = this.pending.get(requestId);
        if (!request)
            throw new BridgeError(`No pending request with id ${requestId}. It may have been answered or expired.`);
        const info = this.describePending(request);
        if (!info.answers.includes(answer))
            throw new BridgeError(`Invalid answer "${answer}". Use one of: ${info.answers.join(', ')}.`);
        switch (request.method) {
            case 'item/commandExecution/requestApproval':
            case 'item/fileChange/requestApproval':
                this.runner.respond(request.rpcId, { decision: answer });
                break;
            case 'execCommandApproval':
            case 'applyPatchApproval': {
                const legacy = { accept: 'approved', acceptForSession: 'approved_for_session', decline: 'denied', cancel: 'abort' };
                this.runner.respond(request.rpcId, { decision: legacy[answer] ?? 'denied' });
                break;
            }
            case 'item/tool/requestUserInput': {
                if (answer === 'cancel') {
                    this.runner.respondError(request.rpcId, -32800, 'Cancelled by the MCP client');
                    break;
                }
                const formatted = {};
                for (const [questionId, values] of Object.entries(answers ?? {}))
                    formatted[questionId] = { answers: values };
                this.runner.respond(request.rpcId, { answers: formatted });
                break;
            }
            case 'mcpServer/elicitation/request':
                this.runner.respond(request.rpcId, { action: answer, content: answer === 'accept' ? (content ?? {}) : null });
                break;
            default:
                this.runner.respondError(request.rpcId, -32800, 'Declined by the MCP client');
        }
        this.pending.delete(requestId);
        return { requestId, answered: answer };
    }
    // ---------------------------------------------------------------- helpers
    /** Operator flags (--sandbox, --approval-policy) win; a caller cannot loosen them. */
    forcedSetting(name, requested) {
        const forced = this.options[name];
        if (forced && requested && requested !== forced) {
            throw new BridgeError(`This server forces ${name} "${forced}", so "${requested}" is not allowed.`);
        }
        return forced ?? requested;
    }
    async withChatLock(chatId, operation) {
        const previous = this.chatLocks.get(chatId) ?? Promise.resolve();
        const run = previous.then(operation, operation);
        const settled = run.catch(() => undefined);
        this.chatLocks.set(chatId, settled);
        try {
            return await run;
        }
        finally {
            if (this.chatLocks.get(chatId) === settled)
                this.chatLocks.delete(chatId);
        }
    }
    statusFromLive(live) {
        return {
            chatId: live.chatId,
            location: 'app',
            running: live.running,
            activeTurnId: live.activeTurnId,
            title: live.title,
            cwd: live.cwd,
            model: live.model,
            reasoningEffort: live.reasoningEffort,
            speed: live.speed,
            lastTurn: live.latestTurnId ? { id: live.latestTurnId, status: live.latestTurnStatus ?? 'unknown', completedAt: null } : null,
            lastAgentMessage: live.lastAgentMessage,
            pendingRequests: live.pendingRequests,
            note: live.pendingRequests.length > 0 ? 'The chat is waiting for an approval or answer in the ChatGPT app.' : undefined,
        };
    }
    /** Persisted history marks a turn that is still running elsewhere as interrupted; correct it from live state. */
    async markRunningTurn(chatId, turns) {
        // The daemon reports live turn status itself.
        if (this.options.daemon)
            return;
        const last = turns.at(-1);
        if (!last || last.status !== 'interrupted' || last.completedAt)
            return;
        const tracked = this.turns.get(chatId);
        if (tracked?.status === 'inProgress' && tracked.turnId === last.id) {
            last.status = 'inProgress';
            return;
        }
        const live = await this.desktop.liveState(chatId, 'quick').catch(() => ({ state: null, uncertain: true }));
        if (live.state?.activeTurnId === last.id)
            last.status = 'inProgress';
    }
    async resolveTurnOptions(params, currentModel) {
        if (!params.model && !params.effort && !params.speed)
            return {};
        const models = await this.listModels();
        const model = findModel(models, params.model ?? currentModel);
        if (params.model && !model)
            throw new BridgeError(`Unknown model "${params.model}". Use list_models to see available models.`);
        return {
            model: params.model ? model?.id : undefined,
            effort: validateEffort(model, params.effort),
            speed: resolveSpeed(model, params.speed),
        };
    }
    async startBridgeTurn(chatId, text, turn) {
        const tracked = {
            chatId,
            turnId: null,
            status: 'inProgress',
            startedAt: new Date().toISOString(),
            completedAt: null,
            lastAgentMessage: null,
            error: null,
        };
        this.turns.set(chatId, tracked);
        const request = { threadId: chatId, input: textInput(text) };
        if (turn.model)
            request.model = turn.model;
        if (turn.effort)
            request.effort = turn.effort;
        if (turn.speed)
            request.serviceTier = turn.speed;
        try {
            const result = await this.runner.request('turn/start', request);
            const started = isRecord(result) && isRecord(result.turn) ? result.turn : null;
            tracked.turnId = tracked.turnId ?? asString(started?.id);
            const status = asString(started?.status);
            if (status && status !== 'inProgress' && tracked.status === 'inProgress')
                this.completeTrackedTurn(tracked, status, null);
            return tracked.turnId;
        }
        catch (error) {
            if (error instanceof AppServerError && error.code === APP_SERVER_TIMEOUT) {
                // The engine may have accepted the turn. Keep tracking it so the runner is not stopped under it,
                // and tell the caller not to resend blindly.
                this.expireUnconfirmedTurn(tracked);
                throw new BridgeError('The Codex engine did not confirm the message in time. It may still be running; check get_chat_status before sending it again.', { cause: error });
            }
            this.completeTrackedTurn(tracked, 'failed', errorMessage(error));
            throw error;
        }
    }
    expireUnconfirmedTurn(tracked) {
        const timer = setTimeout(() => {
            if (tracked.status === 'inProgress' && tracked.turnId === null && this.turns.get(tracked.chatId) === tracked) {
                this.completeTrackedTurn(tracked, 'failed', 'The engine never confirmed this turn.');
            }
        }, UNCONFIRMED_TURN_TIMEOUT_MS);
        timer.unref();
    }
    handleBusyBridgeChat(params, tracked, whenBusy) {
        if (whenBusy === 'reject') {
            throw new BridgeError('This chat is busy. Use whenBusy "steer" to add the message to the running turn, or "interrupt" to stop it first.');
        }
        const turnId = tracked.turnId;
        if (!turnId) {
            throw new BridgeError('The running turn has not reported its id yet. Try again in a moment.');
        }
        return this.withRunner(async () => {
            if (whenBusy === 'steer') {
                await this.runner.request('turn/steer', { threadId: params.chatId, expectedTurnId: turnId, input: textInput(params.message) });
                return { chatId: params.chatId, deliveredVia: 'bridge', action: 'steered', turnId };
            }
            await this.runner.request('turn/interrupt', { threadId: params.chatId, turnId });
            const stopped = await this.waitForBridgeTurn(params.chatId, 20_000);
            if (!stopped)
                throw new BridgeError('The running turn did not stop in time; the new message was not sent.');
            const meta = await this.threadMeta(params.chatId);
            const turn = await this.resolveTurnOptions(params, meta?.model ?? null);
            const newTurnId = await this.startBridgeTurn(params.chatId, params.message, turn);
            return { chatId: params.chatId, deliveredVia: 'bridge', action: 'interruptedAndStarted', turnId: newTurnId };
        });
    }
    async waitUntilAppIdle(chatId, timeoutMs) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const live = await this.desktop.liveState(chatId, 'quick');
            if (!live.state?.running)
                return;
            await sleep(500);
        }
        throw new BridgeError('The running turn did not stop in time; the new message was not sent.');
    }
    /** Resolves true once the bridge turn is no longer running, or false on timeout. */
    waitForBridgeTurn(chatId, timeoutMs) {
        if (this.turns.get(chatId)?.status !== 'inProgress')
            return Promise.resolve(true);
        return new Promise((resolveWait) => {
            const waiters = this.waiters.get(chatId) ?? new Set();
            const done = () => {
                clearTimeout(timer);
                waiters.delete(done);
                resolveWait(this.turns.get(chatId)?.status !== 'inProgress');
            };
            const timer = setTimeout(done, Math.max(0, timeoutMs));
            waiters.add(done);
            this.waiters.set(chatId, waiters);
        });
    }
    async threadMeta(chatId) {
        try {
            const result = await this.reader.request('thread/read', { threadId: chatId, includeTurns: false });
            return isRecord(result) ? summarizeThread(result.thread) : null;
        }
        catch (error) {
            log.debug('thread/read failed', { message: errorMessage(error) });
            return null;
        }
    }
    async recentTurns(chatId, count) {
        const page = await this.reader.request('thread/turns/list', {
            threadId: chatId,
            limit: count,
            sortDirection: 'desc',
            itemsView: 'full',
        });
        const options = { includeToolCalls: false, includeToolOutputs: false, includeReasoning: false, maxCharsPerItem: 8000 };
        return (isRecord(page) ? asArray(page.data) : [])
            .map((turn) => formatTurn(turn, options))
            .filter((turn) => turn !== null)
            .reverse();
    }
    async resolveProjectPath(project, create) {
        const trimmed = project.trim();
        if (trimmed.startsWith('/') || trimmed.startsWith('~')) {
            const path = resolve(expandHome(trimmed));
            if (!existsSync(path)) {
                if (!create)
                    return path;
                throw new BridgeError(`Folder ${path} does not exist.`);
            }
            return path;
        }
        const { projects } = await this.listProjects();
        const wanted = trimmed.toLowerCase();
        const match = projects.find((entry) => entry.label.toLowerCase() === wanted || entry.path.split('/').filter(Boolean).at(-1)?.toLowerCase() === wanted);
        if (!match) {
            throw new BridgeError(`Unknown project "${project}". Pass an absolute folder path or a name from list_projects.`);
        }
        return match.path;
    }
    newChatFolder(prompt) {
        const base = join(isAbsolute(this.options.workspaceRoot) ? this.options.workspaceRoot : resolve(this.options.workspaceRoot), today());
        const slug = slugFromPrompt(prompt);
        let candidate = join(base, slug);
        for (let suffix = 2; existsSync(candidate); suffix += 1)
            candidate = join(base, `${slug}-${suffix}`);
        mkdirSync(candidate, { recursive: true });
        return candidate;
    }
    pendingFor(chatId) {
        return this.listPendingRequests(chatId);
    }
    describePending(request) {
        const params = request.params;
        const base = { requestId: request.key, chatId: request.chatId, turnId: request.turnId, createdAt: request.createdAt };
        switch (request.method) {
            case 'item/commandExecution/requestApproval':
            case 'execCommandApproval': {
                const command = asString(params.command) ?? (Array.isArray(params.command) ? params.command.join(' ') : '');
                const reason = asString(params.reason);
                return {
                    ...base,
                    kind: 'commandApproval',
                    summary: truncate(`Run command: ${command}${reason ? ` (${reason})` : ''}`, 600),
                    answers: ['accept', 'acceptForSession', 'decline', 'cancel'],
                };
            }
            case 'item/fileChange/requestApproval':
            case 'applyPatchApproval':
                return {
                    ...base,
                    kind: 'fileChangeApproval',
                    summary: truncate(`Apply file changes${asString(params.reason) ? `: ${asString(params.reason)}` : ''}`, 600),
                    answers: ['accept', 'acceptForSession', 'decline', 'cancel'],
                };
            case 'item/tool/requestUserInput': {
                const questions = asArray(params.questions)
                    .filter(isRecord)
                    .map((question) => ({
                    id: asString(question.id) ?? '',
                    question: asString(question.question) ?? asString(question.header) ?? '',
                    options: asArray(question.options)
                        .map((option) => (isRecord(option) ? asString(option.label) : asString(option)))
                        .filter((option) => option !== null),
                }));
                return { ...base, kind: 'userInput', summary: 'The agent asked a question.', answers: ['answer', 'cancel'], questions };
            }
            case 'mcpServer/elicitation/request':
                return {
                    ...base,
                    kind: 'mcpElicitation',
                    summary: truncate(`${asString(params.serverName) ?? 'An MCP server'} asks: ${asString(params.message) ?? ''}`, 600),
                    answers: ['accept', 'decline', 'cancel'],
                };
            case 'item/permissions/requestApproval':
                return { ...base, kind: 'permissions', summary: 'The agent asked for extra permissions.', answers: ['decline'] };
            default:
                return { ...base, kind: 'other', summary: request.method, answers: ['decline'] };
        }
    }
    async withRunner(operation) {
        this.cancelRunnerStop();
        this.runnerOperations += 1;
        try {
            return await operation();
        }
        finally {
            this.runnerOperations -= 1;
            this.scheduleRunnerStop();
        }
    }
    runnerBusy() {
        if (this.runnerOperations > 0 || this.pending.size > 0)
            return true;
        for (const tracked of this.turns.values())
            if (tracked.status === 'inProgress')
                return true;
        return false;
    }
    /** Stops the runner once it is idle so the chats it loaded can be opened in the app again. */
    scheduleRunnerStop() {
        this.cancelRunnerStop();
        // The daemon outlives this server and holds the chats either way; keep one open connection.
        if (this.options.daemon)
            return;
        const timer = setTimeout(() => {
            this.runnerStopTimer = null;
            if (this.runnerBusy() || !this.runner.isRunning())
                return;
            log.debug('stopping idle runner to release chats');
            this.runner.stop();
        }, RUNNER_IDLE_STOP_MS);
        timer.unref();
        this.runnerStopTimer = timer;
    }
    cancelRunnerStop() {
        if (this.runnerStopTimer)
            clearTimeout(this.runnerStopTimer);
        this.runnerStopTimer = null;
    }
    completeTrackedTurn(tracked, status, error) {
        tracked.status = status;
        tracked.completedAt = new Date().toISOString();
        tracked.error = error;
        for (const waiter of this.waiters.get(tracked.chatId) ?? [])
            waiter();
        this.waiters.delete(tracked.chatId);
        for (const [key, request] of this.pending) {
            if (request.chatId === tracked.chatId)
                this.pending.delete(key);
        }
        this.scheduleRunnerStop();
    }
    onNotification(notification) {
        const params = isRecord(notification.params) ? notification.params : {};
        if (notification.method === 'serverRequest/resolved') {
            // The server resolved a request itself (for example a question that timed out); stop offering it.
            const rpcId = params.requestId;
            for (const [key, request] of this.pending) {
                if (request.rpcId === rpcId)
                    this.pending.delete(key);
            }
            this.scheduleRunnerStop();
            return;
        }
        const chatId = asString(params.threadId);
        if (!chatId)
            return;
        const tracked = this.turns.get(chatId);
        if (!tracked)
            return;
        switch (notification.method) {
            case 'turn/started': {
                const turn = isRecord(params.turn) ? params.turn : {};
                tracked.turnId = asString(turn.id) ?? tracked.turnId;
                return;
            }
            case 'turn/completed': {
                const turn = isRecord(params.turn) ? params.turn : {};
                const error = isRecord(turn.error) ? asString(turn.error.message) : null;
                if (tracked.turnId === null || tracked.turnId === asString(turn.id)) {
                    tracked.turnId = asString(turn.id) ?? tracked.turnId;
                    this.completeTrackedTurn(tracked, asString(turn.status) ?? 'completed', error);
                }
                return;
            }
            case 'item/completed': {
                const item = isRecord(params.item) ? params.item : {};
                if (item.type === 'agentMessage' && typeof item.text === 'string')
                    tracked.lastAgentMessage = item.text;
                return;
            }
            default:
                return;
        }
    }
    onServerRequest(request) {
        const params = isRecord(request.params) ? request.params : {};
        const supported = [
            'item/commandExecution/requestApproval',
            'item/fileChange/requestApproval',
            'item/tool/requestUserInput',
            'mcpServer/elicitation/request',
            'item/permissions/requestApproval',
            'execCommandApproval',
            'applyPatchApproval',
        ];
        if (!supported.includes(request.method)) {
            this.runner.respondError(request.id, -32601, `chatgpt-desktop-mcp does not handle ${request.method}`);
            return;
        }
        const key = `req_${this.nextPendingKey++}`;
        this.pending.set(key, {
            key,
            rpcId: request.id,
            method: request.method,
            params,
            chatId: asString(params.threadId) ?? asString(params.conversationId),
            turnId: asString(params.turnId),
            createdAt: new Date().toISOString(),
        });
        log.info('chat is waiting for an answer', { requestId: key, method: request.method });
    }
    onRunnerExit() {
        for (const tracked of this.turns.values()) {
            if (tracked.status === 'inProgress')
                this.completeTrackedTurn(tracked, 'failed', 'codex app-server stopped');
        }
        this.pending.clear();
    }
}
