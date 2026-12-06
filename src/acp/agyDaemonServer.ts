import type { ChildProcess, ChildProcessWithoutNullStreams } from 'node:child_process';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  AcpConfigOption,
  AcpContentBlock,
  AcpInitializeResult,
  AcpSessionListResult,
  AcpSessionLoadResult,
  AcpSessionPromptResult,
  AcpSessionUpdate,
} from './acpTypes.js';
import { parseBackendProxy, withBackendProxy } from './backendProxy.js';
import type {
  DaemonActiveTurnInfo,
  DaemonActiveTurnSnapshot,
  DaemonAvailableCommandsNotification,
  DaemonBackendStateNotification,
  DaemonClientHello,
  DaemonDiscoveryInfo,
  DaemonHelloResult,
  DaemonPromptMetadata,
  DaemonSlashCommand,
  DaemonTurnEvent,
} from './daemonProtocol.js';
import {
  ACP_GOOGLE_OAUTH_METHOD,
  ACP_OAUTH_TIMEOUT_MS,
  DAEMON_PROTOCOL_VERSION,
  getDaemonDir,
  getDaemonInfoPath,
  getDaemonPipePath,
} from './daemonProtocol.js';
import { JsonRpcError, JsonRpcTransport } from './jsonRpcTransport.js';

const BOOT_AUTH_RETRY_DELAYS_MS: readonly number[] = [400, 600, 800, 1000, 1200];
const RECONNECT_BACKOFF_DELAYS_MS: readonly number[] = [1000, 2000, 5000];
const LOG_POLL_INTERVAL_MS = 150;
const UPTIME_RESET_MS = 5000;
const HTTP_PORT_LOG_REGEX = /Language server listening on random port at (\d+) for HTTP(?:\s|$)/;
const IDLE_WAIT_TIMEOUT_MS = 10 * 60_000;
const IDLE_PORT_TIMEOUT_MS = 10_000;
const DEFAULT_OUTPUT_BYTE_LIMIT = 1024 * 1024;
const MAX_BUFFERED_UPDATES_PER_TURN = 5000;
const DEFAULT_IDLE_SHUTDOWN_MS = 30 * 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isBootAuthError(err: unknown): boolean {
  if (err instanceof JsonRpcError) {
    return err.code === -32000 || err.message.toLowerCase().includes('authentication required');
  }
  if (err instanceof Error) {
    return err.message.toLowerCase().includes('authentication required');
  }
  return false;
}

async function delay(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isPathInsideOrEqual(candidate: string, parent: string): boolean {
  const normalizedCandidate = path.resolve(candidate).toLowerCase();
  const normalizedParent = path.resolve(parent).toLowerCase();
  if (normalizedCandidate === normalizedParent) {
    return true;
  }
  const withSep = normalizedParent.endsWith(path.sep) ? normalizedParent : `${normalizedParent}${path.sep}`;
  return normalizedCandidate.startsWith(withSep);
}

function parseConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const options: AcpConfigOption[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.currentValue !== 'string') {
      continue;
    }
    const parsedOptions: Array<{ value: string; name: string; description?: string }> = [];
    if (Array.isArray(item.options)) {
      for (const opt of item.options) {
        if (!isRecord(opt) || typeof opt.value !== 'string') {
          continue;
        }
        parsedOptions.push({
          value: opt.value,
          name: typeof opt.name === 'string' ? opt.name : opt.value,
          ...(typeof opt.description === 'string' ? { description: opt.description } : {}),
        });
      }
    }
    options.push({
      id: item.id,
      name: typeof item.name === 'string' ? item.name : item.id,
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
      ...(typeof item.category === 'string' ? { category: item.category } : {}),
      type: typeof item.type === 'string' ? item.type : 'select',
      currentValue: item.currentValue,
      options: parsedOptions,
    });
  }
  return options;
}

function parseAvailableCommands(raw: unknown): DaemonSlashCommand[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const commands: DaemonSlashCommand[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.name !== 'string') {
      continue;
    }
    const trimmedName = item.name.replace(/^\/+/, '').trim();
    if (trimmedName.length === 0 || seen.has(trimmedName)) {
      continue;
    }
    seen.add(trimmedName);
    const description =
      typeof item.description === 'string' && item.description.trim().length > 0 ? item.description.trim() : undefined;
    const inputRecord = isRecord(item.input) ? item.input : undefined;
    const argumentHint =
      inputRecord !== undefined && typeof inputRecord.hint === 'string' && inputRecord.hint.trim().length > 0
        ? inputRecord.hint.trim()
        : undefined;
    commands.push({
      name: trimmedName,
      ...(description !== undefined ? { description } : {}),
      ...(argumentHint !== undefined ? { argumentHint } : {}),
      source: 'acp',
    });
  }
  return commands;
}

async function postLocalJson(
  port: number,
  requestPath: string,
  headers: Readonly<Record<string, string>>,
  body: string,
  signal: AbortSignal,
): Promise<{ readonly statusCode: number; readonly body: string }> {
  if (signal.aborted) {
    throw new Error(toErrorMessage(signal.reason));
  }
  return await new Promise<{ readonly statusCode: number; readonly body: string }>((resolve, reject) => {
    let settled = false;
    const finishReject = (err: unknown): void => {
      if (!settled) {
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err instanceof Error ? err : new Error(toErrorMessage(err)));
      }
    };
    const finishResolve = (result: { readonly statusCode: number; readonly body: string }): void => {
      if (!settled) {
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      }
    };
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: requestPath,
        method: 'POST',
        headers: {
          ...headers,
          'Content-Length': String(Buffer.byteLength(body, 'utf8')),
        },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
        });
        res.on('end', () => {
          finishResolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', finishReject);
      },
    );
    const onAbort = (): void => {
      req.destroy();
      finishReject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    req.setTimeout(0);
    req.on('error', finishReject);
    req.end(body);
  });
}

interface DaemonTerminalExitStatus {
  exitCode: number | null;
  signal: string | null;
}

interface DaemonManagedTerminal {
  readonly id: string;
  readonly process: ChildProcess;
  readonly outputByteLimit: number;
  outputBuffer: Buffer;
  truncated: boolean;
  exitStatus: DaemonTerminalExitStatus | null;
  readonly exitPromise: Promise<DaemonTerminalExitStatus>;
  readonly resolveExit: (status: DaemonTerminalExitStatus) => void;
}

interface ConnectedClient {
  readonly connectionId: string;
  clientId: string;
  windowKind: 'agents' | 'ide';
  workspaceFolders: string[];
  readonly transport: JsonRpcTransport;
  readonly viewedSessions: Set<string>;
  readonly interactiveSessions: Set<string>;
}

interface DaemonTurnRecord {
  readonly sessionId: string;
  readonly userPrompt: string;
  readonly cwd?: string | undefined;
  readonly model?: string | undefined;
  readonly thoughtLevel?: string | undefined;
  readonly mode?: string | undefined;
  readonly title?: string | undefined;
  status: 'in_progress' | 'needs_input';
  readonly startedAt: number;
  readonly ownerClientId?: string | undefined;
  readonly updates: AcpSessionUpdate[];
  idlePromise?: Promise<void> | undefined;
  idleAbort?: AbortController | undefined;
  pendingInteractiveWaiters: Array<() => void>;
}

