import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { codexRoutedThroughOpenCodex, findOpenCodexCli } from '../src/opencodex.js';
import { fakeOpenCodex } from './fakeOpenCodex.js';

describe('OpenCodex detection', () => {
  it('can be turned off or pointed at a CLI', () => {
    const cli = join(mkdtempSync(join(tmpdir(), 'cdm-ocx-')), 'ocx');
    writeFileSync(cli, '');
    expect(findOpenCodexCli('off')).toBeNull();
    expect(findOpenCodexCli(cli)).toBe(cli);
    expect(findOpenCodexCli('/nonexistent/ocx')).toBeNull();
  });

  it('tells whether Codex sends its requests through the proxy', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdm-codex-config-'));
    const routed = join(dir, 'routed.toml');
    writeFileSync(routed, '# Auto-injected by opencodex (undo: ocx restore)\nopenai_base_url = "http://127.0.0.1:10100/v1"\n');
    const plain = join(dir, 'plain.toml');
    writeFileSync(plain, 'model = "gpt-test"\n');
    expect(codexRoutedThroughOpenCodex(routed)).toEqual({ injected: true, port: 10100 });
    expect(codexRoutedThroughOpenCodex(plain)).toEqual({ injected: false, port: null });
    expect(codexRoutedThroughOpenCodex(join(dir, 'missing.toml'))).toEqual({ injected: false, port: null });
  });

  it('explains what to do when OpenCodex cannot serve chats', async () => {
    await expect(fakeOpenCodex().openCodex.status()).resolves.toMatchObject({ version: '2.100.12', running: true, routesCodex: true, problem: null, dashboard: 'http://localhost:10100/' });
    await expect(fakeOpenCodex({ routed: false }).openCodex.status()).resolves.toMatchObject({ routesCodex: false, problem: expect.stringMatching(/ocx restore back/) });
    await expect(fakeOpenCodex({ running: false }).openCodex.status()).resolves.toMatchObject({ running: false, routesCodex: false, problem: expect.stringMatching(/not running/) });
  });
});

describe('OpenCodex accounts and routing', () => {
  it('lists accounts without emails and flags the ones that cannot take work', async () => {
    const accounts = await fakeOpenCodex().openCodex.accounts();
    expect(accounts.map((account) => [account.provider, account.label, account.active, account.usable])).toEqual([
      ['openai', 'pro', false, true],
      ['anthropic', 'Copyfy', true, true],
      ['anthropic', 's***e@example.com', false, true],
      ['anthropic', 'Spare', false, false],
    ]);
    expect(JSON.stringify(accounts)).not.toMatch(/hidden@example\.com|secret@example\.com/);
  });

  it('names the account that served each request of a chat', async () => {
    const { openCodex } = fakeOpenCodex();
    await expect(openCodex.chatRouting('chat-1')).resolves.toEqual({
      provider: 'anthropic',
      account: 'Copyfy',
      model: 'claude-opus-5-5',
      effort: 'xhigh',
      lastRequestAt: new Date(3_000).toISOString(),
      lastStatus: 200,
      requestsLogged: 4,
      recent: { requests: 4, failed: 1, cancelled: 1, failovers: 1, totalTokens: 4000, estimatedCostUsd: 0.75, accounts: { Copyfy: 3, 's***e@example.com': 1 } },
    });
    await expect(openCodex.chatRouting('quiet-chat')).resolves.toBeNull();
    const recent = await openCodex.recentRouting(['chat-1', 'busy-chat', 'quiet-chat']);
    expect(Object.fromEntries(recent)).toEqual({
      'chat-1': { provider: 'anthropic', account: 'Copyfy' },
      // Requests on the Codex sign-in carry no account tag; it is the only OpenAI account.
      'busy-chat': { provider: 'openai', account: 'pro' },
    });
  });

  it('looks up busy chats that dropped out of the recent log', async () => {
    const { openCodex } = fakeOpenCodex({ recentRows: 1 });
    const recent = await openCodex.recentRouting(['chat-1', 'busy-chat', 'quiet-chat'], ['busy-chat', 'quiet-chat']);
    expect(Object.fromEntries(recent)).toEqual({ 'chat-1': { provider: 'anthropic', account: 'Copyfy' }, 'busy-chat': { provider: 'openai', account: 'pro' } });
  });

  it('switches the active account by a unique part of its label', async () => {
    const { openCodex, run, ids } = fakeOpenCodex();
    await expect(openCodex.switchAccount('anthropic', 'spar')).resolves.toMatchObject({ provider: 'anthropic', active: 'Spare' });
    expect(run).toHaveBeenCalledWith(expect.any(String), ['account', 'use', 'anthropic', ids.spare, '--json']);
    await expect(openCodex.switchAccount('anthropic', 'nobody')).rejects.toThrow(/Accounts: Copyfy, s\*\*\*e@example\.com, Spare/);
    await expect(openCodex.switchAccount('xai', 'Copyfy')).rejects.toThrow(/Providers with accounts: openai, anthropic/);
  });
});

