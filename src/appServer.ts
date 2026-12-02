import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';
import WebSocket from 'ws';
import { log } from './log.js';
import { isRecord } from './util.js';

export class AppServerError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'AppServerError';
  }
}

/** Error code used when the app-server does not answer in time; the request may still have been applied. */
export const APP_SERVER_TIMEOUT = -32001;

export interface AppServerNotification {
  method: string;
  params: unknown;
}

export interface AppServerRequest {
  id: string | number;
  method: string;
  params: unknown;
}

export interface AppServerOptions {
  binary: string;
  clientVersion: string;
  requestTimeoutMs?: number;
  /**
   * Control socket of a running `codex app-server` daemon. When set, the client
   * connects to that daemon instead of starting its own process, so the chats it
   * runs belong to the daemon.
   */
  socketPath?: string;
}

/** An open link to an app-server: a child process over stdio, or a daemon over its control socket. */
interface Connection {
  send(message: string): void;
  close(): void;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** Streaming deltas the bridge never uses; opting out keeps stdout traffic small. */
const OPTED_OUT_NOTIFICATIONS = [
  'item/agentMessage/delta',
  'item/plan/delta',
  'item/reasoning/textDelta',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/summaryPartAdded',
  'item/commandExecution/outputDelta',
  'item/commandExecution/terminalInteraction',
  'item/fileChange/outputDelta',
  'item/fileChange/patchUpdated',
  'item/mcpToolCall/progress',
  'thread/tokenUsage/updated',
  'turn/diff/updated',
];

/** Environment for the child process: keep CODEX_HOME, drop per-session Codex variables. */
function childEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('CODEX_') && key !== 'CODEX_HOME') continue;
    env[key] = value;
  }
  return env;
}

/**
 * JSON-RPC client for `codex app-server`, over the stdio of a child process or
 * the WebSocket control socket of a running daemon. Both share ~/.codex with the
 * desktop app, so they see the same chats, projects, config, and sign-in.
 */
export class AppServerClient extends EventEmitter {
  private connection: Connection | null = null;
  private starting: Promise<void> | null = null;
  private ready = false;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly stderrTail: string[] = [];
  serverInfo: { userAgent: string | null; platformOs: string | null } = { userAgent: null, platformOs: null };

  constructor(private readonly options: AppServerOptions) {
    super();
  }

  get binary(): string {
    return this.options.binary;
  }

  async ensureStarted(): Promise<void> {
    if (this.ready && this.connection) return;
    if (!this.starting) {
      this.starting = this.connectAndInitialize().finally(() => {
        this.starting = null;
      });
    }
    await this.starting;
  }

