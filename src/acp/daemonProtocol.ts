import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AcpConfigOption, AcpSessionUpdate } from './acpTypes.js';

export const DAEMON_PROTOCOL_VERSION = 2;
export const ACP_GOOGLE_OAUTH_METHOD = 'oauth-personal';
export const ACP_OAUTH_TIMEOUT_MS: number = 5 * 60_000;

export interface DaemonSlashCommand {
  name: string;
  description?: string | undefined;
  argumentHint?: string | undefined;
  source: 'acp' | 'ls';
}

export interface DaemonDiscoveryInfo {
  readonly protocolVersion: number;
  readonly pid: number;
  readonly pipePath: string;
  readonly appDataDir: string;
  readonly cliPath: string;
  readonly mainAgent: string;
  readonly internalHttpPort?: number | undefined;
  readonly csrfToken: string;
  readonly startedAt: number;
}

export interface DaemonClientHello {
  readonly clientId: string;
  readonly windowKind: 'agents' | 'ide';
  readonly workspaceFolders: readonly string[];
}

export interface DaemonActiveTurnInfo {
  readonly sessionId: string;
  readonly userPrompt: string;
  readonly cwd?: string | undefined;
  readonly model?: string | undefined;
  readonly thoughtLevel?: string | undefined;
  readonly mode?: string | undefined;
  readonly title?: string | undefined;
  readonly status: 'in_progress' | 'needs_input';
  readonly startedAt: number;
  readonly ownerClientId?: string | undefined;
}

export interface DaemonActiveTurnSnapshot extends DaemonActiveTurnInfo {
  readonly updates: readonly AcpSessionUpdate[];
}

export interface DaemonHelloResult {
  readonly protocolVersion: number;
  readonly ready: boolean;
  readonly internalHttpPort?: number | undefined;
  readonly csrfToken: string;
  readonly lastKnownConfigOptions: readonly AcpConfigOption[];
  readonly activeTurns: readonly DaemonActiveTurnInfo[];
  readonly availableCommands: readonly DaemonSlashCommand[];
}

export type DaemonTurnEvent =
  | {
      readonly kind: 'started';
      readonly turn: DaemonActiveTurnInfo;
    }
  | {
      readonly kind: 'stateChanged';
      readonly sessionId: string;
      readonly status: 'in_progress' | 'needs_input';
    }
  | {
      readonly kind: 'finished';
      readonly sessionId: string;
      readonly stopReason?: string | undefined;
      readonly error?: string | undefined;
    };

export interface DaemonBackendStateNotification {
  readonly ready: boolean;
  readonly internalHttpPort?: number | undefined;
  readonly csrfToken: string;
  readonly error?: string | undefined;
}

export interface DaemonAvailableCommandsNotification {
  readonly sessionId?: string | undefined;
  readonly commands: readonly DaemonSlashCommand[];
}

export interface DaemonPromptMetadata {
  readonly userPrompt?: string | undefined;
  readonly cwd?: string | undefined;
  readonly model?: string | undefined;
  readonly thoughtLevel?: string | undefined;
  readonly mode?: string | undefined;
  readonly title?: string | undefined;
}

export function getDaemonDir(appDataDir: string, homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.gemini', appDataDir, 'daemon');
}

export function getDaemonInfoPath(appDataDir: string, homeDir: string = os.homedir()): string {
  return path.join(getDaemonDir(appDataDir, homeDir), `harness_daemon_v${DAEMON_PROTOCOL_VERSION}.json`);
}

export function getDaemonLockPath(appDataDir: string, homeDir: string = os.homedir()): string {
  return path.join(getDaemonDir(appDataDir, homeDir), `harness_daemon_v${DAEMON_PROTOCOL_VERSION}.lock`);
}

export function getDaemonPipePath(
  appDataDir: string,
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  const safeAppData = appDataDir.replace(/[^a-zA-Z0-9_-]/g, '_') || 'antigravity';
  if (platform === 'win32') {
    const hash = createHash('sha256').update(`${homeDir}:${appDataDir}`).digest('hex').slice(0, 12);
    return `\\\\.\\pipe\\agy-harness-v${DAEMON_PROTOCOL_VERSION}-${safeAppData}-${hash}`;
  }
  return path.join(getDaemonDir(appDataDir, homeDir), `harness_daemon_v${DAEMON_PROTOCOL_VERSION}.sock`);
}
