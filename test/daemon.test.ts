import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import type { AppServerClient } from '../src/appServer.js';
import { DesktopBridge, type BridgeOptions } from '../src/bridge.js';
import type { DesktopApp } from '../src/desktop.js';
import { createMcpServer } from '../src/tools.js';
import { readContextUsage } from '../src/usage.js';
import { fakeOpenCodex } from './fakeOpenCodex.js';

/**
 * A codex app-server daemon shared with Codex apps over SSH or Remote. A turn may be
 * running that this server did not start (activeTurn), and the daemon reports it. Like
 * the real daemon, it sends the next queued message itself when a turn ends.
 */
class FakeDaemon extends EventEmitter {
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly startedInputs: string[] = [];
  activeTurn: string | null = null;
  /** Like the real daemon a moment after turn/start: the new turn is not reported yet. */
  lagging = false;
  autoDrain = true;
  queue: Array<{ id: string; text: string }> = [];
  finished: Array<{ id: string; status: string; completedAt: number; startedAt?: number; items: unknown[] }> = [];
  private queueKey = 0;

  private startTurn(text: string): string {
    if (this.activeTurn) throw new Error('thread already has an active turn');
    this.startedInputs.push(text);
    const id = `turn-${this.startedInputs.length}`;
    if (!this.lagging) this.activeTurn = id;
    return id;
  }

  /** Ends the running turn; it then shows in history, and the next queued message starts. */
  finish(status = 'completed'): void {
    if (this.activeTurn) this.finished.push({ id: this.activeTurn, status, completedAt: 2, items: [{ type: 'agentMessage', text: 'Previous answer' }] });
    this.activeTurn = null;
    const next = this.autoDrain ? this.queue.shift() : undefined;
    if (next) this.startTurn(next.text);
  }

  async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method, params });
    const text = () => String((params.input as Array<{ text: string }>)[0]?.text);
    switch (method) {
      case 'model/list':
        return { data: [{ id: 'gpt-test', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }], serviceTiers: [] }] };
      case 'thread/read':
        if (params.threadId === 'missing') throw new Error('thread not found: missing');
        return { thread: { id: params.threadId, model: 'gpt-test', name: 'Chat', path: null, status: this.activeTurn ? { type: 'active', activeFlags: [] } : { type: 'idle' } } };
      case 'thread/turns/list':
        return {
          data: [
            ...(this.activeTurn ? [{ id: this.activeTurn, status: 'inProgress', startedAt: Date.now() / 1000 - 120, items: [{ type: 'userMessage', content: [] }] }] : []),
            ...(this.finished.length > 0 ? [...this.finished].reverse() : [{ id: 'done', status: 'completed', completedAt: 1, items: [{ type: 'agentMessage', text: 'Previous answer' }] }]),
          ].slice(0, Number(params.limit ?? 2)),
          nextCursor: null,
        };
      case 'thread/list':
        return { data: [{ id: 'busy-chat', status: { type: 'active', activeFlags: [] } }, { id: 'idle-chat', status: { type: 'idle' } }], nextCursor: null };
      case 'thread/queue/add': {
        const id = `queued-${++this.queueKey}`;
        this.queue.push({ id, text: text() });
        return { queuedSubmission: { id, clientUserMessageId: params.clientUserMessageId, input: params.input } };
      }
      case 'thread/queue/list':
        return { data: this.queue.map(({ id }) => ({ id })), nextCursor: null };
      case 'thread/queue/start': {
        const next = this.queue.shift();
        if (!next) throw new Error('no queued message');
        return { turn: { id: this.startTurn(next.text), status: 'inProgress' } };
      }
      case 'turn/interrupt':
        this.finish('interrupted');
        return {};
      case 'turn/start':
        return { turn: { id: this.startTurn(text()), status: 'inProgress' } };
      case 'account/rateLimits/read':
        return {
          ordinaryUsageAllowed: true,
          rateLimitsByLimitId: { codex: { limitId: 'codex', planType: 'pro', primary: { usedPercent: 14, windowDurationMins: 10080, resetsAt: Date.now() / 1000 + 3600 }, credits: { unlimited: false, balance: '225.5' } } },
        };
      default:
        return {};
    }
  }

  isRunning(): boolean {
    return true;
  }

  stop(): void {}
  respond(): void {}
  respondError(): void {}
}

const noApp = { liveState: vi.fn(async () => ({ state: null, uncertain: false })) } as unknown as DesktopApp;

