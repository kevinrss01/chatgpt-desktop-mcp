import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { accountLogTag, conversationKey, OpenCodex } from '../src/opencodex.js';

const COPYFY = 'a1'.repeat(16);
const PERSONAL = 'b2'.repeat(16);
const SPARE = 'c3'.repeat(16);

/** What ocx answers for a Mac with one Codex sign-in and three Anthropic accounts. */
function accounts() {
  return [
    // Like a Mac where the Codex sign-in is the only OpenAI account and is not marked active.
    { provider: 'openai', type: 'codex', id: '__main__', label: 'pro', plan: 'pro', active: false, health: 'Healthy', quota: { weeklyPercent: 15, weeklyResetAt: Date.now() / 1000 + 86_400 } },
    {
      provider: 'anthropic',
      type: 'oauth',
      id: COPYFY,
      label: 'Copyfy',
      email: 'hidden@example.com',
      plan: 'max_5x',
      active: true,
      health: 'Healthy',
      quota: { fiveHourPercent: 69, fiveHourResetAt: Date.now() + 3_600_000, weeklyPercent: 39, displayWindows: [{ label: 'Fable', percent: 7 }] },
    },
    { provider: 'anthropic', type: 'oauth', id: PERSONAL, label: 's***e@example.com', email: 'secret@example.com', plan: 'max_20x', active: false, health: 'Healthy', quota: { fiveHourPercent: 5, weeklyPercent: 4 } },
    { provider: 'anthropic', type: 'oauth', id: SPARE, label: 'Spare', plan: 'max_5x', active: false, health: 'Refresh failed', needsReauth: true, quota: null, quotaUnavailable: true },
  ];
}

function logRow(chatId: string, accountId: string | null, provider: string, cost: number, timestamp: number, extra: Record<string, unknown> = {}) {
  return {
    timestamp,
    conversationId: conversationKey(chatId),
    provider: accountId ? `${provider}-${accountLogTag(accountId)}` : provider,
    accountTag: accountId ? accountLogTag(accountId) : null,
    model: 'claude-opus-5-5',
    resolvedModel: 'claude-opus-5-5',
    requestedEffort: 'xhigh',
    status: 200,
    totalTokens: 1000,
    attempts: [{ ordinal: 1 }],
    displayMetrics: { cost: { estimate: { cost: { total: cost } } } },
    ...extra,
  };
}

/**
 * A fake ocx CLI and Codex config; routed false leaves Codex on its own sign-in, and
 * recentRows limits the unfiltered log to its latest rows.
 */
export function fakeOpenCodex(options: { routed?: boolean; running?: boolean; recentRows?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cdm-ocx-'));
  const cli = join(dir, 'ocx');
  writeFileSync(cli, '');
  const config = join(dir, 'config.toml');
  writeFileSync(
    config,
    options.routed === false
      ? 'model = "gpt-test"\n'
      : 'model = "gpt-test"\n# Auto-injected by opencodex (undo: ocx restore)\nopenai_base_url = "http://127.0.0.1:10100/v1"\n',
  );
  const state = accounts();
  const logs = [
    logRow('chat-1', COPYFY, 'anthropic', 0.5, 3_000),
    logRow('chat-1', PERSONAL, 'anthropic', 0.25, 2_000, { attempts: [{ ordinal: 1 }, { ordinal: 2 }] }),
    logRow('chat-1', COPYFY, 'anthropic', 0, 1_000, { status: 529 }),
    logRow('chat-1', COPYFY, 'anthropic', 0, 500, { status: 499 }),
    logRow('busy-chat', null, 'openai', 0.1, 2_500, { model: 'gpt-test', resolvedModel: 'gpt-test' }),
  ];
  const run = vi.fn(async (_command: string, args: string[]): Promise<string> => {
    const [command, sub] = args;
    if (command === '--version') return 'opencodex 2.100.12\n';
    if (command === 'health') {
      if (options.running === false) throw new Error('proxy not running');
      return JSON.stringify({ ok: true, pid: 1, port: 10100 });
    }
    if (command === 'account' && sub === 'list') return JSON.stringify({ accounts: state, notes: [] });
    if (command === 'account' && sub === 'pool') {
      return JSON.stringify({ provider: args[2], enabledEffective: true, strategy: 'quota', autoSwitchThreshold: args[2] === 'anthropic' ? 90 : 80, quotaWindow: args[2] === 'anthropic' ? 'five-hour' : null });
    }
    if (command === 'account' && sub === 'use') {
      for (const account of state) if (account.provider === args[2]) account.active = account.id === args[3];
      return '{}';
    }
    if (command === 'usage') {
      return JSON.stringify({
        summary: { requests: 185, totalTokens: 88_000_000, estimatedCostUsd: 37.068 },
        providers: [
          { provider: 'anthropic', requests: 175, estimatedCostUsd: 36.85 },
          { provider: 'openai', requests: 10, estimatedCostUsd: 0.22 },
        ],
        models: [{ provider: 'anthropic', model: 'claude-opus-5-5', requests: 175, estimatedCostUsd: 36.85 }],
      });
    }
    if (command === 'models') return JSON.stringify({ models: [{ provider: 'anthropic', model: 'claude-opus-5-5', contextWindow: 950_000 }] });
    if (command === 'observe') {
      const index = args.indexOf('--conversation');
      const newest = [...logs].sort((a, b) => b.timestamp - a.timestamp);
      const rows = index >= 0 ? logs.filter((row) => row.conversationId === conversationKey(args[index + 1] ?? '')) : newest.slice(0, options.recentRows ?? newest.length);
      return JSON.stringify({ total: rows.length, logs: rows });
    }
    throw new Error(`unexpected ocx ${args.join(' ')}`);
  });
  return { cli, run, openCodex: new OpenCodex(cli, run, config), ids: { copyfy: COPYFY, personal: PERSONAL, spare: SPARE } };
}

