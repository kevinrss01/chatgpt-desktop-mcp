import { execFile } from 'node:child_process';
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { asArray, asString, isRecord } from './util.js';

/** How much of a chat's context window its latest request used. */
export interface ContextUsage {
  usedTokens: number;
  windowTokens: number | null;
  usedPercent: number | null;
  leftPercent: number | null;
  /** Tokens processed by every request in the chat, cached input included. */
  totalTokensProcessed: number | null;
}

const CHUNK_BYTES = 1024 * 1024;
const MAX_SCAN_BYTES = 16 * 1024 * 1024;
const contextCache = new Map<string, { size: number; mtimeMs: number; value: ContextUsage | null }>();

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Context use from the last token_count event of a chat's rollout file, read from its end. */
export function readContextUsage(rolloutPath: string | null | undefined): ContextUsage | null {
  if (!rolloutPath || !existsSync(rolloutPath)) return null;
  let fd: number | null = null;
  try {
    fd = openSync(rolloutPath, 'r');
    const { size, mtimeMs } = fstatSync(fd);
    const cached = contextCache.get(rolloutPath);
    if (cached && cached.size === size && cached.mtimeMs === mtimeMs) return cached.value;
    let value: ContextUsage | null = null;
    let end = size;
    let carry = '';
    while (end > 0 && size - end < MAX_SCAN_BYTES && !value) {
      const start = Math.max(0, end - CHUNK_BYTES);
      const buffer = Buffer.alloc(end - start);
      readSync(fd, buffer, 0, buffer.length, start);
      const lines = (buffer.toString('utf8') + carry).split('\n');
      // The first piece may be the end of a line that starts in the previous chunk.
      carry = start > 0 ? (lines.shift() ?? '') : '';
      for (let index = lines.length - 1; index >= 0 && !value; index -= 1) {
        const line = lines[index] ?? '';
        if (!line.includes('"token_count"')) continue;
        value = contextFromEvent(line);
      }
      end = start;
    }
    contextCache.set(rolloutPath, { size, mtimeMs, value });
    return value;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function contextFromEvent(line: string): ContextUsage | null {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return null;
  }
  const payload = isRecord(event) && isRecord(event.payload) ? event.payload : null;
  const info = payload && isRecord(payload.info) ? payload.info : null;
  const last = info && isRecord(info.last_token_usage) ? info.last_token_usage : null;
  if (!info || !last) return null;
  const usedTokens = (count(last.input_tokens) ?? 0) + (count(last.output_tokens) ?? 0);
  const windowTokens = count(info.model_context_window);
  const usedPercent = windowTokens ? Math.min(100, Math.round((usedTokens / windowTokens) * 100)) : null;
  const total = isRecord(info.total_token_usage) ? count(info.total_token_usage.total_tokens) : null;
  return { usedTokens, windowTokens, usedPercent, leftPercent: usedPercent === null ? null : 100 - usedPercent, totalTokensProcessed: total };
}

/** One usage window, for example the five-hour or weekly limit. */
export interface UsageWindow {
  window: string;
  usedPercent: number;
  resetsAt: string | null;
  resetsInMinutes: number | null;
}

/** Epoch seconds or milliseconds to ISO; OpenCodex and Codex use different units. */
function toIso(value: unknown): string | null {
  const number = count(value);
  if (number === null || number <= 0) return null;
  return new Date(number < 1e12 ? number * 1000 : number).toISOString();
}

function minutesUntil(iso: string | null, now: number): number | null {
  return iso ? Math.max(0, Math.round((Date.parse(iso) - now) / 60_000)) : null;
}

function windowName(minutes: number | null): string {
  if (minutes === null) return 'window';
  if (minutes === 10_080) return 'weekly';
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function usageWindow(window: string, usedPercent: unknown, resetsAt: unknown, now: number): UsageWindow | null {
  const percent = count(usedPercent);
  if (percent === null) return null;
  const iso = toIso(resetsAt);
  return { window, usedPercent: percent, resetsAt: iso, resetsInMinutes: minutesUntil(iso, now) };
}

export interface CodexLimit {
  limit: string;
  plan: string | null;
  windows: UsageWindow[];
  /** Set when a limit is reached, for example rate_limit. */
  reached: string | null;
  creditsBalance: string | null;
}

/** The account limits from app-server account/rateLimits/read, one entry per metered limit. */
export function formatCodexLimits(response: unknown, now = Date.now()): { usageAllowed: boolean | null; limits: CodexLimit[]; resetCreditsAvailable: number | null } {
  const record = isRecord(response) ? response : {};
  const snapshots = isRecord(record.rateLimitsByLimitId) ? Object.values(record.rateLimitsByLimitId) : [record.rateLimits];
  const limits = snapshots.filter(isRecord).map((snapshot) => {
    const windows = [snapshot.primary, snapshot.secondary]
      .filter(isRecord)
      .map((window) => usageWindow(windowName(count(window.windowDurationMins)), window.usedPercent, window.resetsAt, now))
      .filter((window): window is UsageWindow => window !== null);
    const credits = isRecord(snapshot.credits) ? snapshot.credits : null;
    return {
      limit: asString(snapshot.limitName) ?? asString(snapshot.limitId) ?? 'codex',
      plan: asString(snapshot.planType),
      windows,
      reached: asString(snapshot.rateLimitReachedType),
      creditsBalance: credits && credits.unlimited !== true ? asString(credits.balance) : null,
    };
  });
  const resetCredits = isRecord(record.rateLimitResetCredits) ? count(record.rateLimitResetCredits.availableCount) : null;
  return { usageAllowed: typeof record.ordinaryUsageAllowed === 'boolean' ? record.ordinaryUsageAllowed : null, limits, resetCreditsAvailable: resetCredits };
}

export interface ProviderAccount {
  provider: string;
  label: string;
  plan: string | null;
  active: boolean;
  health: string | null;
  windows: UsageWindow[];
  note?: string;
}

/** Accounts from `ocx account list <provider> --quota --json`, without ids or emails. */
export function formatOpenCodexAccounts(response: unknown, now = Date.now()): ProviderAccount[] {
  return asArray(isRecord(response) ? response.accounts : null)
    .filter(isRecord)
    .map((account) => {
      const quota = isRecord(account.quota) ? account.quota : {};
      const windows = [
        usageWindow('5h', quota.fiveHourPercent, quota.fiveHourResetAt, now),
        usageWindow('weekly', quota.weeklyPercent, quota.weeklyResetAt, now),
        ...asArray(quota.displayWindows)
          .filter(isRecord)
          .map((window) => usageWindow(`weekly ${asString(window.label) ?? 'model'}`, window.percent, window.resetAt, now)),
      ].filter((window): window is UsageWindow => window !== null);
      const paused = account.paused === true ? 'paused' : account.needsReauth === true ? 'needs sign-in again' : account.quotaUnavailable === true ? 'quota unavailable' : null;
      return {
        provider: asString(account.provider) ?? 'unknown',
        label: asString(account.label) ?? 'account',
        plan: asString(account.plan),
        active: account.active === true,
        health: asString(account.health),
        windows,
        ...(paused ? { note: paused } : {}),
      };
    });
}

export const OPENCODEX_CLI = '/Applications/OpenCodex.app/Contents/MacOS/ocx';

export type CommandRunner = (command: string, args: string[]) => Promise<string>;

export const runCommand: CommandRunner = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 45_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });

