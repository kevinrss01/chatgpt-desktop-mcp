import { execFileSync, spawnSync } from 'node:child_process';
import { resolveNs } from 'node:dns/promises';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_BUNDLE_PATHS, configDir } from './paths.js';
import { envSetting, errorMessage, isRecord } from './util.js';

/**
 * Keeps the MCP server reachable with macOS LaunchAgents: the server and an
 * optional Cloudflare tunnel restart when they exit, a watchdog restarts
 * whichever stops answering, and everything starts again at login.
 */

export const LABEL_PREFIX = 'com.codex-desktop-mcp';
/** LaunchAgents of installs from before the rename; install replaces them. */
const LEGACY_LABEL_PREFIX = 'com.chatgpt-desktop-mcp';
export const ROLES = ['server', 'tunnel', 'watchdog', 'keepawake', 'openapp'] as const;
export type Role = (typeof ROLES)[number];
export const KEEP_AWAKE_MODES = ['ac', 'always', 'off'] as const;
export type KeepAwake = (typeof KEEP_AWAKE_MODES)[number];
export const DEFAULT_PORT = 8723;
export const DEFAULT_TUNNEL_NAME = 'codex-desktop-mcp';

/** Options passed to `serve` in the background server. */
export interface ServeSettings {
  sandbox?: string;
  approvalPolicy?: string;
  workspaceRoot?: string;
  codexBin?: string;
  daemon?: boolean;
  allowOrigins?: string[];
}

export interface ServiceSettings {
  port: number;
  /** Hostname published through a named Cloudflare tunnel that the service runs. */
  hostname: string | null;
  tunnelName: string | null;
  /** Credentials file of a tunnel created on another Mac; DNS for the hostname is managed there. */
  tunnelCredentials: string | null;
  /** Base URL of a tunnel or proxy you run yourself. The service only monitors it. */
  publicUrl: string | null;
  keepAwake: KeepAwake;
  openApp: boolean;
  serve: ServeSettings;
}

export interface ServiceConfig extends ServiceSettings {
  version: 1;
  tunnelId: string | null;
  /** Resolved node binary the agents run, which is what macOS privacy settings list. */
  node: string | null;
  roles: Role[];
}

/** Values given on the command line; anything left undefined keeps the saved setting. */
export interface SettingsInput {
  port?: number;
  hostname?: string;
  tunnelName?: string;
  tunnelCredentials?: string;
  publicUrl?: string;
  localOnly?: boolean;
  keepAwake?: KeepAwake;
  openApp?: boolean;
  serve?: ServeSettings;
  reset?: boolean;
}

export interface AgentSpec {
  label: string;
  program: string[];
  runAtLoad: boolean;
  keepAlive: boolean;
  startInterval?: number;
  logFile: string;
  env?: Record<string, string>;
}

export interface InstallOptions {
  overwriteDns?: boolean;
  skipZoneCheck?: boolean;
  nodePath?: string;
}

const WATCHDOG_INTERVAL_SECONDS = 120;
const PUBLIC_FAILURES_BEFORE_RESTART = 2;
const BOOTSTRAP_ATTEMPTS = 10;
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/;
const TUNNEL_NAME = /^[A-Za-z0-9][\w.-]{0,62}$/;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function label(role: Role): string {
  return `${LABEL_PREFIX}.${role}`;
}

export function logDirectory(): string {
  return join(homedir(), 'Library', 'Logs', 'codex-desktop-mcp');
}

function launchAgentPath(role: Role): string {
  return join(homedir(), 'Library', 'LaunchAgents', `${label(role)}.plist`);
}

function serviceConfigPath(): string {
  return join(configDir(), 'service.json');
}

function watchdogStatePath(): string {
  return join(configDir(), 'watchdog-state.json');
}

/** Written by the background server after it checks access to the folder where new chats go. */
export function folderAccessPath(): string {
  return join(configDir(), 'folder-access.json');
}

export function readFolderAccess(): { folder: string; state: string; node: string; checkedAt: string } | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(folderAccessPath(), 'utf8'));
    if (!isRecord(parsed) || typeof parsed.folder !== 'string' || typeof parsed.state !== 'string') return null;
    return {
      folder: parsed.folder,
      state: parsed.state,
      node: typeof parsed.node === 'string' ? parsed.node : '',
      checkedAt: typeof parsed.checkedAt === 'string' ? parsed.checkedAt : '',
    };
  } catch {
    return null;
  }
}

