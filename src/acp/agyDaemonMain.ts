import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AgyDaemonServer } from './agyDaemonServer.js';

function getArgValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index >= 0 && index + 1 < args.length) {
    return args[index + 1];
  }
  return undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cliPath = getArgValue(args, '--cli-path') ?? process.env.AGY_DAEMON_CLI_PATH ?? 'agy';
  const appDataDir = getArgValue(args, '--app-data-dir') ?? process.env.AGY_DAEMON_APP_DATA_DIR ?? 'antigravity';
  const mainAgent = getArgValue(args, '--main-agent') ?? process.env.AGY_DAEMON_MAIN_AGENT ?? '';
  const storagePath =
    getArgValue(args, '--storage-path') ??
    process.env.AGY_DAEMON_STORAGE_PATH ??
    path.join(os.homedir(), '.gemini', appDataDir, 'daemon', 'logs');
  const pipePath = getArgValue(args, '--pipe-path') ?? process.env.AGY_DAEMON_PIPE_PATH;
  const idleRaw = getArgValue(args, '--idle-timeout-ms') ?? process.env.AGY_DAEMON_IDLE_TIMEOUT_MS;
  const idleShutdownMs = idleRaw !== undefined && /^\d+$/.test(idleRaw) ? Number(idleRaw) : undefined;

  fs.mkdirSync(storagePath, { recursive: true });
  const daemonLogPath = path.join(storagePath, `harness-daemon-${process.pid}.log`);
  const logStream = fs.createWriteStream(daemonLogPath, { flags: 'a' });
  const log = (message: string): void => {
    logStream.write(`[${new Date().toISOString()}] ${message}\n`);
  };

  const proxy = process.env.AGY_DAEMON_PROXY ?? '';
  delete process.env.AGY_DAEMON_PROXY;
  const server = new AgyDaemonServer({
    cliPath,
    appDataDir,
    mainAgent,
    proxy,
    storagePath,
    ...(pipePath !== undefined && pipePath.length > 0 ? { pipePath } : {}),
    ...(idleShutdownMs !== undefined ? { idleShutdownMs } : {}),
    log,
    onShutdown: (): void => {
      logStream.end();
    },
  });

  const handleSignal = (): void => {
    void server.shutdown().finally(() => {
      process.exit(0);
    });
  };
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

  await server.start();
  log(`[Daemon] Listening on ${server.getPipePath()} (pid=${process.pid})`);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
  process.stderr.write(`[AgyDaemonMain] Fatal error: ${message}\n`);
  process.exit(1);
});