/** Quotas of the accounts OpenCodex rotates between, when OpenCodex is installed on this Mac. */
export async function openCodexAccounts(refresh: boolean, run: CommandRunner = runCommand, cli = OPENCODEX_CLI): Promise<{ accounts: ProviderAccount[]; error: string | null } | null> {
  if (!existsSync(cli)) return null;
  const accounts: ProviderAccount[] = [];
  const errors: string[] = [];
  for (const provider of ['anthropic', 'openai']) {
    try {
      const output = await run(cli, ['account', 'list', provider, '--quota', '--json', ...(refresh ? ['--refresh'] : [])]);
      accounts.push(...formatOpenCodexAccounts(JSON.parse(output)));
    } catch (error) {
      errors.push(`${provider}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
    }
  }
  return { accounts, error: errors.length > 0 ? errors.join('; ') : null };
}

function duration(minutes: number | null): string {
  if (minutes === null) return 'unknown';
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${minutes}m`;
}

function describeWindows(windows: UsageWindow[]): string {
  return (
    windows
      .map((window) => `${window.window} ${window.usedPercent}%${window.resetsInMinutes === null ? '' : ` (resets in ${duration(window.resetsInMinutes)})`}`)
      .join(', ') || 'no usage reported'
  );
}

/** One line per account, for agents that only need the gist. */
export function usageSummary(codex: { limits?: CodexLimit[]; error?: string }, accounts: ProviderAccount[]): string[] {
  const lines: string[] = [];
  if (codex.error) lines.push(`Codex account: unavailable (${codex.error}).`);
  for (const limit of codex.limits ?? []) {
    const credits = limit.creditsBalance ? `; ${Number(limit.creditsBalance).toFixed(0)} credits left` : '';
    lines.push(`Codex ${limit.plan ?? limit.limit}: ${describeWindows(limit.windows)}${limit.reached ? `; limit reached (${limit.reached})` : ''}${credits}.`);
  }
  for (const account of accounts) {
    const flags = [account.plan, account.active ? 'active' : null, account.health && account.health !== 'Healthy' ? account.health : null, account.note ?? null].filter(Boolean).join(', ');
    lines.push(`${account.provider} ${account.label}${flags ? ` (${flags})` : ''}: ${describeWindows(account.windows)}.`);
  }
  return lines;
}