export interface AgyDaemonServerOptions {
  readonly cliPath: string;
  readonly appDataDir: string;
  readonly mainAgent?: string | undefined;
  readonly proxy?: string | undefined;
  readonly storagePath: string;
  readonly pipePath?: string | undefined;
  readonly homeDir?: string | undefined;
  readonly idleShutdownMs?: number | undefined;
  readonly log?: ((message: string) => void) | undefined;
  readonly onShutdown?: (() => void) | undefined;
}

export class AgyDaemonServer {
  private readonly cliPath: string;
  private readonly appDataDir: string;
  private readonly mainAgent: string;
  private proxy: string;
  private readonly storagePath: string;
  private readonly homeDir: string;
  private readonly pipePath: string;
  private readonly infoPath: string;
  private readonly idleShutdownMs: number;
  private readonly log: (message: string) => void;
  private readonly onShutdownCallback: (() => void) | undefined;
  private readonly csrfToken: string = randomUUID();
  private readonly startedAt = Date.now();

  private server: net.Server | undefined;
  private process: ChildProcessWithoutNullStreams | undefined;
  private acpTransport: JsonRpcTransport | undefined;
  private _isReady = false;
  private _internalHttpPort: number | undefined;
  private activeLogPath: string | undefined;
  private startPromise: Promise<void> | undefined;
  private bootOpQueue: Promise<void> = Promise.resolve();
  private bootAuthCompleted = false;
  private lastKnownConfigOptions: AcpConfigOption[] = [];
  private latestAvailableCommands: DaemonSlashCommand[] = [];
  private readonly availableCommandsBySession = new Map<string, DaemonSlashCommand[]>();
  private readonly clientAutoSessions = new Set<string>();

  private readonly clients = new Map<string, ConnectedClient>();
  private readonly activeTurns = new Map<string, DaemonTurnRecord>();
  private readonly terminals = new Map<string, DaemonManagedTerminal>();

  private logPollTimer: ReturnType<typeof setInterval> | undefined;
  private logWatcher: fs.FSWatcher | undefined;
  private logScanInFlight = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private uptimeResetTimer: ReturnType<typeof setTimeout> | undefined;
  private idleShutdownTimer: ReturnType<typeof setTimeout> | undefined;
  private consecutiveUnexpectedExits = 0;
  private intentionalStop = false;
  private disposed = false;
  private spawnCounter = 0;
  private stderrBuffer = '';

  public constructor(options: AgyDaemonServerOptions) {
    this.cliPath = options.cliPath;
    this.appDataDir = options.appDataDir;
    this.mainAgent = options.mainAgent ?? '';
    this.proxy = parseBackendProxy(options.proxy ?? '');
    this.storagePath = options.storagePath;
    this.homeDir = options.homeDir ?? os.homedir();
    this.pipePath = options.pipePath ?? getDaemonPipePath(this.appDataDir, this.homeDir);
    this.infoPath = getDaemonInfoPath(this.appDataDir, this.homeDir);
    this.idleShutdownMs = options.idleShutdownMs ?? DEFAULT_IDLE_SHUTDOWN_MS;
    this.log =
      options.log ??
      ((message: string): void => {
        process.stderr.write(`${message}\n`);
      });
    this.onShutdownCallback = options.onShutdown;
  }

  public getPipePath(): string {
    return this.pipePath;
  }

  public async start(): Promise<void> {
    await fsPromises.mkdir(getDaemonDir(this.appDataDir, this.homeDir), { recursive: true });
    await fsPromises.mkdir(this.storagePath, { recursive: true });

    if (process.platform !== 'win32') {
      try {
        await fsPromises.unlink(this.pipePath);
      } catch {
        // Ignore if socket does not exist.
      }
    }

    await new Promise<void>((resolve, reject) => {
      const server = net.createServer((socket) => {
        this.handleClientConnection(socket);
      });
      server.once('error', reject);
      server.listen(this.pipePath, () => {
        server.removeListener('error', reject);
        this.server = server;
        resolve();
      });
    });

    await this.writeDiscoveryInfo();
    this.scheduleIdleShutdownIfNeeded();

    try {
      await this.ensureBackendStarted();
    } catch (error: unknown) {
      this.log(`[Daemon] Initial backend warmup error: ${toErrorMessage(error)}`);
    }
  }

  public async shutdown(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.intentionalStop = true;
    this.clearReconnectTimer();
    this.clearUptimeResetTimer();
    this.clearIdleShutdownTimer();
    this.stopLogMonitor();

    for (const turn of this.activeTurns.values()) {
      turn.idleAbort?.abort(new Error('Daemon shutting down.'));
      this.notifyInteractiveWaiters(turn);
    }
    this.activeTurns.clear();

    for (const terminal of this.terminals.values()) {
      try {
        terminal.process.kill();
      } catch {
        // Ignore kill error during shutdown.
      }
    }
    this.terminals.clear();

    for (const client of this.clients.values()) {
      client.transport.dispose();
    }
    this.clients.clear();

    await this.stopCurrentProcess();

    if (this.server !== undefined) {
      await new Promise<void>((resolve) => {
        this.server?.close(() => {
          resolve();
        });
      });
      this.server = undefined;
    }

    await this.removeDiscoveryInfoIfOwned();
    this.onShutdownCallback?.();
  }

  private async writeDiscoveryInfo(): Promise<void> {
    const info: DaemonDiscoveryInfo = {
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      pid: process.pid,
      pipePath: this.pipePath,
      appDataDir: this.appDataDir,
      cliPath: this.cliPath,
      mainAgent: this.mainAgent,
      ...(this._internalHttpPort !== undefined ? { internalHttpPort: this._internalHttpPort } : {}),
      csrfToken: this.csrfToken,
      startedAt: this.startedAt,
    };
    const tmpPath = `${this.infoPath}.${process.pid}.${Date.now()}.tmp`;
    await fsPromises.writeFile(tmpPath, JSON.stringify(info, null, 2), 'utf8');
    await fsPromises.rename(tmpPath, this.infoPath);
  }

