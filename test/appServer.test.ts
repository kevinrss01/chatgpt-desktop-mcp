import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { AppServerClient } from '../src/appServer.js';

/** A daemon control socket that answers JSON-RPC requests over WebSocket, like `codex app-server --listen unix://`. */
async function startFakeDaemon(): Promise<{ socketPath: string; received: string[]; close: () => void }> {
  const socketPath = join(mkdtempSync(join(tmpdir(), 'cdm-daemon-')), 'control.sock');
  const received: string[] = [];
  const server = createServer();
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (socket) => {
    socket.on('message', (data) => {
      const message = JSON.parse(data.toString()) as { id?: number; method: string };
      received.push(message.method);
      if (message.id === undefined) return;
      const result = message.method === 'initialize' ? { userAgent: 'fake-daemon', platformOs: 'macos' } : { data: ['chat-1'] };
      socket.send(JSON.stringify({ id: message.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    socketPath,
    received,
    close: () => {
      for (const client of sockets.clients) client.terminate();
      server.close();
    },
  };
}

describe('AppServerClient', () => {
  let cleanup: (() => void) | null = null;
  afterEach(() => cleanup?.());

  it('talks to a running daemon over its control socket instead of starting a process', async () => {
    const daemon = await startFakeDaemon();
    cleanup = daemon.close;
    const client = new AppServerClient({ binary: '/nonexistent/codex', clientVersion: 'test', socketPath: daemon.socketPath });

    await expect(client.request('thread/loaded/list', {})).resolves.toEqual({ data: ['chat-1'] });
    expect(client.serverInfo.userAgent).toBe('fake-daemon');
    expect(daemon.received).toEqual(['initialize', 'initialized', 'thread/loaded/list']);
    client.stop();
    expect(client.isRunning()).toBe(false);
  });

  it('reports a daemon that is not running', async () => {
    const socketPath = join(mkdtempSync(join(tmpdir(), 'cdm-daemon-')), 'missing.sock');
    const client = new AppServerClient({ binary: '/nonexistent/codex', clientVersion: 'test', socketPath });
    await expect(client.request('thread/loaded/list', {})).rejects.toThrow(/Could not connect to the codex app-server daemon/);
  });
});