export function normalizeHostname(value: string): string {
  const hostname = value.trim().toLowerCase().replace(/\.$/, '');
  if (/^[a-z]+:\/\//.test(hostname) || hostname.includes('/')) {
    throw new Error('--hostname takes a bare hostname such as mcp.example.com. Use --public-url for a full URL.');
  }
  if (!HOSTNAME.test(hostname)) throw new Error(`"${value}" is not a valid hostname, e.g. mcp.example.com`);
  return hostname;
}

/** Normalizes a public base URL: no trailing slash, no trailing /mcp, no query. */
export function normalizePublicUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(`"${value}" is not a valid URL, e.g. https://mcp.example.com`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('--public-url must start with https:// or http://');
  if (url.username || url.password) throw new Error('--public-url must not contain credentials');
  const path = url.pathname.replace(/\/+$/, '').replace(/\/mcp$/, '');
  return `${url.origin}${path}`;
}

function cleanServeSettings(value: ServeSettings | undefined): ServeSettings {
  const result: ServeSettings = {};
  if (!value) return result;
  if (value.sandbox) result.sandbox = value.sandbox;
  if (value.approvalPolicy) result.approvalPolicy = value.approvalPolicy;
  if (value.workspaceRoot) result.workspaceRoot = value.workspaceRoot;
  if (value.codexBin) result.codexBin = value.codexBin;
  if (value.daemon) result.daemon = true;
  if (value.allowOrigins && value.allowOrigins.length > 0) result.allowOrigins = [...value.allowOrigins];
  return result;
}

/**
 * Combines command-line values with the settings saved by the previous install,
 * so running install again after an upgrade keeps the same URL and options.
 */
export function resolveServiceSettings(input: SettingsInput, saved: ServiceSettings | null): ServiceSettings {
  const base = input.reset ? null : saved;
  const exposures = [input.hostname !== undefined, input.publicUrl !== undefined, input.localOnly === true].filter(Boolean).length;
  if (exposures > 1) throw new Error('Use only one of --hostname, --public-url, and --local-only.');

  let hostname = base?.hostname ?? null;
  let tunnelName = base?.tunnelName ?? null;
  let tunnelCredentials = base?.tunnelCredentials ?? null;
  let publicUrl = base?.publicUrl ?? null;
  if (input.localOnly) {
    hostname = null;
    tunnelName = null;
    tunnelCredentials = null;
    publicUrl = null;
  }
  if (input.hostname !== undefined) {
    if (!hostname) {
      tunnelName = null;
      tunnelCredentials = null;
    }
    hostname = normalizeHostname(input.hostname);
    publicUrl = null;
  }
  if (input.publicUrl !== undefined) {
    publicUrl = normalizePublicUrl(input.publicUrl);
    hostname = null;
    tunnelName = null;
    tunnelCredentials = null;
  }
  if (input.tunnelCredentials !== undefined) {
    if (!hostname) throw new Error('--tunnel-credentials needs --hostname.');
    if (input.tunnelName !== undefined) throw new Error('Use either --tunnel-name or --tunnel-credentials.');
    tunnelCredentials = input.tunnelCredentials;
    tunnelName = null;
  }
  if (input.tunnelName !== undefined) {
    if (!hostname) throw new Error('--tunnel-name needs --hostname.');
    if (!TUNNEL_NAME.test(input.tunnelName)) throw new Error('--tunnel-name may contain letters, digits, ".", "_", and "-" (up to 63 characters).');
    tunnelName = input.tunnelName;
    tunnelCredentials = null;
  }
  if (hostname && !tunnelName && !tunnelCredentials) tunnelName = DEFAULT_TUNNEL_NAME;

  const port = input.port ?? base?.port ?? DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port must be a number between 1 and 65535');
  return {
    port,
    hostname,
    tunnelName,
    tunnelCredentials,
    publicUrl,
    keepAwake: input.keepAwake ?? base?.keepAwake ?? 'ac',
    openApp: input.openApp ?? base?.openApp ?? true,
    serve: { ...cleanServeSettings(base?.serve), ...cleanServeSettings(input.serve) },
  };
}

/** The URL agents use, without the /mcp suffix, or null when the server is local only. */
export function publicBaseUrl(settings: Pick<ServiceSettings, 'hostname' | 'publicUrl'>): string | null {
  if (settings.hostname) return `https://${settings.hostname}`;
  return settings.publicUrl;
}

