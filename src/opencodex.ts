import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { codexHome } from './paths.js';
import { formatOpenCodexAccounts, runCommand, type CommandRunner, type ProviderAccount } from './usage.js';
import { BridgeError, asArray, asString, errorMessage, isRecord } from './util.js';

/**
 * OpenCodex is an optional local proxy in front of Codex. It lets Codex use several
 * subscriptions (Anthropic, OpenAI and others), rotates between their accounts, and logs
 * which account served each request. Everything here reads it through its CLI, ocx, and
 * stays off when OpenCodex is not installed.
 */

const CLI_CANDIDATES = (): string[] => [
  '/Applications/OpenCodex.app/Contents/MacOS/ocx',
  join(homedir(), '.opencodex-desktop', 'bin', 'ocx'),
  '/opt/homebrew/bin/ocx',
  '/usr/local/bin/ocx',
  join(homedir(), '.local', 'bin', 'ocx'),
];

/**
 * The OpenCodex CLI on this Mac, or null. CHATGPT_DESKTOP_MCP_OPENCODEX may name the CLI
 * or turn the integration off with "off".
 */
export function findOpenCodexCli(setting = process.env.CHATGPT_DESKTOP_MCP_OPENCODEX): string | null {
  const value = setting?.trim();
  if (value && /^(off|false|0|no|none|disabled?)$/i.test(value)) return null;
  if (value) return existsSync(value) ? value : null;
  return CLI_CANDIDATES().find((path) => existsSync(path)) ?? null;
}