function makeDaemonBridge(options: Partial<BridgeOptions> = {}, daemon = new FakeDaemon()) {
  const client = daemon as unknown as AppServerClient;
  const bridge = new DesktopBridge(client, client, noApp, {
    workspaceRoot: mkdtempSync(join(tmpdir(), 'cdm-daemon-bridge-')),
    daemon: true,
    daemonQueuePollMs: 10,
    daemonQueueNudgeMs: 20,
    openCodexCli: '/nonexistent/ocx',
    ...options,
  });
  return { bridge, daemon };
}

describe('daemon mode', () => {
  it('sees a turn started from a Codex app and reports the chat as running', async () => {
    const { bridge, daemon } = makeDaemonBridge();
    daemon.activeTurn = 'app-turn';
    await expect(bridge.getChatStatus('chat-1')).resolves.toMatchObject({ location: 'daemon', running: true, activeTurnId: 'app-turn' });
    daemon.finish();
    await expect(bridge.getChatStatus('chat-1')).resolves.toMatchObject({ running: false, lastAgentMessage: 'Previous answer' });
    expect(noApp.liveState).not.toHaveBeenCalled();
  });

  it('marks running chats in list_chats', async () => {
    const { bridge } = makeDaemonBridge();
    const { chats } = await bridge.listChats({});
    expect(chats.map((chat) => [chat.id, chat.running])).toEqual([['busy-chat', true], ['idle-chat', false]]);
  });

  it("queues messages for a busy chat in the daemon's queue, which sends them in order", async () => {
    const { bridge, daemon } = makeDaemonBridge();
    daemon.activeTurn = 'app-turn';

    await expect(bridge.sendMessage({ chatId: 'chat-1', message: 'First' })).resolves.toMatchObject({ action: 'queued', turnId: 'app-turn', position: 1, queuedMessageId: 'queued-1' });
    await expect(bridge.sendMessage({ chatId: 'chat-1', message: 'Second' })).resolves.toMatchObject({ action: 'queued', position: 2 });
    await expect(bridge.getChatStatus('chat-1')).resolves.toMatchObject({ running: true, queuedMessages: 2 });
    expect(daemon.startedInputs).toEqual([]);

    daemon.finish();
    expect(daemon.startedInputs).toEqual(['First']);
    await expect(bridge.getChatStatus('chat-1')).resolves.toMatchObject({ running: true, queuedMessages: 1 });
    daemon.finish();
    daemon.finish();
    expect(daemon.startedInputs).toEqual(['First', 'Second']);
    expect(daemon.calls.some((call) => call.method === 'turn/interrupt' || call.method === 'turn/start')).toBe(false);
  });

  it('keeps watching queued chats across a restart and starts a message left on an idle chat', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'cdm-state-'));
    const daemon = new FakeDaemon();
    daemon.autoDrain = false;
    daemon.activeTurn = 'app-turn';
    const first = makeDaemonBridge({ stateDir, daemonQueueNudgeMs: 60_000 }, daemon);
    await first.bridge.sendMessage({ chatId: 'chat-1', message: 'Survive' });
    expect(JSON.parse(readFileSync(join(stateDir, 'daemon-queue.json'), 'utf8')).chats).toHaveProperty('chat-1');

    // A new server process starts while the message still waits on a chat that went idle.
    daemon.finish();
    makeDaemonBridge({ stateDir }, daemon);
    await vi.waitFor(() => expect(daemon.startedInputs).toEqual(['Survive']));
    expect(daemon.calls.filter((call) => call.method === 'thread/queue/start')).toHaveLength(1);
    daemon.finish();
    await vi.waitFor(() => expect(JSON.parse(readFileSync(join(stateDir, 'daemon-queue.json'), 'utf8')).chats).toEqual({}));
  });

  it('steers and interrupts a turn this server did not start', async () => {
    const { bridge, daemon } = makeDaemonBridge();
    daemon.activeTurn = 'app-turn';
    await expect(bridge.sendMessage({ chatId: 'chat-1', message: 'Also this', whenBusy: 'steer' })).resolves.toMatchObject({ action: 'steered', turnId: 'app-turn' });
    expect(daemon.calls.find((call) => call.method === 'turn/steer')?.params).toMatchObject({ expectedTurnId: 'app-turn' });

    await expect(bridge.sendMessage({ chatId: 'chat-1', message: 'Instead', whenBusy: 'interrupt' })).resolves.toMatchObject({ action: 'interruptedAndStarted', turnId: 'turn-1' });
    expect(daemon.calls.find((call) => call.method === 'turn/interrupt')?.params).toMatchObject({ turnId: 'app-turn' });

    // That turn ends, then someone starts another one from a Codex app.
    daemon.finish();
    daemon.activeTurn = 'other-turn';
    await expect(bridge.sendMessage({ chatId: 'chat-1', message: 'No', whenBusy: 'reject' })).rejects.toThrow(/busy/);
    await expect(bridge.interruptChat('chat-1')).resolves.toMatchObject({ interrupted: true, via: 'daemon', turnId: 'other-turn' });
    await expect(bridge.interruptChat('chat-1')).resolves.toMatchObject({ interrupted: false });
  });

  it('rejects an unknown effort before queueing it', async () => {
    const { bridge, daemon } = makeDaemonBridge();
    daemon.activeTurn = 'app-turn';
    await expect(bridge.sendMessage({ chatId: 'chat-1', message: 'Later', effort: 'ludicrous' })).rejects.toThrow(/effort/i);
    expect(daemon.queue).toEqual([]);
  });

  it('treats a turn it just started as running until the daemon shows it finished', async () => {
    const { bridge, daemon } = makeDaemonBridge({ daemonQueueNudgeMs: 60_000 });
    daemon.lagging = true;
    await bridge.sendMessage({ chatId: 'chat-1', message: 'Start' });
    await expect(bridge.getChatStatus('chat-1')).resolves.toMatchObject({ running: true, activeTurnId: 'turn-1' });
    await expect(bridge.sendMessage({ chatId: 'chat-1', message: 'Next' })).resolves.toMatchObject({ action: 'queued' });
    daemon.finished.push({ id: 'turn-1', status: 'completed', completedAt: 2, items: [{ type: 'agentMessage', text: 'Started' }] });
    await expect(bridge.getChatStatus('chat-1')).resolves.toMatchObject({ running: false, lastAgentMessage: 'Started', queuedMessages: 1 });
  });

  it('gives an overview of agents, most urgent first', async () => {
    const { bridge, daemon } = makeDaemonBridge();
    vi.spyOn(bridge, 'listChats').mockResolvedValue({
      chats: [
        { id: 'quiet', title: 'Quiet', preview: '', cwd: null, model: null, reasoningEffort: null, source: 'vscode', createdAt: null, updatedAt: '2000-01-01T00:00:00.000Z', running: false },
        { id: 'busy', title: 'Busy', preview: '', cwd: null, model: null, reasoningEffort: null, source: 'vscode', createdAt: null, updatedAt: new Date().toISOString(), running: true },
      ],
      nextCursor: null,
    });
    daemon.activeTurn = 'app-turn';
    const { summary, agents } = await bridge.overview({});
    expect(agents.map((agent) => [agent.chatId, agent.state])).toEqual([['busy', 'working']]);
    expect(agents[0]).toMatchObject({ runningForMinutes: 2, lastMessage: 'Previous answer' });
    expect(summary).toMatchObject({ working: 1, idle: 0 });
  });

  it('waits for the first of several chats to finish', async () => {
    const { bridge, daemon } = makeDaemonBridge();
    daemon.activeTurn = 'app-turn';
    setTimeout(() => daemon.finish(), 30);
    const result = await bridge.waitForChats(['chat-1', 'missing'], 'any', 2_000);
    expect(result).toMatchObject({ timedOut: false, missing: ['missing'], running: [] });
    expect(result.finished[0]).toMatchObject({ chatId: 'chat-1', lastAgentMessage: 'Previous answer' });
    await expect(bridge.waitForChats(['missing'], 'any', 100)).rejects.toThrow(/not found/);
  });

  it('reports account limits, OpenCodex accounts, rotation, and spend in one call', async () => {
    const { bridge } = makeDaemonBridge({ openCodex: fakeOpenCodex().openCodex });
    const usage = await bridge.getUsage({});
    expect(usage.summary).toEqual([
      'OpenCodex 2.100.12 routes every Codex chat on this Mac through 4 accounts (openai, anthropic).',
      'Rotation: anthropic: picks the account with the most quota left, moving on at 90% of the 5-hour window.',
      'Spend through OpenCodex today: 185 requests, about $37.07 (anthropic $36.85, openai $0.22).',
      expect.stringMatching(/^Codex pro: weekly 14% \(resets in (59m|1h 0m)\); 226 credits left\.$/),
      expect.stringMatching(/^openai pro \(pro, active\): weekly 15%/),
      expect.stringMatching(/^anthropic Copyfy \(max_5x, active\): 5h 69% .*weekly 39%.*weekly Fable 7%/),
      'anthropic s***e@example.com (max_20x): 5h 5%, weekly 4%.',
      'anthropic Spare (max_5x, Refresh failed, needs sign-in again): no usage reported.',
    ]);
    expect(usage.openCodex).toMatchObject({ routesCodex: true, providers: { anthropic: '3 accounts, 2 usable; active Copyfy: 5h 69%, weekly 39%' } });
    expect(JSON.stringify(usage)).not.toMatch(/hidden@example\.com|secret@example\.com/);
  });

  it('shows which OpenCodex account serves each chat and model', async () => {
    const { bridge } = makeDaemonBridge({ openCodex: fakeOpenCodex().openCodex });
    await expect(bridge.getChatStatus('chat-1')).resolves.toMatchObject({ openCodex: { provider: 'anthropic', account: 'Copyfy', recent: { failed: 1, failovers: 1, estimatedCostUsd: 0.75 } } });
    const { agents } = await bridge.overview({});
    expect(agents.find((agent) => agent.chatId === 'busy-chat')).toMatchObject({ provider: 'openai', account: 'pro' });
    await expect(bridge.listModelsWithRouting()).resolves.toMatchObject({
      routing: expect.stringMatching(/^OpenCodex 2\.100\.12 serves every model/),
      providers: { openai: '1 account, 1 usable; active pro: weekly 15%' },
      models: [{ id: 'gpt-test', provider: 'openai', via: 'opencodex' }],
    });
  });

  it('works the same without OpenCodex', async () => {
    const { bridge } = makeDaemonBridge();
    const usage = await bridge.getUsage({});
    expect(usage.summary).toEqual(['OpenCodex is not installed on this Mac: chats use the Codex sign-in only.', expect.stringMatching(/^Codex pro: weekly 14%/)]);
    expect(usage.openCodex).toEqual({ installed: false });
    await expect(bridge.getChatStatus('chat-1')).resolves.not.toHaveProperty('openCodex');
    await expect(bridge.listModelsWithRouting()).resolves.toMatchObject({ models: [{ id: 'gpt-test', provider: 'openai', via: 'codex' }] });
    await expect(bridge.switchAccount('anthropic', 'Copyfy')).rejects.toThrow(/not installed/);
  });
});