export function serveArguments(settings: ServiceSettings): string[] {
  const args = ['serve', '--host', '127.0.0.1', '--port', String(settings.port)];
  const { serve } = settings;
  if (serve.sandbox) args.push('--sandbox', serve.sandbox);
  if (serve.approvalPolicy) args.push('--approval-policy', serve.approvalPolicy);
  if (serve.workspaceRoot) args.push('--workspace-root', serve.workspaceRoot);
  if (serve.codexBin) args.push('--codex-bin', serve.codexBin);
  if (serve.daemon) args.push('--daemon');
  for (const origin of serve.allowOrigins ?? []) args.push('--allow-origin', origin);
  return args;
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function renderPlist(spec: AgentSpec): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key><string>${xmlEscape(spec.label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...spec.program.map((argument) => `    <string>${xmlEscape(argument)}</string>`),
    '  </array>',
    `  <key>RunAtLoad</key><${spec.runAtLoad ? 'true' : 'false'}/>`,
  ];
  if (spec.keepAlive) {
    lines.push('  <key>KeepAlive</key><true/>', '  <key>ThrottleInterval</key><integer>10</integer>');
  }
  if (spec.startInterval) lines.push(`  <key>StartInterval</key><integer>${spec.startInterval}</integer>`);
  if (spec.env && Object.keys(spec.env).length > 0) {
    lines.push('  <key>EnvironmentVariables</key>', '  <dict>');
    for (const [key, value] of Object.entries(spec.env)) {
      lines.push(`    <key>${xmlEscape(key)}</key><string>${xmlEscape(value)}</string>`);
    }
    lines.push('  </dict>');
  }
  lines.push(
    `  <key>StandardOutPath</key><string>${xmlEscape(spec.logFile)}</string>`,
    `  <key>StandardErrorPath</key><string>${xmlEscape(spec.logFile)}</string>`,
    '</dict>',
    '</plist>',
    '',
  );
  return lines.join('\n');
}

export function renderTunnelConfig(tunnelId: string, credentialsFile: string, port: number, hostname: string | null): string {
  const lines = [`tunnel: ${tunnelId}`, `credentials-file: ${credentialsFile}`, 'ingress:'];
  if (hostname) lines.push(`  - hostname: ${hostname}`, `    service: http://127.0.0.1:${port}`, '  - service: http_status:404');
  else lines.push(`  - service: http://127.0.0.1:${port}`);
  return `${lines.join('\n')}\n`;
}

/** First executable named `name` on PATH, keeping symlinks so version-manager upgrades keep working. */
export function findExecutable(name: string): string | null {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here.
    }
  }
  return null;
}

function uid(): number {
  const value = process.getuid?.();
  if (value == null) throw new Error('LaunchAgents need a macOS user session.');
  return value;
}

function launchctl(args: string[]): { ok: boolean; output: string } {
  const result = spawnSync('/bin/launchctl', args, { encoding: 'utf8' });
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() };
}

function loadAgent(role: Role, spec: AgentSpec): void {
  const path = launchAgentPath(role);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, renderPlist(spec), { mode: 0o644 });
  const domain = `gui/${uid()}`;
  launchctl(['bootout', `${domain}/${spec.label}`]);
  launchctl(['enable', `${domain}/${spec.label}`]);
  // bootout returns before the old job is fully gone, so bootstrap can fail briefly with an I/O error.
  let loaded = launchctl(['bootstrap', domain, path]);
  for (let attempt = 1; !loaded.ok && attempt < BOOTSTRAP_ATTEMPTS; attempt += 1) {
    sleepSync(500);
    loaded = launchctl(['bootstrap', domain, path]);
  }
  if (!loaded.ok) throw new Error(`launchctl could not load ${spec.label}: ${loaded.output}`);
}

function unloadAgent(role: Role): void {
  launchctl(['bootout', `gui/${uid()}/${label(role)}`]);
  const path = launchAgentPath(role);
  if (existsSync(path)) unlinkSync(path);
}

/** Removes the agents a chatgpt-desktop-mcp install left, so they do not compete for the port. */
function unloadLegacyAgents(): void {
  for (const role of ROLES) {
    const legacy = `${LEGACY_LABEL_PREFIX}.${role}`;
    launchctl(['bootout', `gui/${uid()}/${legacy}`]);
    const path = join(homedir(), 'Library', 'LaunchAgents', `${legacy}.plist`);
    if (existsSync(path)) unlinkSync(path);
  }
}

