import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import type { AppServerClient } from '../src/appServer.js';
import { DesktopBridge } from '../src/bridge.js';
import type { DesktopApp } from '../src/desktop.js';
import { createMcpServer } from '../src/tools.js';

/**
 * A codex app-server daemon shared with Codex apps over SSH or Remote. A turn may
 * be running that this server did not start (activeTurn), and the daemon reports it.
 */
class FakeDaemon extends EventEmitter {
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  activeTurn: string | null = null;
  started = 0;
  /** Like the real daemon a moment after turn/start: the new turn is not reported yet. */
  lagging = false;
  finished: Array<{ id: string; status: string; completedAt: number; items: unknown[] }> = [];

  /** Ends the running turn; it then shows in history like on the real daemon. */
  finish(status = 'completed'): void {
    if (this.activeTurn) this.finished.push({ id: this.activeTurn, status, completedAt: 2, items: [{ type: 'agentMessage', text: 'Previous answer' }] });
    this.activeTurn = null;
  }

  async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method, params });
    switch (method) {
      case 'model/list':
        return { data: [{ id: 'gpt-test', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }], serviceTiers: [] }] };
      case 'thread/read':
        return { thread: { id: params.threadId, model: 'gpt-test', name: 'Chat', status: this.activeTurn ? { type: 'active', activeFlags: [] } : { type: 'idle' } } };
      case 'thread/turns/list':
        return {
          data: this.activeTurn
            ? [{ id: this.activeTurn, status: 'inProgress', items: [{ type: 'userMessage', content: [] }] }]
            : this.finished.length > 0
              ? [...this.finished].reverse()
              : [{ id: 'done', status: 'completed', completedAt: 1, items: [{ type: 'agentMessage', text: 'Previous answer' }] }],
          nextCursor: null,
        };
      case 'thread/list':
        return { data: [{ id: 'busy-chat', status: { type: 'active', activeFlags: [] } }, { id: 'idle-chat', status: { type: 'idle' } }], nextCursor: null };
      case 'turn/interrupt':
        this.finish('interrupted');
        return {};
      case 'turn/start': {
        if (this.activeTurn) throw new Error('thread already has an active turn');
        this.started += 1;
        const id = `bridge-turn-${this.started}`;
        if (!this.lagging) this.activeTurn = id;
        return { turn: { id, status: 'inProgress' } };
      }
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

function makeDaemonBridge() {
  const daemon = new FakeDaemon();
  const client = daemon as unknown as AppServerClient;
  const bridge = new DesktopBridge(client, client, noApp, {
    workspaceRoot: mkdtempSync(join(tmpdir(), 'cdm-daemon-bridge-')),
    daemon: true,
    daemonQueuePollMs: 10,
  });
  return { bridge, daemon };
}

const started = (daemon: FakeDaemon) => daemon.calls.filter((call) => call.method === 'turn/start');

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

  it('queues a message for a busy chat by default and sends it once the turn ends', async () => {
    const { bridge, daemon } = makeDaemonBridge();
    daemon.activeTurn = 'app-turn';

    const first = await bridge.sendMessage({ chatId: 'chat-1', message: 'First' });
    const second = await bridge.sendMessage({ chatId: 'chat-1', message: 'Second' });
    expect(first).toMatchObject({ action: 'queued', turnId: 'app-turn', position: 1 });
    expect(second).toMatchObject({ action: 'queued', position: 2 });
    await expect(bridge.getChatStatus('chat-1')).resolves.toMatchObject({ running: true, queuedMessages: 2 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(started(daemon)).toHaveLength(0);

    daemon.finish();
    await vi.waitFor(() => expect(started(daemon)).toHaveLength(1));
    expect(started(daemon)[0]?.params.input).toMatchObject([{ text: 'First' }]);
    // The first queued message is running now, so the second waits for it.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(started(daemon)).toHaveLength(1);
    await expect(bridge.getChatStatus('chat-1')).resolves.toMatchObject({ running: true, activeTurnId: 'bridge-turn-1', queuedMessages: 1 });
    daemon.finish();
    await vi.waitFor(() => expect(started(daemon)).toHaveLength(2));
    expect(started(daemon)[1]?.params.input).toMatchObject([{ text: 'Second' }]);
    expect(daemon.calls.some((call) => call.method === 'turn/interrupt')).toBe(false);
  });

  it('steers and interrupts a turn this server did not start', async () => {
    const { bridge, daemon } = makeDaemonBridge();
    daemon.activeTurn = 'app-turn';
    await expect(bridge.sendMessage({ chatId: 'chat-1', message: 'Also this', whenBusy: 'steer' })).resolves.toMatchObject({ action: 'steered', turnId: 'app-turn' });
    expect(daemon.calls.find((call) => call.method === 'turn/steer')?.params).toMatchObject({ expectedTurnId: 'app-turn' });

    await expect(bridge.sendMessage({ chatId: 'chat-1', message: 'Instead', whenBusy: 'interrupt' })).resolves.toMatchObject({ action: 'interruptedAndStarted', turnId: 'bridge-turn-1' });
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
    await expect(bridge.getChatStatus('chat-1')).resolves.toMatchObject({ queuedMessages: 0 });
  });

  it('treats a turn it just started as running until the daemon shows it finished', async () => {
    const { bridge, daemon } = makeDaemonBridge();
    daemon.lagging = true;
    await bridge.sendMessage({ chatId: 'chat-1', message: 'Start' });
    await expect(bridge.getChatStatus('chat-1')).resolves.toMatchObject({ running: true, activeTurnId: 'bridge-turn-1' });
    await expect(bridge.sendMessage({ chatId: 'chat-1', message: 'Next' })).resolves.toMatchObject({ action: 'queued' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(started(daemon)).toHaveLength(1);

    daemon.finished.push({ id: 'bridge-turn-1', status: 'completed', completedAt: 2, items: [{ type: 'agentMessage', text: 'Started' }] });
    await vi.waitFor(() => expect(started(daemon)).toHaveLength(2));
    expect(started(daemon)[1]?.params.input).toMatchObject([{ text: 'Next' }]);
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
    await client.callTool({ name: 'create_chat', arguments: { prompt: 'Hi', reasoningEffort: 'low' } });
    expect(createChat).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'Hi', effort: 'low' }));
    expect(createChat.mock.calls[0]?.[0]).not.toHaveProperty('reasoningEffort');
  });
});