/** Whether Codex's config sends its model requests to an OpenCodex proxy, and to which port. */
export function codexRoutedThroughOpenCodex(configPath = join(codexHome(), 'config.toml')): { injected: boolean; port: number | null } {
  try {
    const text = readFileSync(configPath, 'utf8');
    const base = /^\s*openai_base_url\s*=\s*["']https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)/m.exec(text);
    const provider = /^\s*model_provider\s*=\s*["']opencodex["']/m.test(text);
    const injected = provider || (base !== null && /opencodex/i.test(text));
    return { injected, port: base ? Number(base[1]) : null };
  } catch {
    return { injected: false, port: null };
  }
}

/** The tag OpenCodex writes in its request log for an account: "p" and the start of the id's SHA-256. */
export function accountLogTag(accountId: string): string {
  return `p${createHash('sha256').update(accountId).digest('hex').slice(0, 6)}`;
}

/** OpenCodex logs a chat under the start of the SHA-256 of its Codex chat id. */
export function conversationKey(chatId: string): string {
  return createHash('sha256').update(chatId).digest('hex').slice(0, 32);
}

export interface OpenCodexStatus {
  installed: true;
  version: string | null;
  /** The local proxy answers its health check. */
  running: boolean;
  port: number | null;
  /** Codex sends its model requests through this proxy, so every chat uses OpenCodex's accounts. */
  routesCodex: boolean;
  dashboard: string | null;
  /** What is wrong, in one sentence, when OpenCodex cannot serve chats. */
  problem: string | null;
}

export interface OpenCodexAccount extends ProviderAccount {
  /** OpenCodex account id; switch_account accepts it, or the label. */
  id: string;
  /** False when the account is paused, needs a new sign-in, failed its last refresh, or hit a limit. */
  usable: boolean;
}

export interface PoolPolicy {
  provider: string;
  enabled: boolean;
  /** How the next account is picked, for example quota (most headroom) or round-robin. */
  strategy: string | null;
  /** Usage percentage at which OpenCodex moves to another account. */
  switchAtPercent: number | null;
  /** The quota window that threshold watches, for example five-hour. */
  quotaWindow: string | null;
}

export interface Spend {
  period: string;
  requests: number;
  totalTokens: number;
  estimatedCostUsd: number | null;
  byProvider: Array<{ provider: string; requests: number; estimatedCostUsd: number | null }>;
  topModels: Array<{ provider: string; model: string; requests: number; estimatedCostUsd: number | null }>;
}

/** Which account and model served a chat, from OpenCodex's request log. */
export interface ChatRouting {
  provider: string | null;
  account: string | null;
  model: string | null;
  effort: string | null;
  lastRequestAt: string | null;
  lastStatus: number | null;
  /** Requests of this chat still in OpenCodex's log; older ones are dropped as the log rotates. */
  requestsLogged: number;
  /** Totals over the latest of those requests (up to 200). */
  recent: {
    requests: number;
    failed: number;
    /** Requests Codex cancelled itself, for example when a turn was interrupted (HTTP 499). */
    cancelled: number;
    /** Requests that OpenCodex had to retry on another account, model, or provider. */
    failovers: number;
    totalTokens: number;
    estimatedCostUsd: number | null;
    /** Requests per account label when the chat moved between accounts. */
    accounts?: Record<string, number>;
  };
}

export interface ModelRoute {
  provider: string;
  via: 'opencodex' | 'codex';
  contextWindow?: number;
}

const STATUS_CACHE_MS = 30_000;
const ACCOUNT_CACHE_MS = 30_000;
const POLICY_CACHE_MS = 5 * 60_000;
const SPEND_CACHE_MS = 60_000;
const LOG_CACHE_MS = 15_000;
const RECENT_LOG_ROWS = 500;
const CHAT_LOG_ROWS = 200;

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function cost(value: unknown): number | null {
  const amount = num(value);
  return amount === null ? null : Math.round(amount * 100) / 100;
}

function at(record: unknown, ...path: string[]): unknown {
  let current = record;
  for (const key of path) current = isRecord(current) ? current[key] : undefined;
  return current;
}

/** Base provider of a log row, without the account suffix OpenCodex appends ("anthropic-p1a2b3c"). */
function rowProvider(row: Record<string, unknown>): string | null {
  return asString(at(row, 'routeDecision', 'selected', 'provider')) ?? asString(row.provider)?.replace(/-p[0-9a-f]{6}$/, '') ?? null;
}

function rowCost(row: Record<string, unknown>): number | null {
  return num(at(row, 'displayMetrics', 'cost', 'estimate', 'cost', 'total'));
}

/** Reads OpenCodex through its CLI, caching answers briefly so agent dashboards stay cheap. */
export class OpenCodex {
  private readonly cache = new Map<string, { at: number; value: Promise<unknown> }>();
  private lastStatus: OpenCodexStatus | null = null;

  constructor(
    readonly cli: string,
    private readonly run: CommandRunner = runCommand,
    private readonly codexConfigPath?: string,
  ) {}

  /** OpenCodex for this Mac, or null when it is not installed or turned off. */
  static detect(options: { cli?: string; run?: CommandRunner; codexConfigPath?: string } = {}): OpenCodex | null {
    const cli = options.cli !== undefined ? (existsSync(options.cli) ? options.cli : null) : findOpenCodexCli();
    return cli ? new OpenCodex(cli, options.run, options.codexConfigPath) : null;
  }

  private cached<T>(key: string, ttlMs: number, load: () => Promise<T>, refresh = false): Promise<T> {
    const hit = this.cache.get(key);
    if (!refresh && hit && Date.now() - hit.at < ttlMs) return hit.value as Promise<T>;
    const value = load();
    this.cache.set(key, { at: Date.now(), value });
    // A failed read is not kept, so the next call tries again.
    value.catch(() => {
      if (this.cache.get(key)?.value === value) this.cache.delete(key);
    });
    return value;
  }

  private async json(args: string[]): Promise<unknown> {
    const output = await this.run(this.cli, args);
    try {
      return JSON.parse(output);
    } catch {
      throw new Error(`ocx ${args.slice(0, 2).join(' ')} did not return JSON`);
    }
  }

  /** One line for list_machines, from the last status read. */
  describe(): string {
    const status = this.lastStatus;
    if (!status) return 'installed';
    const parts = [status.version ? `v${status.version}` : null, status.running ? 'proxy running' : 'proxy stopped', status.routesCodex ? 'routes Codex' : 'Codex not routed through it'];
    return parts.filter(Boolean).join(', ');
  }

  status(): Promise<OpenCodexStatus> {
    return this.cached('status', STATUS_CACHE_MS, async () => {
      const [version, health] = await Promise.all([
        this.run(this.cli, ['--version']).then((output) => /(\d+\.\d+\.\d+\S*)/.exec(output)?.[1] ?? null).catch(() => null),
        this.json(['health', '--json']).catch(() => null),
      ]);
      const running = isRecord(health) && health.ok === true;
      const port = isRecord(health) ? num(health.port) : null;
      const routing = codexRoutedThroughOpenCodex(this.codexConfigPath);
      const routesCodex = running && routing.injected && (routing.port === null || port === null || routing.port === port);
      const problem = !running
        ? 'The OpenCodex proxy is not running, so Codex chats cannot reach its models. Open the OpenCodex app or run "ocx start".'
        : !routing.injected
          ? 'Codex is not routed through OpenCodex: chats use the Codex sign-in only. "ocx restore back" routes it again.'
          : routing.port !== null && port !== null && routing.port !== port
            ? `Codex points at port ${routing.port} but OpenCodex listens on ${port}. "ocx ensure" repairs it.`
            : null;
      const status: OpenCodexStatus = { installed: true, version, running, port, routesCodex, dashboard: port ? `http://localhost:${port}/` : null, problem };
      this.lastStatus = status;
      return status;
    });
  }

  /** Every account OpenCodex can route to, with its quota windows, without emails. */
  accounts(refresh = false): Promise<OpenCodexAccount[]> {
    return this.cached(
      'accounts',
      ACCOUNT_CACHE_MS,
      async () => {
        const response = await this.json(['account', 'list', '--quota', '--json', ...(refresh ? ['--refresh'] : [])]);
        const raw = asArray(isRecord(response) ? response.accounts : null).filter(isRecord);
        return formatOpenCodexAccounts(response).map((account, index) => {
          const source = raw[index] ?? {};
          const limited = account.windows.some((window) => window.usedPercent >= 100 && !window.window.startsWith('weekly '));
          const healthy = account.health === null || /^healthy$/i.test(account.health);
          return { ...account, id: asString(source.id) ?? '', usable: healthy && !account.note && !limited };
        });
      },
      refresh,
    );
  }

  /** How OpenCodex picks between the accounts of each provider that has several. */
  async policies(accounts: OpenCodexAccount[]): Promise<PoolPolicy[]> {
    const providers = [...new Set(accounts.map((account) => account.provider))].filter((provider) => accounts.filter((account) => account.provider === provider).length > 1);
    const results = await Promise.all(
      providers.map((provider) =>
        this.cached(`pool:${provider}`, POLICY_CACHE_MS, async () => {
          const pool = await this.json(['account', 'pool', provider, '--json']);
          if (!isRecord(pool)) return null;
          return {
            provider,
            enabled: pool.enabledEffective !== false,
            strategy: asString(pool.strategy),
            switchAtPercent: num(pool.autoSwitchThreshold),
            quotaWindow: asString(pool.quotaWindow),
          } satisfies PoolPolicy;
        }).catch(() => null),
      ),
    );
    return results.filter((policy): policy is PoolPolicy => policy !== null);
  }

  /** Requests, tokens and estimated cost through OpenCodex over a period. */
  spend(period: 'today' | '7d' | '30d' = 'today'): Promise<Spend> {
    return this.cached(`spend:${period}`, SPEND_CACHE_MS, async () => {
      const report = await this.json(['usage', '--range', period, '--json']);
      const summary = isRecord(report) && isRecord(report.summary) ? report.summary : {};
      const rows = (key: string) => asArray(isRecord(report) ? report[key] : null).filter(isRecord);
      return {
        period,
        requests: num(summary.requests) ?? 0,
        totalTokens: num(summary.totalTokens) ?? 0,
        estimatedCostUsd: cost(summary.estimatedCostUsd),
        byProvider: rows('providers').map((row) => ({ provider: asString(row.provider) ?? 'unknown', requests: num(row.requests) ?? 0, estimatedCostUsd: cost(row.estimatedCostUsd) })),
        topModels: rows('models')
          .slice(0, 5)
          .map((row) => ({ provider: asString(row.provider) ?? 'unknown', model: asString(row.model) ?? 'unknown', requests: num(row.requests) ?? 0, estimatedCostUsd: cost(row.estimatedCostUsd) })),
      };
    });
  }

  /** Context windows OpenCodex knows, keyed provider/model. */
  contextWindows(): Promise<Map<string, number>> {
    return this.cached('models', POLICY_CACHE_MS, async () => {
      const response = await this.json(['models', 'list', '--json']);
      const windows = new Map<string, number>();
      for (const model of asArray(isRecord(response) ? response.models : null).filter(isRecord)) {
        const provider = asString(model.provider);
        const id = asString(model.model);
        const window = num(model.contextWindow);
        if (provider && id && window) windows.set(`${provider}/${id}`.toLowerCase(), window);
      }
      return windows;
    });
  }

  /** The provider of a Codex model id, and whether OpenCodex serves it. */
  async modelRoutes(modelIds: string[]): Promise<Map<string, ModelRoute>> {
    const [status, windows] = await Promise.all([this.status().catch(() => null), this.contextWindows().catch(() => new Map<string, number>())]);
    const routes = new Map<string, ModelRoute>();
    for (const id of modelIds) {
      const provider = id.includes('/') ? (id.split('/')[0] ?? 'openai') : 'openai';
      const window = windows.get(id.toLowerCase()) ?? windows.get(`openai/${id}`.toLowerCase());
      routes.set(id, { provider, via: status?.routesCodex ? 'opencodex' : 'codex', ...(window ? { contextWindow: window } : {}) });
    }
    return routes;
  }

  private labelFor(row: Record<string, unknown>, accounts: OpenCodexAccount[]): { provider: string | null; account: string | null } {
    const provider = rowProvider(row);
    const tag = asString(row.accountTag);
    const match = tag ? accounts.find((account) => account.id && accountLogTag(account.id) === tag) : undefined;
    if (match) return { provider: match.provider, account: match.label };
    if (tag) return { provider, account: `account ${tag}` };
    // Requests on the Codex sign-in carry no tag: they use the active account, or the only one.
    const mine = accounts.filter((account) => account.provider === provider);
    const serving = mine.find((account) => account.active) ?? (mine.length === 1 ? mine[0] : undefined);
    return { provider, account: serving?.label ?? null };
  }

  private summarize(rows: Record<string, unknown>[], total: number, accounts: OpenCodexAccount[]): ChatRouting | null {
    const sorted = [...rows].sort((a, b) => (num(b.timestamp) ?? 0) - (num(a.timestamp) ?? 0));
    const latest = sorted[0];
    if (!latest) return null;
    const { provider, account } = this.labelFor(latest, accounts);
    const perAccount: Record<string, number> = {};
    let failed = 0;
    let cancelled = 0;
    let failovers = 0;
    let tokens = 0;
    let spent = 0;
    let priced = false;
    for (const row of sorted) {
      const label = this.labelFor(row, accounts).account ?? 'unknown';
      perAccount[label] = (perAccount[label] ?? 0) + 1;
      const status = num(row.status) ?? 200;
      if (status === 499) cancelled += 1;
      else if (status >= 400) failed += 1;
      if (asArray(row.attempts).length > 1) failovers += 1;
      tokens += num(row.totalTokens) ?? 0;
      const amount = rowCost(row);
      if (amount !== null) {
        spent += amount;
        priced = true;
      }
    }
    const timestamp = num(latest.timestamp);
    return {
      provider,
      account,
      model: asString(latest.resolvedModel) ?? asString(latest.model),
      effort: asString(latest.requestedEffort),
      lastRequestAt: timestamp ? new Date(timestamp).toISOString() : null,
      lastStatus: num(latest.status),
      requestsLogged: Math.max(total, sorted.length),
      recent: {
        requests: sorted.length,
        failed,
        cancelled,
        failovers,
        totalTokens: tokens,
        estimatedCostUsd: priced ? Math.round(spent * 100) / 100 : null,
        ...(Object.keys(perAccount).length > 1 ? { accounts: perAccount } : {}),
      },
    };
  }

  /** Which account served a chat, with its recent requests, errors and cost. Null when OpenCodex has no request from it. */
  chatRouting(chatId: string): Promise<ChatRouting | null> {
    return this.cached(`chat:${chatId}`, LOG_CACHE_MS, async () => {
      const [response, accounts] = await Promise.all([
        this.json(['observe', 'logs', '--conversation', chatId, '--limit', String(CHAT_LOG_ROWS), '--json']),
        this.accounts().catch(() => [] as OpenCodexAccount[]),
      ]);
      const rows = asArray(isRecord(response) ? response.logs : null).filter(isRecord);
      return this.summarize(rows, isRecord(response) ? (num(response.total) ?? rows.length) : rows.length, accounts);
    });
  }

  /**
   * Provider and account of the latest request of each chat, keyed by chat. One read of the
   * recent log covers most chats; lookUp chats missing from it (for example busy with a long
   * command) are looked up one by one.
   */
  async recentRouting(chatIds: string[], lookUp: string[] = []): Promise<Map<string, { provider: string | null; account: string | null }>> {
    const [rows, accounts] = await Promise.all([
      this.cached('recent', LOG_CACHE_MS, async () => {
        const response = await this.json(['observe', 'logs', '--limit', String(RECENT_LOG_ROWS), '--json']);
        const latest = new Map<string, Record<string, unknown>>();
        for (const row of asArray(isRecord(response) ? response.logs : null).filter(isRecord)) {
          const key = asString(row.conversationId);
          if (!key) continue;
          const seen = latest.get(key);
          if (!seen || (num(row.timestamp) ?? 0) > (num(seen.timestamp) ?? 0)) latest.set(key, row);
        }
        return latest;
      }),
      this.accounts().catch(() => [] as OpenCodexAccount[]),
    ]);
    const result = new Map<string, { provider: string | null; account: string | null }>();
    for (const chatId of chatIds) {
      const row = rows.get(conversationKey(chatId));
      if (row) result.set(chatId, this.labelFor(row, accounts));
    }
    const missing = lookUp.filter((chatId) => !result.has(chatId)).slice(0, 8);
    const latest = await Promise.all(
      missing.map((chatId) =>
        this.cached(`last:${chatId}`, LOG_CACHE_MS, async () => {
          const response = await this.json(['observe', 'logs', '--conversation', chatId, '--limit', '1', '--json']);
          const found = asArray(isRecord(response) ? response.logs : null).filter(isRecord);
          return found.sort((a, b) => (num(b.timestamp) ?? 0) - (num(a.timestamp) ?? 0))[0] ?? null;
        }).catch(() => null),
      ),
    );
    missing.forEach((chatId, index) => {
      const row = latest[index];
      if (row) result.set(chatId, this.labelFor(row, accounts));
    });
    return result;
  }

  /**
   * Makes one account the active one for its provider. Running chats move on their next
   * request; OpenCodex keeps rotating by itself afterwards.
   */
  async switchAccount(provider: string, account: string): Promise<{ provider: string; active: string | null; accounts: Array<{ label: string; active: boolean; usable: boolean }> }> {
    const wanted = account.trim();
    const accounts = await this.accounts();
    const candidates = accounts.filter((entry) => entry.provider.toLowerCase() === provider.trim().toLowerCase());
    if (candidates.length === 0) {
      const providers = [...new Set(accounts.map((entry) => entry.provider))].join(', ') || 'none';
      throw new BridgeError(`OpenCodex has no "${provider}" account. Providers with accounts: ${providers}.`);
    }
    const lower = wanted.toLowerCase();
    const reserved = lower === 'main' || lower === 'auto';
    // A unique part of a label or id is enough, for example "copyfy".
    const partial = lower.length >= 4 ? candidates.filter((entry) => entry.label.toLowerCase().includes(lower) || entry.id.startsWith(wanted)) : [];
    const match = reserved
      ? null
      : (candidates.find((entry) => entry.id === wanted) ?? candidates.find((entry) => entry.label.toLowerCase() === lower) ?? (partial.length === 1 ? partial[0] : undefined));
    if (!reserved && !match) {
      throw new BridgeError(`No ${provider} account matches "${wanted}". Accounts: ${candidates.map((entry) => entry.label).join(', ')}.`);
    }
    const providerId = candidates[0]?.provider ?? provider;
    try {
      await this.run(this.cli, ['account', 'use', providerId, match ? match.id : lower, '--json']);
    } catch (error) {
      throw new BridgeError(`OpenCodex refused the switch: ${errorMessage(error).split('\n')[0]}`);
    }
    this.cache.delete('accounts');
    const after = await this.accounts(false);
    const mine = after.filter((entry) => entry.provider === providerId);
    return {
      provider: providerId,
      active: mine.find((entry) => entry.active)?.label ?? null,
      accounts: mine.map((entry) => ({ label: entry.label, active: entry.active, usable: entry.usable })),
    };
  }
}

/** A sentence describing a pool policy, for summaries. */
export function describePolicy(policy: PoolPolicy): string {
  if (!policy.enabled) return `${policy.provider}: rotation off, the active account serves every request`;
  const strategy = policy.strategy === 'quota' ? 'the account with the most quota left' : policy.strategy ? `strategy ${policy.strategy}` : 'its pool order';
  const window = policy.quotaWindow === 'five-hour' ? 'the 5-hour window' : policy.quotaWindow ? `the ${policy.quotaWindow} window` : 'its quota';
  const threshold = policy.switchAtPercent !== null ? `, moving on at ${policy.switchAtPercent}% of ${window}` : '';
  return `${policy.provider}: picks ${strategy}${threshold}`;
}

/** One line for list_machines: "not installed", or the version, proxy state and routing. */
export async function describeOpenCodex(openCodex: OpenCodex | null): Promise<string> {
  if (!openCodex) return 'not installed';
  await openCodex.status().catch(() => null);
  return openCodex.describe();
}