describe('context use', () => {
  it('reads the latest token count from the end of a rollout file', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'cdm-rollout-')), 'rollout.jsonl');
    const event = (input: number) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: input, output_tokens: 1000 }, total_token_usage: { total_tokens: 5_000_000 }, model_context_window: 950_000 } } });
    writeFileSync(file, [event(100_000), JSON.stringify({ type: 'response_item', payload: { text: 'x'.repeat(3 * 1024 * 1024) } }), event(698_000), '{"type":"event_msg","payload":{"type":"agent_message"}}', ''].join('\n'));
    expect(readContextUsage(file)).toEqual({ usedTokens: 699_000, windowTokens: 950_000, usedPercent: 74, leftPercent: 26, totalTokensProcessed: 5_000_000 });
    expect(readContextUsage(join(file, 'missing'))).toBeNull();
  });
});

describe('daemon tools', () => {
  async function connect(bridge: DesktopBridge): Promise<Client> {
    const server = createMcpServer(bridge, 'control', '0.0.0-test');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientTransport);
    return client;
  }

  it('explains the shared engine and accepts reasoningEffort, the name results use', async () => {
    const createChat = vi.fn(async () => ({ chatId: 'chat-1', turnId: 'turn-1', turnStarted: true }));
    const bridge = { runsInDaemon: true, createChat } as unknown as DesktopBridge;
    const client = await connect(bridge);
    expect(client.getInstructions()).toMatch(/queues the message by default/);
    expect(client.getInstructions()).toMatch(/overview shows every chat/);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['overview', 'wait_for_chats', 'get_usage']));
    await client.callTool({ name: 'create_chat', arguments: { prompt: 'Hi', reasoningEffort: 'low' } });
    expect(createChat).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'Hi', effort: 'low' }));
    expect(createChat.mock.calls[0]?.[0]).not.toHaveProperty('reasoningEffort');
  });

  it('describes OpenCodex only on a Mac that has it', async () => {
    const withOpenCodex = await connect({ runsInDaemon: true, openCodex: fakeOpenCodex().openCodex } as unknown as DesktopBridge);
    expect(withOpenCodex.getInstructions()).toMatch(/OpenCodex runs on this Mac/);
    expect((await withOpenCodex.listTools()).tools.map((tool) => tool.name)).toContain('switch_account');
    const without = await connect({ runsInDaemon: true, openCodex: null } as unknown as DesktopBridge);
    expect(without.getInstructions()).not.toMatch(/OpenCodex/);
  });
});
