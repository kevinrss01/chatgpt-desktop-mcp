import { readFileSync } from 'node:fs';
import { AppServerClient } from './appServer.js';
import { DesktopBridge, type ApprovalPolicy, type SandboxMode } from './bridge.js';
import { DesktopApp } from './desktop.js';
import { DesktopIpcClient } from './ipc.js';
import { OpenCodex } from './opencodex.js';
import { appServerDaemonSocketPath, configDir, defaultWorkspaceRoot, resolveCodexBinary } from './paths.js';

export function packageVersion(): string {
  try {
    const raw: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return typeof raw === 'object' && raw !== null && 'version' in raw && typeof raw.version === 'string' ? raw.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export interface RuntimeOptions {
  codexBinary?: string;
  workspaceRoot?: string;
  sandbox?: SandboxMode;
  approvalPolicy?: ApprovalPolicy;
  /** Run chats in the app-server daemon instead of handing them to the desktop app on this Mac. */
  daemon?: boolean;
}

export interface Runtime {
  bridge: DesktopBridge;
  reader: AppServerClient;
  runner: AppServerClient;
  ipc: DesktopIpcClient;
  version: string;
  shutdown(): void;
}

export function createRuntime(options: RuntimeOptions = {}): Runtime {
  const version = packageVersion();
  const binary = resolveCodexBinary(options.codexBinary);
  const runner = new AppServerClient({
    binary: binary.path,
    clientVersion: version,
    socketPath: options.daemon ? appServerDaemonSocketPath() : undefined,
  });
  // The daemon already has every chat's live state, so it also answers reads; a separate
  // reader process would only see stored history and miss turns started from a Codex app.
  const reader = options.daemon ? runner : new AppServerClient({ binary: binary.path, clientVersion: version });
  const ipc = new DesktopIpcClient();
  const bridge = new DesktopBridge(reader, runner, new DesktopApp(ipc), {
    workspaceRoot: options.workspaceRoot ?? defaultWorkspaceRoot(),
    sandbox: options.sandbox,
    approvalPolicy: options.approvalPolicy,
    daemon: options.daemon,
    stateDir: configDir(),
    openCodex: OpenCodex.detect(),
  });
  return {
    bridge,
    reader,
    runner,
    ipc,
    version,
    shutdown: () => {
      ipc.close();
      reader.stop();
      runner.stop();
    },
  };
}
