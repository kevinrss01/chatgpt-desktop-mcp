import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { envSetting } from './util.js';

export const APP_BUNDLE_PATHS = ['/Applications/ChatGPT.app', '/Applications/Codex.app'];

/** Codex CLI binaries shipped inside the desktop app, newest layout first. */
const APP_CODEX_BINARIES = [
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  '/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  '/Applications/ChatGPT.app/Contents/Resources/codex',
  '/Applications/Codex.app/Contents/Resources/codex',
];

export function codexHome(): string {
  return process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
}

export interface ResolvedBinary {
  path: string;
  source: 'option' | 'env' | 'desktop-app' | 'path';
}

/**
 * Prefers the Codex binary bundled with the desktop app so the protocol version
 * matches the app that owns the chats.
 */
export function resolveCodexBinary(explicit?: string): ResolvedBinary {
  if (explicit) return { path: explicit, source: 'option' };
  const fromEnv = envSetting('CODEX_BIN');
  if (fromEnv) return { path: fromEnv, source: 'env' };
  for (const candidate of APP_CODEX_BINARIES) {
    if (existsSync(candidate)) return { path: candidate, source: 'desktop-app' };
  }
  return { path: 'codex', source: 'path' };
}

/** Path of the desktop app's local IPC router socket. */
export function ipcSocketPath(): string {
  const primary = join(codexHome(), 'ipc', 'ipc.sock');
  if (existsSync(primary)) return primary;
  const uid = process.getuid?.();
  const fallback = join(tmpdir(), 'codex-ipc', uid == null ? 'ipc.sock' : `ipc-${uid}.sock`);
  return existsSync(fallback) ? fallback : primary;
}

/** Control socket of the `codex app-server` daemon that Codex apps connected over SSH use. */
export function appServerDaemonSocketPath(): string {
  return join(codexHome(), 'app-server-control', 'app-server-control.sock');
}

export function globalStatePath(): string {
  return join(codexHome(), '.codex-global-state.json');
}

export function configDir(): string {
  const explicit = envSetting('CONFIG_DIR');
  if (explicit) return explicit;
  const base = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config');
  const current = join(base, 'codex-desktop-mcp');
  // Installs from before the rename keep their tokens and machines in the old folder.
  const legacy = join(base, 'chatgpt-desktop-mcp');
  return existsSync(current) || !existsSync(legacy) ? current : legacy;
}

export function defaultWorkspaceRoot(): string {
  return join(homedir(), 'Documents', 'Codex');
}