  private async removeDiscoveryInfoIfOwned(): Promise<void> {
    try {
      const raw = await fsPromises.readFile(this.infoPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed) && parsed.pid === process.pid) {
        await fsPromises.unlink(this.infoPath);
      }
    } catch {
      // Ignore missing or already removed file.
    }
  }

  private handleClientConnection(socket: net.Socket): void {
    if (this.disposed) {
      socket.destroy();
      return;
    }
    this.clearIdleShutdownTimer();
    const connectionId = randomUUID();
    const client: ConnectedClient = {
      connectionId,
      clientId: connectionId,
      windowKind: 'ide',
      workspaceFolders: [],
      viewedSessions: new Set<string>(),
      interactiveSessions: new Set<string>(),
      transport: new JsonRpcTransport(socket, socket, {
        requestTimeoutMs: 0,
        onRequest: async (method, params): Promise<unknown> => {
          return await this.handleClientRequest(client, method, params);
        },
        onNotification: (method, params): void => {
          this.handleClientNotification(client, method, params);
        },
        onError: (err): void => {
          this.log(`[Daemon] Client ${client.clientId} transport error: ${err.message}`);
        },
        onClose: (): void => {
          this.clients.delete(connectionId);
          this.scheduleIdleShutdownIfNeeded();
        },
      }),
    };
    this.clients.set(connectionId, client);
  }

  private handleClientNotification(client: ConnectedClient, method: string, params: unknown): void {
    const rec = isRecord(params) ? params : {};
    if (method === 'session/cancel' || method === 'daemon/cancel') {
      const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : '';
      if (sessionId.length > 0 && this.acpTransport !== undefined && this._isReady) {
        this.acpTransport.sendNotification('session/cancel', { sessionId });
      }
      return;
    }
    if (method === 'daemon/registerSessionViewer') {
      const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : '';
      const active = rec.active === true;
      const hasInteractiveHandler = rec.hasInteractiveHandler === true;
      if (sessionId.length > 0) {
        if (active) {
          client.viewedSessions.add(sessionId);
          if (hasInteractiveHandler) {
            client.interactiveSessions.add(sessionId);
            const turn = this.activeTurns.get(sessionId);
            if (turn !== undefined) {
              this.notifyInteractiveWaiters(turn);
            }
          }
        } else {
          client.viewedSessions.delete(sessionId);
          client.interactiveSessions.delete(sessionId);
        }
      }
    }
  }

  private async handleClientRequest(client: ConnectedClient, method: string, params: unknown): Promise<unknown> {
    const rec = isRecord(params) ? params : {};
    switch (method) {
      case 'daemon/hello': {
        const hello = params as Partial<DaemonClientHello>;
        if (typeof hello.clientId === 'string' && hello.clientId.length > 0) {
          client.clientId = hello.clientId;
        }
        if (hello.windowKind === 'agents' || hello.windowKind === 'ide') {
          client.windowKind = hello.windowKind;
        }
        if (Array.isArray(hello.workspaceFolders)) {
          client.workspaceFolders = hello.workspaceFolders.filter((item): item is string => typeof item === 'string');
        }
        await this.ensureBackendStarted();
        const result: DaemonHelloResult = {
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          ready: this._isReady,
          ...(this._internalHttpPort !== undefined ? { internalHttpPort: this._internalHttpPort } : {}),
          csrfToken: this.csrfToken,
          lastKnownConfigOptions: [...this.lastKnownConfigOptions],
          activeTurns: this.listActiveTurnInfos(),
          availableCommands: [...this.latestAvailableCommands],
        };
        return result;
      }
      case 'daemon/getActiveTurns': {
        return { turns: this.listActiveTurnInfos() };
      }
      case 'daemon/getActiveTurnSnapshot': {
        const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : '';
        const turn = this.activeTurns.get(sessionId);
        if (turn === undefined) {
          return { snapshot: null };
        }
        const snapshot: DaemonActiveTurnSnapshot = {
          ...this.toTurnInfo(turn),
          updates: [...turn.updates],
        };
        return { snapshot };
      }
      case 'daemon/ensureStarted': {
        await this.ensureBackendStarted();
        return {
          ready: this._isReady,
          ...(this._internalHttpPort !== undefined ? { internalHttpPort: this._internalHttpPort } : {}),
          csrfToken: this.csrfToken,
        };
      }
      case 'daemon/restartBackend': {
        const proxy = typeof rec.proxy === 'string' ? parseBackendProxy(rec.proxy) : this.proxy;
        await this.restartBackend(proxy);
        return {
          proxyApplied: true,
          ready: this._isReady,
          ...(this._internalHttpPort !== undefined ? { internalHttpPort: this._internalHttpPort } : {}),
          csrfToken: this.csrfToken,
        };
      }
      case 'daemon/setSessionMode': {
        const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : '';
        const mode = typeof rec.mode === 'string' ? rec.mode : '';
        if (sessionId.length > 0) {
          if (mode === 'auto') {
            this.clientAutoSessions.add(sessionId);
          } else {
            this.clientAutoSessions.delete(sessionId);
          }
        }
        return { ok: true };
      }
      case 'session/list': {
        return await this.listSessions();
      }
      case 'session/load': {
        const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : '';
        const cwd = typeof rec.cwd === 'string' ? rec.cwd : '';
        return await this.loadSession(sessionId, cwd);
      }
      case 'session/resume': {
        const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : '';
        const cwd = typeof rec.cwd === 'string' ? rec.cwd : '';
        return await this.resumeSession(sessionId, cwd);
      }
      case 'session/new': {
        const cwd = typeof rec.cwd === 'string' ? rec.cwd : '';
        return await this.newSession(cwd);
      }
      case 'session/set_config_option': {
        const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : '';
        const configId = typeof rec.configId === 'string' ? rec.configId : '';
        const value = typeof rec.value === 'string' ? rec.value : '';
        return await this.setConfigOption(sessionId, configId, value);
      }
      case 'session/prompt': {
        const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : '';
        const content = Array.isArray(rec.prompt) ? (rec.prompt as AcpContentBlock[]) : [];
        const metadata = isRecord(rec.metadata) ? (rec.metadata as DaemonPromptMetadata) : undefined;
        return await this.runPrompt(client.clientId, sessionId, content, metadata);
      }
      case 'daemon/waitForIdle': {
        const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : '';
        await this.waitForTurnIdle(sessionId);
        return {};
      }
      case 'authenticate': {
        if (rec.methodId !== ACP_GOOGLE_OAUTH_METHOD) {
          throw new JsonRpcError(-32602, 'Unsupported Antigravity authentication method.');
        }
        await this.ensureBackendStarted();
        const transport = this.requireAcpTransport();
        await transport.sendRequest<unknown>(
          'authenticate',
          { methodId: ACP_GOOGLE_OAUTH_METHOD },
          ACP_OAUTH_TIMEOUT_MS,
        );
        if (this.acpTransport === transport) {
          this.bootAuthCompleted = true;
        }
        return {};
      }
      case 'auth/logout': {
        await this.logout();
        return {};
      }
      default: {
        throw new JsonRpcError(-32601, `Unknown daemon method "${method}"`);
      }
    }
  }

  private listActiveTurnInfos(): DaemonActiveTurnInfo[] {
    return Array.from(this.activeTurns.values(), (turn) => this.toTurnInfo(turn));
  }

  private toTurnInfo(turn: DaemonTurnRecord): DaemonActiveTurnInfo {
    return {
      sessionId: turn.sessionId,
      userPrompt: turn.userPrompt,
      ...(turn.cwd !== undefined ? { cwd: turn.cwd } : {}),
      ...(turn.model !== undefined ? { model: turn.model } : {}),
      ...(turn.thoughtLevel !== undefined ? { thoughtLevel: turn.thoughtLevel } : {}),
      ...(turn.mode !== undefined ? { mode: turn.mode } : {}),
      ...(turn.title !== undefined ? { title: turn.title } : {}),
      status: turn.status,
      startedAt: turn.startedAt,
      ...(turn.ownerClientId !== undefined ? { ownerClientId: turn.ownerClientId } : {}),
    };
  }

  private broadcastNotification(method: string, params: unknown): void {
    for (const client of this.clients.values()) {
      try {
        client.transport.sendNotification(method, params);
      } catch {
        // Ignore send errors on closing clients.
      }
    }
  }

  private broadcastTurnEvent(event: DaemonTurnEvent): void {
    this.broadcastNotification('daemon/turnEvent', event);
  }

  private broadcastBackendState(error?: string): void {
    const payload: DaemonBackendStateNotification = {
      ready: this._isReady,
      ...(this._internalHttpPort !== undefined ? { internalHttpPort: this._internalHttpPort } : {}),
      csrfToken: this.csrfToken,
      ...(error !== undefined ? { error } : {}),
    };
    this.broadcastNotification('daemon/backendState', payload);
  }

  private notifyInteractiveWaiters(turn: DaemonTurnRecord): void {
    const waiters = turn.pendingInteractiveWaiters.splice(0, turn.pendingInteractiveWaiters.length);
    for (const resolve of waiters) {
      resolve();
    }
  }

  private scheduleIdleShutdownIfNeeded(): void {
    this.clearIdleShutdownTimer();
    if (this.disposed || this.idleShutdownMs <= 0) {
      return;
    }
    if (this.clients.size > 0 || this.activeTurns.size > 0) {
      return;
    }
    this.idleShutdownTimer = setTimeout(() => {
      this.idleShutdownTimer = undefined;
      if (!this.disposed && this.clients.size === 0 && this.activeTurns.size === 0) {
        this.log('[Daemon] Idle timeout reached with no clients or active turns; shutting down.');
        void this.shutdown();
      }
    }, this.idleShutdownMs);
  }

  private clearIdleShutdownTimer(): void {
    if (this.idleShutdownTimer !== undefined) {
      clearTimeout(this.idleShutdownTimer);
      this.idleShutdownTimer = undefined;
    }
  }

  private async ensureBackendStarted(): Promise<void> {
    if (this.disposed) {
      throw new Error('AgyDaemonServer has been shut down');
    }
    if (this._isReady && this.process !== undefined && this.acpTransport !== undefined) {
      return;
    }
    if (this.startPromise !== undefined) {
      await this.startPromise;
      return;
    }
    const activeStart = this.doStartBackend();
    this.startPromise = activeStart;
    try {
      await activeStart;
    } finally {
      if (this.startPromise === activeStart) {
        this.startPromise = undefined;
      }
    }
  }

  private async listSessions(): Promise<AcpSessionListResult> {
    await this.ensureBackendStarted();
    return await this.runSerializedBootOp(async () => {
      return await this.retryOnBootAuth(async () => {
        const transport = this.requireAcpTransport();
        const sessions: AcpSessionListResult['sessions'] = [];
        const seenCursors = new Set<string>();
        let cursor: string | undefined;
        do {
          const page = await transport.sendRequest<AcpSessionListResult>(
            'session/list',
            cursor === undefined ? {} : { cursor },
          );
          sessions.push(...page.sessions);
          cursor = page.nextCursor ?? undefined;
          if (cursor !== undefined) {
            if (typeof cursor !== 'string' || seenCursors.has(cursor)) {
              throw new Error('Antigravity returned an invalid session list cursor.');
            }
            seenCursors.add(cursor);
          }
        } while (cursor !== undefined);
        return { sessions };
      });
    });
  }

  private async loadSession(sessionId: string, cwd: string): Promise<AcpSessionLoadResult> {
    await this.ensureBackendStarted();
    return await this.runSerializedBootOp(async () => {
      const result = await this.retryOnBootAuth(async () => {
        return await this.requireAcpTransport().sendRequest<AcpSessionLoadResult>('session/load', {
          sessionId,
          cwd,
          mcpServers: [],
        });
      });
      this.syncSessionMetadata(result);
      return result;
    });
  }

  private async resumeSession(sessionId: string, cwd: string): Promise<AcpSessionLoadResult> {
    await this.ensureBackendStarted();
    return await this.runSerializedBootOp(async () => {
      const result = await this.retryOnBootAuth(async () => {
        return await this.requireAcpTransport().sendRequest<AcpSessionLoadResult>('session/resume', {
          sessionId,
          cwd,
          mcpServers: [],
        });
      });
      this.syncSessionMetadata(result);
      return result;
    });
  }

  private async newSession(cwd: string): Promise<AcpSessionLoadResult> {
    await this.ensureBackendStarted();
    return await this.runSerializedBootOp(async () => {
      const result = await this.retryOnBootAuth(async () => {
        return await this.requireAcpTransport().sendRequest<AcpSessionLoadResult>('session/new', {
          cwd,
          mcpServers: [],
        });
      });
      this.syncSessionMetadata(result);
      return result;
    });
  }

  private async setConfigOption(sessionId: string, configId: string, value: string): Promise<AcpConfigOption[]> {
    await this.ensureBackendStarted();
    const isClientAutoMode = configId === 'mode' && value === 'auto';
    const wireValue = isClientAutoMode ? 'default' : value;
    const rawResult = await this.runSerializedBootOp(async () => {
      return await this.requireAcpTransport().sendRequest<unknown>('session/set_config_option', {
        sessionId,
        configId,
        value: wireValue,
      });
    });

    let updatedOptions: AcpConfigOption[] = [];
    if (Array.isArray(rawResult)) {
      updatedOptions = parseConfigOptions(rawResult);
    } else if (isRecord(rawResult) && Array.isArray(rawResult.configOptions)) {
      updatedOptions = parseConfigOptions(rawResult.configOptions);
    }
    if (updatedOptions.length > 0) {
      this.lastKnownConfigOptions = updatedOptions;
    }
    if (configId === 'mode') {
      if (isClientAutoMode) {
        this.clientAutoSessions.add(sessionId);
        updatedOptions = updatedOptions.map((opt) => (opt.id === 'mode' ? { ...opt, currentValue: 'auto' } : opt));
      } else {
        this.clientAutoSessions.delete(sessionId);
      }
    }
    return updatedOptions;
  }

  private async runPrompt(
    ownerClientId: string,
    sessionId: string,
    content: AcpContentBlock[],
    metadata?: DaemonPromptMetadata,
  ): Promise<AcpSessionPromptResult> {
    await this.ensureBackendStarted();
    this.clearIdleShutdownTimer();

    const prevTurn = this.activeTurns.get(sessionId);
    if (prevTurn !== undefined) {
      prevTurn.idleAbort?.abort(new Error('Superseded by a new prompt.'));
      this.notifyInteractiveWaiters(prevTurn);
      this.activeTurns.delete(sessionId);
    }

    const turn: DaemonTurnRecord = {
      sessionId,
      userPrompt: metadata?.userPrompt ?? '',
      ...(metadata?.cwd !== undefined ? { cwd: metadata.cwd } : {}),
      ...(metadata?.model !== undefined ? { model: metadata.model } : {}),
      ...(metadata?.thoughtLevel !== undefined ? { thoughtLevel: metadata.thoughtLevel } : {}),
      ...(metadata?.mode !== undefined ? { mode: metadata.mode } : {}),
      ...(metadata?.title !== undefined ? { title: metadata.title } : {}),
      status: 'in_progress',
      startedAt: Date.now(),
      ownerClientId,
      updates: [],
      pendingInteractiveWaiters: [],
    };
    this.activeTurns.set(sessionId, turn);
    this.broadcastTurnEvent({ kind: 'started', turn: this.toTurnInfo(turn) });

    let result: AcpSessionPromptResult;
    try {
      result = await this.runSerializedBootOp(async () => {
        return await this.requireAcpTransport().sendRequest<AcpSessionPromptResult>(
          'session/prompt',
          {
            sessionId,
            prompt: content,
          },
          0,
        );
      });
    } catch (error: unknown) {
      if (this.activeTurns.get(sessionId) === turn) {
        this.notifyInteractiveWaiters(turn);
        this.activeTurns.delete(sessionId);
        this.broadcastTurnEvent({ kind: 'finished', sessionId, error: toErrorMessage(error) });
        this.scheduleIdleShutdownIfNeeded();
      }
      throw error;
    }

    if (result.stopReason === 'cancelled') {
      if (this.activeTurns.get(sessionId) === turn) {
        this.notifyInteractiveWaiters(turn);
        this.activeTurns.delete(sessionId);
        this.broadcastTurnEvent({ kind: 'finished', sessionId, stopReason: result.stopReason });
        this.scheduleIdleShutdownIfNeeded();
      }
      return result;
    }

    // Start background idle wait automatically so the turn remains tracked until truly idle,
    // even if the initiating VS Code window closes or reloads before calling waitForIdle.
    if (this.activeTurns.get(sessionId) === turn) {
      const abortController = new AbortController();
      turn.idleAbort = abortController;
      turn.idlePromise = this.performIdleWait(sessionId, abortController.signal).finally(() => {
        if (this.activeTurns.get(sessionId) === turn) {
          this.notifyInteractiveWaiters(turn);
          this.activeTurns.delete(sessionId);
          this.broadcastTurnEvent({ kind: 'finished', sessionId, stopReason: result.stopReason });
          this.scheduleIdleShutdownIfNeeded();
        }
      });
    }

    return result;
  }

  private async waitForTurnIdle(sessionId: string): Promise<void> {
    const turn = this.activeTurns.get(sessionId);
    if (turn?.idlePromise !== undefined) {
      await turn.idlePromise;
      return;
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort(new Error('Timed out waiting for conversation to become fully idle.'));
    }, IDLE_WAIT_TIMEOUT_MS);
    try {
      await this.performIdleWait(sessionId, controller.signal);
    } finally {
      clearTimeout(timeout);
    }
  }

  private async performIdleWait(sessionId: string, externalSignal: AbortSignal): Promise<void> {
    const controller = new AbortController();
    const onExternalAbort = (): void => {
      controller.abort(externalSignal.reason);
    };
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timeout = setTimeout(() => {
      controller.abort(new Error('Timed out waiting for conversation to become fully idle.'));
    }, IDLE_WAIT_TIMEOUT_MS);
    const portDeadline = Date.now() + IDLE_PORT_TIMEOUT_MS;
    try {
      while (this._internalHttpPort === undefined) {
        if (controller.signal.aborted) {
          throw new Error(toErrorMessage(controller.signal.reason));
        }
        if (Date.now() >= portDeadline) {
          throw new Error('Cannot confirm conversation is idle: local HTTP port was not detected.');
        }
        await delay(LOG_POLL_INTERVAL_MS);
      }
      const response = await postLocalJson(
        this._internalHttpPort,
        '/exa.language_server_pb.LanguageServerService/WaitForConversationFullyIdle',
        {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': this.csrfToken,
        },
        JSON.stringify({ conversationId: sessionId }),
        controller.signal,
      );
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new Error(`WaitForConversationFullyIdle returned HTTP ${response.statusCode}.`);
      }
    } finally {
      clearTimeout(timeout);
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  private async logout(): Promise<void> {
    await this.ensureBackendStarted();
    await this.requireAcpTransport().sendRequest<unknown>('auth/logout', {});
    this.bootAuthCompleted = false;
  }

  private async restartBackend(proxy: string): Promise<void> {
    this.proxy = proxy;
    this.clearReconnectTimer();
    this.consecutiveUnexpectedExits = 0;
    this.intentionalStop = true;
    try {
      await this.stopCurrentProcess();
    } finally {
      this.intentionalStop = false;
    }
    await this.ensureBackendStarted();
  }

  private async doStartBackend(): Promise<void> {
    const scratchDir = path.join(this.homeDir, '.gemini', this.appDataDir, 'scratch');
    await fsPromises.mkdir(scratchDir, { recursive: true });
    await this.cleanupOldLogFiles();

    this.spawnCounter += 1;
    const logPath = path.join(this.storagePath, `agy-acp-daemon-${Date.now()}-${this.spawnCounter}.log`);
    await fsPromises.writeFile(logPath, '', 'utf8');

    this._isReady = false;
    this._internalHttpPort = undefined;
    this.bootAuthCompleted = false;
    this.stderrBuffer = '';

    const args = ['acp', '--app-data-dir', this.appDataDir, '--log-file', logPath];
    if (this.mainAgent.length > 0) {
      args.push('--agent', this.mainAgent);
    }
    this.log(`[Daemon] Spawning "${this.cliPath}" ${args.join(' ')}`);

    const child = spawn(this.cliPath, args, {
      cwd: scratchDir,
      env: withBackendProxy({ ...process.env, ANTIGRAVITY_SERVER_CSRF_TOKEN: this.csrfToken }, this.proxy),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(this.cliPath),
      windowsHide: true,
    });
    this.process = child;

    let rejectSpawn: ((err: Error) => void) | undefined;
    const spawnErrorPromise = new Promise<never>((_, reject) => {
      rejectSpawn = reject;
    });

    child.on('error', (err: Error) => {
      const error = new Error(`Antigravity CLI process error ("${this.cliPath}"): ${err.message}`);
      this.log(`[Daemon] ${error.message}`);
      if (rejectSpawn !== undefined) {
        const cb = rejectSpawn;
        rejectSpawn = undefined;
        cb(error);
      }
    });

    child.stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      this.stderrBuffer += text;
      const lines = this.stderrBuffer.split(/\r?\n/);
      this.stderrBuffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim().length > 0) {
          this.log(`[agy stderr] ${line}`);
        }
      }
    });

    const transport = new JsonRpcTransport(child.stdout, child.stdin, {
      requestTimeoutMs: 60_000,
      onNotification: (method, params): void => {
        this.handleAcpNotification(method, params);
      },
      onRequest: async (method, params): Promise<unknown> => {
        return await this.handleAcpReverseRequest(method, params);
      },
      onError: (err): void => {
        this.log(`[Daemon] ACP transport error: ${err.message}`);
      },
      onClose: (): void => {
        this.handleProcessDisconnected(child, 'ACP stdio stream closed');
      },
    });
    this.acpTransport = transport;

    child.on('exit', (code, signal) => {
      const reason = `Antigravity CLI exited (code=${code === null ? 'null' : String(code)}, signal=${signal ?? 'none'})`;
      if (rejectSpawn !== undefined) {
        const cb = rejectSpawn;
        rejectSpawn = undefined;
        cb(new Error(reason));
      }
      this.handleProcessDisconnected(child, reason);
    });

    this.startLogMonitor(child, logPath);

    try {
      const initPromise = transport.sendRequest<AcpInitializeResult>('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'agy-copilot-harness-daemon', version: '0.1.0' },
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: true,
          elicitation: {},
        },
      });
      await Promise.race([initPromise, spawnErrorPromise]);
      if (this.process !== child || this.disposed) {
        throw new Error('ACP backend initialization aborted');
      }
      this._isReady = true;
      this.scheduleUptimeReset();
      this.broadcastBackendState();
    } catch (error: unknown) {
      this.teardownActiveProcess();
      this.broadcastBackendState(toErrorMessage(error));
      throw error;
    }
  }

  private handleAcpNotification(method: string, params: unknown): void {
    if (method !== 'session/update' || !isRecord(params)) {
      return;
    }
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const update = isRecord(params.update) ? params.update : undefined;
    if (sessionId.length === 0 || update === undefined || typeof update.sessionUpdate !== 'string') {
      return;
    }

    if (update.sessionUpdate === 'available_commands_update') {
      const normalized = parseAvailableCommands(update.availableCommands);
      this.latestAvailableCommands = normalized;
      this.availableCommandsBySession.set(sessionId, normalized);
      const cmdNotification: DaemonAvailableCommandsNotification = {
        sessionId,
        commands: normalized,
      };
      this.broadcastNotification('daemon/availableCommands', cmdNotification);
    }

    const sessionUpdate: AcpSessionUpdate = {
      ...update,
      sessionUpdate: update.sessionUpdate,
    };

    const activeTurn = this.activeTurns.get(sessionId);
    if (activeTurn !== undefined && activeTurn.updates.length < MAX_BUFFERED_UPDATES_PER_TURN) {
      activeTurn.updates.push(sessionUpdate);
    }

    this.broadcastNotification('session/update', {
      sessionId,
      update: sessionUpdate,
    });
  }

  private async handleAcpReverseRequest(method: string, params: unknown): Promise<unknown> {
    const rec = isRecord(params) ? params : {};
    switch (method) {
      case 'fs/read_text_file': {
        return await this.handleReadTextFile(rec);
      }
      case 'fs/write_text_file': {
        return await this.handleWriteTextFile(rec);
      }
      case 'session/request_permission':
      case 'elicitation/create':
      case 'elicitation': {
        return await this.routeInteractiveRequest(method, rec);
      }
      case 'terminal/create': {
        return this.handleTerminalCreate(rec);
      }
      case 'terminal/output': {
        return this.handleTerminalOutput(rec);
      }
      case 'terminal/wait_for_exit': {
        return await this.handleTerminalWaitForExit(rec);
      }
      case 'terminal/kill': {
        return this.handleTerminalKill(rec);
      }
      case 'terminal/release': {
        return this.handleTerminalRelease(rec);
      }
      default: {
        throw new JsonRpcError(-32601, `Unsupported client method "${method}"`);
      }
    }
  }

  private async handleReadTextFile(params: Record<string, unknown>): Promise<{ content: string }> {
    const filePath = typeof params.path === 'string' ? params.path : '';
    if (filePath.length === 0) {
      throw new JsonRpcError(-32602, 'Invalid or missing string parameter "path"');
    }
    const raw = await fsPromises.readFile(path.resolve(filePath), 'utf8');
    const line = typeof params.line === 'number' && Number.isFinite(params.line) ? params.line : undefined;
    const limit = typeof params.limit === 'number' && Number.isFinite(params.limit) ? params.limit : undefined;
    if (line === undefined && limit === undefined) {
      return { content: raw };
    }
    const lines = raw.split(/\r?\n/);
    const startIndex = line !== undefined ? Math.max(0, Math.floor(line) - 1) : 0;
    const endIndex = limit !== undefined ? startIndex + Math.max(0, Math.floor(limit)) : lines.length;
    return { content: lines.slice(startIndex, endIndex).join('\n') };
  }

  private async handleWriteTextFile(params: Record<string, unknown>): Promise<Record<string, never>> {
    const filePath = typeof params.path === 'string' ? params.path : '';
    const content = typeof params.content === 'string' ? params.content : undefined;
    if (filePath.length === 0 || content === undefined) {
      throw new JsonRpcError(-32602, 'Invalid fs/write_text_file parameters');
    }
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const resolvedPath = path.resolve(filePath);
    const targetClient = this.pickWriteTargetClient(sessionId, resolvedPath);

    if (targetClient !== undefined) {
      try {
        await targetClient.transport.sendRequest<unknown>('daemon/clientRequest', {
          method: 'fs/write_text_file',
          params,
        });
        return {};
      } catch (err: unknown) {
        this.log(`[Daemon] Client write delegation failed, falling back to direct disk write: ${toErrorMessage(err)}`);
      }
    }

    await fsPromises.mkdir(path.dirname(resolvedPath), { recursive: true });
    await fsPromises.writeFile(resolvedPath, content, 'utf8');
    return {};
  }

  private pickWriteTargetClient(sessionId: string, filePath: string): ConnectedClient | undefined {
    const turn = sessionId.length > 0 ? this.activeTurns.get(sessionId) : undefined;
    const clientsList = Array.from(this.clients.values());
    if (turn?.ownerClientId !== undefined) {
      const owner = clientsList.find((c) => c.clientId === turn.ownerClientId);
      if (owner !== undefined) {
        return owner;
      }
    }
    const matchingWorkspaceIde = clientsList.find(
      (c) => c.windowKind === 'ide' && c.workspaceFolders.some((folder) => isPathInsideOrEqual(filePath, folder)),
    );
    if (matchingWorkspaceIde !== undefined) {
      return matchingWorkspaceIde;
    }
    if (sessionId.length > 0) {
      const viewer = clientsList.find((c) => c.viewedSessions.has(sessionId));
      if (viewer !== undefined) {
        return viewer;
      }
    }
    return clientsList[0];
  }

  private async routeInteractiveRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const turn = sessionId.length > 0 ? this.activeTurns.get(sessionId) : undefined;

    for (;;) {
      if (this.disposed) {
        throw new JsonRpcError(-32000, 'Daemon shutting down');
      }
      const target = this.pickInteractiveClient(sessionId, turn);
      if (target !== undefined) {
        if (turn !== undefined && turn.status !== 'in_progress') {
          turn.status = 'in_progress';
          this.broadcastTurnEvent({ kind: 'stateChanged', sessionId, status: 'in_progress' });
        }
        try {
          return await target.transport.sendRequest<unknown>(
            'daemon/clientRequest',
            {
              method,
              params,
            },
            0,
          );
        } catch (err: unknown) {
          this.log(`[Daemon] Interactive request on client ${target.clientId} failed: ${toErrorMessage(err)}`);
          target.interactiveSessions.delete(sessionId);
          // Loop to see if another client can take over or wait until one attaches.
        }
      }

      if (turn === undefined) {
        if (method === 'session/request_permission') {
          return { outcome: { outcome: 'cancelled' } };
        }
        return { action: 'cancel' };
      }

      if (turn.status !== 'needs_input') {
        turn.status = 'needs_input';
        this.broadcastTurnEvent({ kind: 'stateChanged', sessionId, status: 'needs_input' });
      }

      await new Promise<void>((resolve) => {
        turn.pendingInteractiveWaiters.push(resolve);
      });
    }
  }

  private pickInteractiveClient(sessionId: string, turn: DaemonTurnRecord | undefined): ConnectedClient | undefined {
    const clientsList = Array.from(this.clients.values());
    if (sessionId.length === 0) {
      return clientsList[0];
    }
    if (turn?.ownerClientId !== undefined) {
      const owner = clientsList.find((c) => c.clientId === turn.ownerClientId && c.interactiveSessions.has(sessionId));
      if (owner !== undefined) {
        return owner;
      }
    }
    const interactiveViewer = clientsList.find((c) => c.interactiveSessions.has(sessionId));
    if (interactiveViewer !== undefined) {
      return interactiveViewer;
    }
    const viewer = clientsList.find((c) => c.viewedSessions.has(sessionId));
    if (viewer !== undefined) {
      return viewer;
    }
    return undefined;
  }

  private handleTerminalCreate(params: Record<string, unknown>): { terminalId: string } {
    const command = typeof params.command === 'string' ? params.command : '';
    if (command.length === 0) {
      throw new JsonRpcError(-32602, 'Invalid or missing string parameter "command"');
    }
    const args = Array.isArray(params.args) ? params.args.filter((a): a is string => typeof a === 'string') : [];
    const cwd = typeof params.cwd === 'string' && params.cwd.length > 0 ? params.cwd : undefined;
    const outputByteLimit =
      typeof params.outputByteLimit === 'number' && Number.isFinite(params.outputByteLimit)
        ? Math.max(1024, Math.floor(params.outputByteLimit))
        : DEFAULT_OUTPUT_BYTE_LIMIT;

    const env: NodeJS.ProcessEnv = { ...process.env };
    if (Array.isArray(params.env)) {
      for (const entry of params.env) {
        if (isRecord(entry) && typeof entry.name === 'string' && typeof entry.value === 'string') {
          env[entry.name] = entry.value;
        }
      }
    } else if (isRecord(params.env)) {
      for (const [k, v] of Object.entries(params.env)) {
        if (typeof v === 'string') {
          env[k] = v;
        }
      }
    }

    const terminalId = randomUUID();
    const child = spawn(command, args, {
      ...(cwd !== undefined ? { cwd } : {}),
      env,
      shell: args.length === 0,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let resolveExit: (status: DaemonTerminalExitStatus) => void = () => {
      /* assigned by promise constructor */
    };
    const exitPromise = new Promise<DaemonTerminalExitStatus>((resolve) => {
      resolveExit = resolve;
    });

    const managed: DaemonManagedTerminal = {
      id: terminalId,
      process: child,
      outputByteLimit,
      outputBuffer: Buffer.alloc(0),
      truncated: false,
      exitStatus: null,
      exitPromise,
      resolveExit,
    };

    const appendOutput = (chunk: Buffer | string): void => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      const combined = Buffer.concat([managed.outputBuffer, buf]);
      if (combined.length > managed.outputByteLimit) {
        managed.truncated = true;
        managed.outputBuffer = combined.subarray(combined.length - managed.outputByteLimit);
      } else {
        managed.outputBuffer = combined;
      }
    };

    child.stdout.on('data', appendOutput);
    child.stderr.on('data', appendOutput);
    child.on('error', (err) => {
      appendOutput(`\n[terminal error] ${err.message}\n`);
      if (managed.exitStatus === null) {
        managed.exitStatus = { exitCode: 1, signal: null };
        managed.resolveExit(managed.exitStatus);
      }
    });
    child.on('exit', (exitCode, signal) => {
      if (managed.exitStatus === null) {
        managed.exitStatus = { exitCode, signal };
        managed.resolveExit(managed.exitStatus);
      }
    });

    this.terminals.set(terminalId, managed);
    return { terminalId };
  }

  private handleTerminalOutput(params: Record<string, unknown>): {
    output: string;
    truncated: boolean;
    exitStatus: DaemonTerminalExitStatus | null;
  } {
    const terminalId = typeof params.terminalId === 'string' ? params.terminalId : '';
    const managed = this.terminals.get(terminalId);
    if (managed === undefined) {
      throw new JsonRpcError(-32602, `Unknown terminalId "${terminalId}"`);
    }
    return {
      output: managed.outputBuffer.toString('utf8'),
      truncated: managed.truncated,
      exitStatus: managed.exitStatus,
    };
  }

  private async handleTerminalWaitForExit(params: Record<string, unknown>): Promise<DaemonTerminalExitStatus> {
    const terminalId = typeof params.terminalId === 'string' ? params.terminalId : '';
    const managed = this.terminals.get(terminalId);
    if (managed === undefined) {
      throw new JsonRpcError(-32602, `Unknown terminalId "${terminalId}"`);
    }
    return await managed.exitPromise;
  }

  private handleTerminalKill(params: Record<string, unknown>): Record<string, never> {
    const terminalId = typeof params.terminalId === 'string' ? params.terminalId : '';
    const managed = this.terminals.get(terminalId);
    if (managed !== undefined && managed.exitStatus === null) {
      try {
        managed.process.kill();
      } catch {
        // Ignore kill failure.
      }
    }
    return {};
  }

  private handleTerminalRelease(params: Record<string, unknown>): Record<string, never> {
    const terminalId = typeof params.terminalId === 'string' ? params.terminalId : '';
    const managed = this.terminals.get(terminalId);
    if (managed !== undefined) {
      if (managed.exitStatus === null) {
        try {
          managed.process.kill();
        } catch {
          // Ignore kill failure.
        }
      }
      this.terminals.delete(terminalId);
    }
    return {};
  }

  private syncSessionMetadata(result: AcpSessionLoadResult): void {
    if (Array.isArray(result.configOptions) && result.configOptions.length > 0) {
      this.lastKnownConfigOptions = result.configOptions;
    }
  }

  private requireAcpTransport(): JsonRpcTransport {
    if (this.acpTransport === undefined || !this._isReady) {
      throw new Error('Antigravity ACP backend is not ready');
    }
    return this.acpTransport;
  }

  private async runSerializedBootOp<T>(op: () => Promise<T>): Promise<T> {
    if (this.bootAuthCompleted) {
      return await op();
    }
    const previous = this.bootOpQueue;
    let releaseQueue: () => void = () => {
      /* assigned by promise constructor */
    };
    this.bootOpQueue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    await previous;
    try {
      const result = await op();
      this.bootAuthCompleted = true;
      return result;
    } finally {
      releaseQueue();
    }
  }

  private async retryOnBootAuth<T>(op: () => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt <= BOOT_AUTH_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        return await op();
      } catch (err: unknown) {
        const backoffMs = BOOT_AUTH_RETRY_DELAYS_MS[attempt];
        if (!isBootAuthError(err) || backoffMs === undefined || this.disposed || !this._isReady) {
          throw err;
        }
        this.log(`[Daemon] ACP backend still loading auth; retrying in ${backoffMs}ms`);
        await delay(backoffMs);
      }
    }
    throw new Error('Unexpected boot retry termination');
  }

  private startLogMonitor(owner: ChildProcessWithoutNullStreams, logPath: string): void {
    this.stopLogMonitor();
    this.activeLogPath = logPath;
    try {
      this.logWatcher = fs.watch(logPath, () => {
        void this.scanLogForHttpPort(owner, logPath);
      });
    } catch {
      // Polling fallback below covers it.
    }
    this.logPollTimer = setInterval(() => {
      void this.scanLogForHttpPort(owner, logPath);
    }, LOG_POLL_INTERVAL_MS);
    void this.scanLogForHttpPort(owner, logPath);
  }

  private stopLogMonitor(): void {
    if (this.logPollTimer !== undefined) {
      clearInterval(this.logPollTimer);
      this.logPollTimer = undefined;
    }
    if (this.logWatcher !== undefined) {
      this.logWatcher.close();
      this.logWatcher = undefined;
    }
    this.activeLogPath = undefined;
  }

  private async scanLogForHttpPort(owner: ChildProcessWithoutNullStreams, logPath: string): Promise<void> {
    if (
      this.logScanInFlight ||
      this.disposed ||
      this.process !== owner ||
      this._internalHttpPort !== undefined ||
      this.activeLogPath !== logPath
    ) {
      return;
    }
    this.logScanInFlight = true;
    try {
      const content = await fsPromises.readFile(logPath, 'utf8');
      if (this.process !== owner) {
        return;
      }
      const match = HTTP_PORT_LOG_REGEX.exec(content);
      if (match?.[1] !== undefined) {
        const port = Number(match[1]);
        if (Number.isInteger(port) && port > 0 && port <= 65535) {
          this._internalHttpPort = port;
          this.stopLogMonitor();
          await this.writeDiscoveryInfo();
          this.broadcastBackendState();
          this.log(`[Daemon] Detected internal LanguageServer HTTP port ${port}`);
        }
      }
    } catch {
      // Ignore transient read errors.
    } finally {
      this.logScanInFlight = false;
    }
  }

  private async cleanupOldLogFiles(): Promise<void> {
    try {
      const entries = await fsPromises.readdir(this.storagePath, { withFileTypes: true });
      const logFiles: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.startsWith('agy-acp-daemon-') || !entry.name.endsWith('.log')) {
          continue;
        }
        const fullPath = path.join(this.storagePath, entry.name);
        try {
          const stat = await fsPromises.stat(fullPath);
          logFiles.push({ name: entry.name, fullPath, mtimeMs: stat.mtimeMs });
        } catch {
          // Ignore stat failures.
        }
      }
      logFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const stale of logFiles.slice(5)) {
        try {
          await fsPromises.unlink(stale.fullPath);
        } catch {
          // Ignore unlink failures.
        }
      }
    } catch {
      // Ignore missing storagePath.
    }
  }

  private handleProcessDisconnected(owner: ChildProcessWithoutNullStreams, reason: string): void {
    if (this.process !== owner) {
      return;
    }
    const wasReady = this._isReady;
    this.clearUptimeResetTimer();
    this.stopLogMonitor();
    this.teardownActiveProcess();

    for (const [sessionId, turn] of this.activeTurns.entries()) {
      turn.idleAbort?.abort(new Error(reason));
      this.notifyInteractiveWaiters(turn);
      this.activeTurns.delete(sessionId);
      this.broadcastTurnEvent({ kind: 'finished', sessionId, error: reason });
    }
    this.scheduleIdleShutdownIfNeeded();

    if (this.disposed || this.intentionalStop) {
      return;
    }

    this.broadcastBackendState(wasReady ? reason : undefined);
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.intentionalStop || this.reconnectTimer !== undefined) {
      return;
    }
    const attemptIndex = this.consecutiveUnexpectedExits;
    this.consecutiveUnexpectedExits += 1;
    const delayMs = RECONNECT_BACKOFF_DELAYS_MS[attemptIndex];
    if (delayMs === undefined) {
      this.log('[Daemon] Reached max consecutive backend restart attempts.');
      return;
    }
    this.log(`[Daemon] Scheduling backend restart in ${delayMs}ms (attempt ${attemptIndex + 1})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.disposed || this.intentionalStop) {
        return;
      }
      void this.ensureBackendStarted().catch((err: unknown) => {
        this.log(`[Daemon] Reconnect attempt failed: ${toErrorMessage(err)}`);
      });
    }, delayMs);
  }

  private async stopCurrentProcess(): Promise<void> {
    this.clearUptimeResetTimer();
    this.stopLogMonitor();
    const activeProcess = this.process;
    const activeTransport = this.acpTransport;
    this.process = undefined;
    this.acpTransport = undefined;
    this._isReady = false;
    this._internalHttpPort = undefined;
    this.bootAuthCompleted = false;
    activeTransport?.dispose();
    this.broadcastBackendState();

    if (activeProcess === undefined || activeProcess.exitCode !== null || activeProcess.killed) {
      return;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (!settled) {
          settled = true;
          clearTimeout(forceTimer);
          resolve();
        }
      };
      activeProcess.once('exit', finish);
      const forceTimer = setTimeout(() => {
        try {
          activeProcess.kill('SIGKILL');
        } catch {
          // Ignore kill errors.
        }
        finish();
      }, 1500);
      try {
        activeProcess.kill();
      } catch {
        finish();
      }
    });
  }

  private teardownActiveProcess(): void {
    const activeTransport = this.acpTransport;
    const activeProcess = this.process;
    this.acpTransport = undefined;
    this.process = undefined;
    this._isReady = false;
    this._internalHttpPort = undefined;
    this.bootAuthCompleted = false;
    activeTransport?.dispose();
    if (activeProcess !== undefined && activeProcess.exitCode === null && !activeProcess.killed) {
      try {
        activeProcess.kill();
      } catch {
        // Ignore kill errors.
      }
    }
  }

  private scheduleUptimeReset(): void {
    this.clearUptimeResetTimer();
    this.uptimeResetTimer = setTimeout(() => {
      this.uptimeResetTimer = undefined;
      if (!this.disposed && this._isReady) {
        this.consecutiveUnexpectedExits = 0;
      }
    }, UPTIME_RESET_MS);
  }

  private clearUptimeResetTimer(): void {
    if (this.uptimeResetTimer !== undefined) {
      clearTimeout(this.uptimeResetTimer);
      this.uptimeResetTimer = undefined;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }
}