function parseServeSettings(value: unknown): ServeSettings {
  if (!isRecord(value)) return {};
  return cleanServeSettings({
    sandbox: typeof value.sandbox === 'string' ? value.sandbox : undefined,
    approvalPolicy: typeof value.approvalPolicy === 'string' ? value.approvalPolicy : undefined,
    workspaceRoot: typeof value.workspaceRoot === 'string' ? value.workspaceRoot : undefined,
    codexBin: typeof value.codexBin === 'string' ? value.codexBin : undefined,
    daemon: value.daemon === true,
    allowOrigins: Array.isArray(value.allowOrigins) ? value.allowOrigins.filter((origin): origin is string => typeof origin === 'string') : undefined,
  });
}

export function readServiceConfig(): ServiceConfig | null {
  if (!existsSync(serviceConfigPath())) return null;
  const parsed: unknown = JSON.parse(readFileSync(serviceConfigPath(), 'utf8'));
  if (!isRecord(parsed) || typeof parsed.port !== 'number' || !Array.isArray(parsed.roles)) return null;
  const roles = parsed.roles.filter((role): role is Role => (ROLES as readonly string[]).includes(String(role)));
  const keepAwake = (KEEP_AWAKE_MODES as readonly unknown[]).includes(parsed.keepAwake) ? (parsed.keepAwake as KeepAwake) : null;
  return {
    version: 1,
    port: parsed.port,
    hostname: typeof parsed.hostname === 'string' ? parsed.hostname : null,
    tunnelName: typeof parsed.tunnelName === 'string' ? parsed.tunnelName : null,
    tunnelCredentials: typeof parsed.tunnelCredentials === 'string' ? parsed.tunnelCredentials : null,
    tunnelId: typeof parsed.tunnelId === 'string' ? parsed.tunnelId : null,
    node: typeof parsed.node === 'string' ? parsed.node : null,
    publicUrl: typeof parsed.publicUrl === 'string' ? parsed.publicUrl : null,
    // Files written by 0.1.x only list roles.
    keepAwake: keepAwake ?? (roles.includes('keepawake') ? 'ac' : 'off'),
    openApp: typeof parsed.openApp === 'boolean' ? parsed.openApp : roles.includes('openapp'),
    serve: parseServeSettings(parsed.serve),
    roles,
  };
}

/** Path of the Cloudflare origin certificate from `cloudflared tunnel login`, honoring TUNNEL_ORIGIN_CERT. */
function originCertificate(): string | null {
  const explicit = process.env.TUNNEL_ORIGIN_CERT?.trim();
  if (explicit) return existsSync(explicit) ? explicit : null;
  const candidates = [join(homedir(), '.cloudflared'), join(homedir(), '.cloudflare-warp'), join(homedir(), 'cloudflare-warp'), '/etc/cloudflared', '/usr/local/etc/cloudflared'];
  return candidates.map((directory) => join(directory, 'cert.pem')).find((path) => existsSync(path)) ?? null;
}

