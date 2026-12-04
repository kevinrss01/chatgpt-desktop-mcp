import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configDir } from '../src/paths.js';
import { envSetting } from '../src/util.js';

describe('settings from before the rename to codex-desktop-mcp', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps using the chatgpt-desktop-mcp config folder until the new one exists', () => {
    const base = mkdtempSync(join(tmpdir(), 'cdm-config-'));
    vi.stubEnv('XDG_CONFIG_HOME', base);
    vi.stubEnv('CODEX_DESKTOP_MCP_CONFIG_DIR', '');
    vi.stubEnv('CHATGPT_DESKTOP_MCP_CONFIG_DIR', '');
    expect(configDir()).toBe(join(base, 'codex-desktop-mcp'));
    mkdirSync(join(base, 'chatgpt-desktop-mcp'));
    expect(configDir()).toBe(join(base, 'chatgpt-desktop-mcp'));
    mkdirSync(join(base, 'codex-desktop-mcp'));
    expect(configDir()).toBe(join(base, 'codex-desktop-mcp'));
  });

  it('reads the old environment variable names when the new ones are unset', () => {
    vi.stubEnv('CODEX_DESKTOP_MCP_NEW_CHAT_MACHINE', '');
    vi.stubEnv('CHATGPT_DESKTOP_MCP_NEW_CHAT_MACHINE', 'auto');
    expect(envSetting('NEW_CHAT_MACHINE')).toBe('auto');
    vi.stubEnv('CODEX_DESKTOP_MCP_NEW_CHAT_MACHINE', 'voi1');
    expect(envSetting('NEW_CHAT_MACHINE')).toBe('voi1');
  });
});