  async request<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    await this.ensureStarted();
    return (await this.rawRequest(method, params, timeoutMs)) as T;
  }

  respond(id: string | number, result: unknown): void {
    this.write({ id, result });
  }

  respondError(id: string | number, code: number, message: string): void {
    this.write({ id, error: { code, message } });
  }

  recentStderr(): string[] {
    return [...this.stderrTail];
  }

  stop(): void {
    const connection = this.connection;
    this.connection = null;
    this.ready = false;
    const stopped = new AppServerError(-32000, 'codex app-server was stopped');
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(stopped);
    }
    this.pending.clear();
    connection?.close();
  }

  isRunning(): boolean {
    return this.connection !== null;
  }

  private async connectAndInitialize(): Promise<void> {
    const connection = this.options.socketPath ? await this.connectToDaemon(this.options.socketPath) : this.spawnChild();
    this.connection = connection;
    this.ready = false;

    let result: unknown;
    try {
      result = await this.rawRequest(
        'initialize',
        {
          clientInfo: { name: 'chatgpt_desktop_mcp', title: 'ChatGPT Desktop MCP', version: this.options.clientVersion },
          capabilities: { experimentalApi: true, optOutNotificationMethods: OPTED_OUT_NOTIFICATIONS },
        },
        30_000,
      );
    } catch (error) {
      // Do not leave a half-started connection behind; the next request opens a fresh one.
      if (this.connection === connection) this.connection = null;
      connection.close();
      throw error;
    }
    if (isRecord(result)) {
      this.serverInfo = {
        userAgent: typeof result.userAgent === 'string' ? result.userAgent : null,
        platformOs: typeof result.platformOs === 'string' ? result.platformOs : null,
      };
    }
    this.write({ method: 'initialized', params: {} });
    this.ready = true;
    log.debug('codex app-server ready');
  }

  private spawnChild(): Connection {
    log.debug('starting codex app-server', { binary: this.options.binary });
    const child: ChildProcessWithoutNullStreams = spawn(this.options.binary, ['app-server'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnvironment(),
    });
    const connection: Connection = {
      send: (message) => {
        if (!child.stdin.destroyed) child.stdin.write(`${message}\n`);
      },
      close: () => child.kill('SIGTERM'),
    };
    child.on('error', (error) => this.handleExit(connection, error));
    child.on('exit', (code, signal) =>
      this.handleExit(connection, new Error(`codex app-server exited (${code ?? signal ?? 'unknown'})`)),
    );
    child.stdin.on('error', (error) => log.debug('app-server stdin error', { message: error.message }));
    // Ignore output from a child that has been replaced, so stale events never reach the bridge.
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      if (this.connection === connection) this.handleLine(line);
    });
    readline.createInterface({ input: child.stderr }).on('line', (line) => {
      this.stderrTail.push(line);
      if (this.stderrTail.length > 40) this.stderrTail.shift();
    });
    return connection;
  }

  /** The daemon's control socket speaks WebSocket, one JSON-RPC message per frame. */
  private connectToDaemon(socketPath: string): Promise<Connection> {
    log.debug('connecting to the codex app-server daemon', { socketPath });
    const socket = new WebSocket(`ws+unix://${socketPath}:/`);
    const connection: Connection = {
      send: (message) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(message);
      },
      close: () => socket.close(),
    };
    socket.on('message', (data) => {
      if (this.connection === connection) this.handleLine(data.toString());
    });
    socket.on('close', (code) => this.handleExit(connection, new Error(`codex app-server daemon connection closed (${code})`)));
    return new Promise((resolve, reject) => {
      socket.once('open', () => resolve(connection));
      // A later error is followed by a close event, which handleExit reports; rejecting again is a no-op.
      socket.on('error', (error) => {
        log.debug('app-server daemon socket error', { message: error.message });
        reject(new AppServerError(-32000, `Could not connect to the codex app-server daemon at ${socketPath}: ${error.message}`));
      });
    });
  }

  private rawRequest(method: string, params: unknown, timeoutMs = this.options.requestTimeoutMs ?? 60_000): Promise<unknown> {
    if (!this.connection) return Promise.reject(new AppServerError(-32000, 'codex app-server is not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AppServerError(APP_SERVER_TIMEOUT, `codex app-server did not answer ${method} within ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  private write(message: unknown): void {
    this.connection?.send(JSON.stringify(message));
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      log.debug('ignoring non-JSON app-server output');
      return;
    }
    if (!isRecord(message)) return;
    const hasId = typeof message.id === 'number' || typeof message.id === 'string';
    const method = typeof message.method === 'string' ? message.method : null;

    if (hasId && method) {
      const request: AppServerRequest = { id: message.id as string | number, method, params: message.params };
      this.emit('serverRequest', request);
      return;
    }
    if (hasId) {
      const pending = this.pending.get(Number(message.id));
      if (!pending) return;
      this.pending.delete(Number(message.id));
      clearTimeout(pending.timer);
      if (isRecord(message.error)) {
        const code = typeof message.error.code === 'number' ? message.error.code : -32603;
        const text = typeof message.error.message === 'string' ? message.error.message : 'Unknown app-server error';
        pending.reject(new AppServerError(code, text, message.error.data));
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    if (method) {
      this.emit('notification', { method, params: message.params } satisfies AppServerNotification);
    }
  }

  private handleExit(connection: Connection, error: Error): void {
    // A connection replaced or stopped on purpose (stop() clears this.connection first) needs no handling.
    if (this.connection !== connection) return;
    this.connection = null;
    this.ready = false;
    const detail = this.stderrTail.at(-1);
    const failure = new AppServerError(-32000, detail ? `${error.message}: ${detail}` : error.message);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(failure);
    }
    this.pending.clear();
    log.warn('codex app-server stopped', { reason: error.message });
    this.emit('exit', failure);
  }
}