function cloudflaredJson(cloudflared: string, args: string[]): unknown {
  return JSON.parse(execFileSync(cloudflared, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
}

/** Returns the id of the named tunnel, creating it if needed. */
function ensureTunnel(cloudflared: string, name: string): string {
  const tunnels = cloudflaredJson(cloudflared, ['tunnel', 'list', '--output', 'json']);
  const existing = Array.isArray(tunnels) ? tunnels.find((tunnel) => isRecord(tunnel) && tunnel.name === name) : undefined;
  if (isRecord(existing) && typeof existing.id === 'string') return existing.id;
  const created = cloudflaredJson(cloudflared, ['tunnel', 'create', '--output', 'json', name]);
  if (isRecord(created) && typeof created.id === 'string') return created.id;
  throw new Error(`cloudflared did not return an id for tunnel ${name}`);
}

/** Finds the nameservers of the closest DNS zone that contains `hostname`. */
async function zoneNameservers(hostname: string): Promise<{ zone: string; nameservers: string[] } | null> {
  const labels = hostname.split('.');
  for (let index = 0; index < labels.length - 1; index += 1) {
    const zone = labels.slice(index).join('.');
    try {
      const nameservers = await resolveNs(zone);
      if (nameservers.length > 0) return { zone, nameservers };
    } catch {
      // Not a zone apex; keep walking up.
    }
  }
  return null;
}

/** Name of the Cloudflare zone that `cloudflared tunnel login` authorized, or null if it cannot be read. */
async function loginZone(certificate: string): Promise<string | null> {
  try {
    const block = /-----BEGIN ARGO TUNNEL TOKEN-----([\s\S]*?)-----END ARGO TUNNEL TOKEN-----/.exec(readFileSync(certificate, 'utf8'));
    if (!block?.[1]) return null;
    const token: unknown = JSON.parse(Buffer.from(block[1].replace(/\s/g, ''), 'base64').toString('utf8'));
    if (!isRecord(token) || typeof token.zoneID !== 'string' || typeof token.apiToken !== 'string') return null;
    // The same request cloudflared makes with this token; it only goes to the Cloudflare API.
    const response = await fetch(`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(token.zoneID)}`, {
      headers: { authorization: `Bearer ${token.apiToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    const body: unknown = await response.json();
    return isRecord(body) && isRecord(body.result) && typeof body.result.name === 'string' ? body.result.name.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * cloudflared creates the DNS record in the zone it is logged in to. A hostname
 * from another domain would silently become "<hostname>.<login zone>", so stop first.
 */
async function assertHostnameZone(hostname: string, certificate: string): Promise<void> {
  const zone = await loginZone(certificate);
  if (zone) {
    if (hostname === zone || hostname.endsWith(`.${zone}`)) return;
    throw new Error(
      `The Cloudflare login on this Mac is for ${zone}, so cloudflared would create ${hostname}.${zone} instead of ${hostname}.\n` +
        `Run "cloudflared tunnel login" and pick the domain of ${hostname} (or set TUNNEL_ORIGIN_CERT to that domain's cert.pem), then run install again.`,
    );
  }
  // The zone could not be read (offline or an old certificate): at least make sure the domain is on Cloudflare.
  const found = await zoneNameservers(hostname);
  if (!found) return; // Offline or unknown: let cloudflared decide.
  if (found.nameservers.some((nameserver) => /\.ns\.cloudflare\.com\.?$/i.test(nameserver))) return;
  throw new Error(
    `${found.zone} uses ${found.nameservers.join(', ')}, not Cloudflare DNS, so a Cloudflare tunnel cannot publish ${hostname}.\n` +
      'Add the domain to Cloudflare (the free plan works), or run your own tunnel or proxy and use --public-url.\n' +
      'Pass --skip-zone-check to bypass this check.',
  );
}

function routeHostname(cloudflared: string, tunnelId: string, hostname: string, overwrite: boolean): void {
  const args = ['tunnel', 'route', 'dns', ...(overwrite ? ['--overwrite-dns'] : []), tunnelId, hostname];
  const result = spawnSync(cloudflared, args, { encoding: 'utf8' });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (result.status === 0) return;
  // Re-running install is fine when the record already points at this tunnel.
  if (/already configured to route to your tunnel/i.test(output)) return;
  throw new Error(`Could not route ${hostname} to the tunnel: ${output.trim()}\nUse --overwrite-dns to replace an existing DNS record.`);
}

function tunnelCredentials(tunnelId: string, certificate: string): string {
  const candidates = [join(dirname(certificate), `${tunnelId}.json`), join(homedir(), '.cloudflared', `${tunnelId}.json`)];
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw new Error(`Tunnel credentials not found (${candidates.join(' or ')}). The tunnel was probably created on another machine; pick a new --tunnel-name.`);
  return found;
}

/**
 * Copies the credentials of a tunnel created elsewhere into the config folder.
 * This Mac then runs the tunnel without a Cloudflare login.
 */
export function importTunnelCredentials(file: string): { tunnelId: string; path: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`Could not read tunnel credentials from ${file}: ${errorMessage(error)}`);
  }
  if (!isRecord(parsed) || typeof parsed.TunnelID !== 'string' || typeof parsed.AccountTag !== 'string' || typeof parsed.TunnelSecret !== 'string') {
    throw new Error(`${file} is not a tunnel credentials file. It is the <tunnel-id>.json that "cloudflared tunnel create" writes.`);
  }
  if (!/^[0-9a-f-]{36}$/i.test(parsed.TunnelID)) throw new Error(`${file} has an invalid TunnelID.`);
  const path = join(configDir(), `tunnel-${parsed.TunnelID}.json`);
  if (file !== path) {
    mkdirSync(configDir(), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${JSON.stringify({ AccountTag: parsed.AccountTag, TunnelSecret: parsed.TunnelSecret, TunnelID: parsed.TunnelID })}\n`, { mode: 0o600 });
  }
  return { tunnelId: parsed.TunnelID, path };
}

/** Environment for the agents, so they use the same config folder and Codex home as the install command. */
function agentEnvironment(node: string): Record<string, string> {
  const path = [dirname(node), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  const env: Record<string, string> = { PATH: [...new Set(path)].join(':'), CODEX_DESKTOP_MCP_CONFIG_DIR: configDir() };
  const codexHome = process.env.CODEX_HOME?.trim();
  if (codexHome) env.CODEX_HOME = codexHome;
  // Settings from either name are written under the current one.
  for (const name of ['CODEX_BIN', 'LOG', 'NEW_CHAT_MACHINE', 'OPENCODEX'] as const) {
    const value = envSetting(name);
    if (value) env[`CODEX_DESKTOP_MCP_${name}`] = value;
  }
  return env;
}

export async function installService(requested: ServiceSettings, options: InstallOptions = {}): Promise<{ config: ServiceConfig; agents: string[] }> {
  if (process.platform !== 'darwin') throw new Error('The service command manages macOS LaunchAgents.');
  let settings = requested;
  const node = options.nodePath ?? findExecutable('node') ?? process.execPath;
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
  const logs = logDirectory();
  mkdirSync(logs, { recursive: true });
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const env = agentEnvironment(node);

  const specs = new Map<Role, AgentSpec>();
  specs.set('server', {
    label: label('server'),
    program: [node, cli, ...serveArguments(settings)],
    runAtLoad: true,
    keepAlive: true,
    logFile: join(logs, 'server.log'),
    env,
  });

  let tunnelId: string | null = null;
  if (settings.hostname && (settings.tunnelName || settings.tunnelCredentials)) {
    const cloudflared = findExecutable('cloudflared');
    if (!cloudflared) throw new Error('cloudflared is not installed. Install it with: brew install cloudflared');
    let credentials: string;
    if (settings.tunnelCredentials) {
      const imported = importTunnelCredentials(settings.tunnelCredentials);
      tunnelId = imported.tunnelId;
      credentials = imported.path;
      settings = { ...settings, tunnelCredentials: imported.path };
    } else {
      const certificate = originCertificate();
      if (!certificate) {
        throw new Error('Cloudflare is not logged in on this Mac. Run "cloudflared tunnel login", or use --tunnel-credentials with a tunnel created on another Mac.');
      }
      if (!options.skipZoneCheck) await assertHostnameZone(settings.hostname, certificate);
      tunnelId = ensureTunnel(cloudflared, settings.tunnelName ?? DEFAULT_TUNNEL_NAME);
      routeHostname(cloudflared, tunnelId, settings.hostname, options.overwriteDns ?? false);
      credentials = tunnelCredentials(tunnelId, certificate);
    }
    const tunnelConfig = join(configDir(), 'cloudflared.yml');
    writeFileSync(tunnelConfig, renderTunnelConfig(tunnelId, credentials, settings.port, settings.hostname), { mode: 0o600 });
    specs.set('tunnel', {
      label: label('tunnel'),
      program: [cloudflared, 'tunnel', '--no-autoupdate', '--loglevel', 'warn', '--config', tunnelConfig, 'run', tunnelId],
      runAtLoad: true,
      keepAlive: true,
      logFile: join(logs, 'tunnel.log'),
    });
  }

  specs.set('watchdog', {
    label: label('watchdog'),
    program: [node, cli, 'service', 'check', '--repair', '--quiet'],
    runAtLoad: false,
    keepAlive: false,
    startInterval: WATCHDOG_INTERVAL_SECONDS,
    logFile: join(logs, 'watchdog.log'),
    env,
  });
  if (settings.keepAwake !== 'off') {
    // -s blocks system sleep on AC power; -i also blocks idle sleep on battery.
    const flags = settings.keepAwake === 'always' ? ['-i', '-s'] : ['-s'];
    specs.set('keepawake', { label: label('keepawake'), program: ['/usr/bin/caffeinate', ...flags], runAtLoad: true, keepAlive: true, logFile: join(logs, 'keepawake.log') });
  }
  if (settings.openApp) {
    const bundle = APP_BUNDLE_PATHS.find((candidate) => existsSync(candidate));
    if (bundle) {
      specs.set('openapp', { label: label('openapp'), program: ['/usr/bin/open', '-g', bundle], runAtLoad: true, keepAlive: false, logFile: join(logs, 'openapp.log') });
    }
  }

  let resolvedNode: string | null = null;
  try {
    resolvedNode = realpathSync(node);
  } catch {
    resolvedNode = node;
  }
  const config: ServiceConfig = { version: 1, ...settings, tunnelId, node: resolvedNode, roles: [...specs.keys()] };
  writeFileSync(serviceConfigPath(), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  unloadLegacyAgents();
  for (const role of ROLES) if (!specs.has(role)) unloadAgent(role);
  for (const [role, spec] of specs) loadAgent(role, spec);
  return { config, agents: [...specs.values()].map((spec) => spec.label) };
}

export function uninstallService(): Role[] {
  unloadLegacyAgents();
  for (const role of ROLES) unloadAgent(role);
  for (const file of [serviceConfigPath(), watchdogStatePath(), folderAccessPath()]) if (existsSync(file)) unlinkSync(file);
  return [...ROLES];
}

export async function probeHealth(url: string, timeoutMs: number): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'codex-desktop-mcp-watchdog' } });
    return response.ok;
  } catch {
    return false;
  }
}

export interface AgentState {
  label: string;
  loaded: boolean;
  running: boolean;
  pid: number | null;
  lastExit: string | null;
}

export function agentState(role: Role): AgentState {
  const result = launchctl(['print', `gui/${uid()}/${label(role)}`]);
  if (!result.ok) return { label: label(role), loaded: false, running: false, pid: null, lastExit: null };
  const pid = /\bpid = (\d+)/.exec(result.output)?.[1];
  return {
    label: label(role),
    loaded: true,
    running: /\bstate = running/.test(result.output),
    pid: pid ? Number(pid) : null,
    lastExit: /last exit code = ([^\n]+)/.exec(result.output)?.[1]?.trim() ?? null,
  };
}

export interface CheckResult {
  local: boolean;
  public: boolean | null;
  internet: boolean | null;
  actions: string[];
}

/**
 * Health check used by the watchdog. With repair, it restarts the server when
 * localhost stops answering, and restarts the tunnel it manages when the public
 * URL fails twice in a row while the internet and the local server are up.
 * Only repair runs count toward that limit, so status checks never trigger a restart.
 */
export async function checkService(repair: boolean): Promise<CheckResult> {
  const config = readServiceConfig();
  if (!config) throw new Error('The service is not installed. Run: codex-desktop-mcp service install');
  const actions: string[] = [];
  const domain = `gui/${uid()}`;
  const local = await probeHealth(`http://127.0.0.1:${config.port}/healthz`, 5_000);
  if (!local && repair && config.roles.includes('server')) {
    launchctl(['kickstart', '-k', `${domain}/${label('server')}`]);
    actions.push('restarted server');
  }

  const base = publicBaseUrl(config);
  let publicOk: boolean | null = null;
  let internet: boolean | null = null;
  if (base) {
    publicOk = await probeHealth(`${base}/healthz`, 10_000);
    if (!publicOk) internet = await probeHealth('https://1.1.1.1/cdn-cgi/trace', 5_000);
    if (!repair || !config.roles.includes('tunnel')) return { local, public: publicOk, internet, actions };
    let failures = 0;
    try {
      const state: unknown = JSON.parse(readFileSync(watchdogStatePath(), 'utf8'));
      failures = isRecord(state) && typeof state.publicFailures === 'number' ? state.publicFailures : 0;
    } catch {
      failures = 0;
    }
    if (publicOk) {
      failures = 0;
    } else {
      if (internet && local) failures += 1;
      if (failures >= PUBLIC_FAILURES_BEFORE_RESTART) {
        launchctl(['kickstart', '-k', `${domain}/${label('tunnel')}`]);
        actions.push('restarted tunnel');
        failures = 0;
      }
    }
    try {
      writeFileSync(watchdogStatePath(), JSON.stringify({ publicFailures: failures, checkedAt: new Date().toISOString() }), { mode: 0o600 });
    } catch (error) {
      actions.push(`could not save watchdog state: ${errorMessage(error)}`);
    }
  }
  return { local, public: publicOk, internet, actions };
}
