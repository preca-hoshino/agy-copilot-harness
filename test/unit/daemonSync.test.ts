import * as fsPromises from 'node:fs/promises';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgyDaemonServer } from '../../src/acp/agyDaemonServer.js';
import type {
  DaemonActiveTurnInfo,
  DaemonActiveTurnSnapshot,
  DaemonHelloResult,
  DaemonTurnEvent,
} from '../../src/acp/daemonProtocol.js';
import { JsonRpcTransport } from '../../src/acp/jsonRpcTransport.js';

function createTempDir(): Promise<string> {
  return fsPromises.mkdtemp(path.join(os.tmpdir(), 'agy-daemon-test-'));
}

async function connectPipe(pipePath: string): Promise<net.Socket> {
  return await new Promise<net.Socket>((resolve, reject) => {
    const socket = net.createConnection(pipePath, () => {
      socket.removeListener('error', reject);
      resolve(socket);
    });
    socket.once('error', reject);
  });
}

async function delay(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

describe('AgyDaemonServer multi-client & background persistence', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn !== undefined) {
        await fn();
      }
    }
  });

  it('keeps agy running when initiating client disconnects and syncs active turn to another client', async () => {
    vi.stubEnv('HTTP_PROXY', 'http://inherited.invalid:8080');
    vi.stubEnv('HTTPS_PROXY', 'http://inherited.invalid:8443');
    vi.stubEnv('NO_PROXY', 'internal.example');
    vi.stubEnv('ALL_PROXY', 'http://stale.invalid:7890');
    vi.stubEnv('grpc_proxy', 'http://stale.invalid:8888');
    vi.stubEnv('no_grpc_proxy', 'grpc.internal.example');
    const tmpRoot = await createTempDir();
    cleanups.push(async () => {
      await fsPromises.rm(tmpRoot, { recursive: true, force: true, maxRetries: 4 });
    });

    // Start a tiny local HTTP server to simulate LanguageServerService WaitForConversationFullyIdle
    const httpServer = http.createServer((req, res) => {
      if (req.url === '/exa.language_server_pb.LanguageServerService/WaitForConversationFullyIdle') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', resolve);
    });
    const addr = httpServer.address();
    const httpPort = typeof addr === 'object' && addr !== null ? addr.port : 0;
    cleanups.push(async () => {
      await new Promise<void>((resolve) => {
        httpServer.close(() => {
          resolve();
        });
      });
    });

    // Create a mock agy CLI script (Node.js) that speaks ACP JSON-RPC over stdio
    const mockCliScript = path.join(tmpRoot, 'mock-agy.cjs');
    const mockCliWrapper = process.platform === 'win32' ? path.join(tmpRoot, 'mock-agy.cmd') : path.join(tmpRoot, 'mock-agy.sh');
    const targetWritePath = path.join(tmpRoot, 'background-output.txt');
    const proxyEnvPath = path.join(tmpRoot, 'proxy-env.json');
    const initialProxy = 'http://127.0.0.1:7890';

    await fsPromises.writeFile(
      mockCliScript,
      `
const fs = require('node:fs');
const readline = require('node:readline');
fs.writeFileSync(${JSON.stringify(proxyEnvPath)}, JSON.stringify({
  http: process.env.HTTP_PROXY ?? null,
  https: process.env.HTTPS_PROXY ?? null,
  all: process.env.ALL_PROXY ?? null,
  grpc: process.env.grpc_proxy ?? null,
  noProxy: process.env.NO_PROXY ?? '',
  noGrpcProxy: process.env.no_grpc_proxy ?? '',
}));
const args = process.argv.slice(2);
const logIdx = args.indexOf('--log-file');
const logPath = logIdx >= 0 ? args[logIdx + 1] : null;
if (logPath) {
  fs.writeFileSync(logPath, 'Language server listening on random port at ${httpPort} for HTTP\\n', 'utf8');
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentInfo: { name: 'mock-agy', version: '1.0' } } });
    return;
  }
  if (req.method === 'authenticate') {
    if (req.params.methodId !== 'oauth-personal' || process.env.HTTPS_PROXY !== ${JSON.stringify(initialProxy)}) {
      send({ jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Unexpected OAuth method or proxy' } });
      return;
    }
    send({ jsonrpc: '2.0', id: req.id, result: {} });
    return;
  }
  if (req.method === 'session/prompt') {
    const sessionId = req.params.sessionId;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Part 1 ' } }
      }
    });
    setTimeout(() => {
      // Send a write_text_file request after client 1 has disconnected to test daemon disk fallback
      send({
        jsonrpc: '2.0',
        id: 'write-1',
        method: 'fs/write_text_file',
        params: { sessionId, path: ${JSON.stringify(targetWritePath)}, content: 'written-in-background' }
      });
    }, 150);
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Part 2' } }
        }
      });
      send({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
    }, 300);
    return;
  }
  if (req.id !== undefined && req.method) {
    send({ jsonrpc: '2.0', id: req.id, result: {} });
  }
});
`,
      'utf8',
    );

    if (process.platform === 'win32') {
      await fsPromises.writeFile(mockCliWrapper, `@echo off\r\n"${process.execPath}" "${mockCliScript}" %*\r\n`, 'utf8');
    } else {
      await fsPromises.writeFile(mockCliWrapper, `#!/bin/sh\nexec "${process.execPath}" "${mockCliScript}" "$@"\n`, 'utf8');
      await fsPromises.chmod(mockCliWrapper, 0o755);
    }

    const pipePath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\agy-test-${Date.now()}-${Math.random().toString(16).slice(2)}`
        : path.join(tmpRoot, 'test.sock');

    const daemon = new AgyDaemonServer({
      cliPath: mockCliWrapper,
      appDataDir: 'antigravity-test',
      storagePath: path.join(tmpRoot, 'logs'),
      homeDir: tmpRoot,
      proxy: initialProxy,
      pipePath,
      idleShutdownMs: 0,
      log: () => {},
    });
    cleanups.push(async () => {
      await daemon.shutdown();
    });

    await daemon.start();

    // Connect Client 1 (Agents window)
    const sock1 = await connectPipe(pipePath);
    const t1 = new JsonRpcTransport(sock1, sock1, { requestTimeoutMs: 10_000 });
    cleanups.push(async () => {
      t1.dispose();
      sock1.destroy();
    });
    const hello1 = await t1.sendRequest<DaemonHelloResult>('daemon/hello', {
      clientId: 'agents-win',
      windowKind: 'agents',
      workspaceFolders: [],
    });
    expect(hello1.ready).toBe(true);
    expect(hello1.internalHttpPort).toBe(httpPort);

    // Connect Client 2 (IDE window)
    const sock2 = await connectPipe(pipePath);
    const client2Events: DaemonTurnEvent[] = [];
    const client2Updates: Array<{ sessionId: string; text: string }> = [];
    const t2 = new JsonRpcTransport(sock2, sock2, {
      requestTimeoutMs: 10_000,
      onNotification: (method, params) => {
        if (method === 'daemon/turnEvent') {
          client2Events.push(params as DaemonTurnEvent);
        } else if (method === 'session/update') {
          const rec = params as { sessionId: string; update: { sessionUpdate: string; content?: { text?: string } } };
          if (rec.update.sessionUpdate === 'agent_message_chunk' && rec.update.content?.text !== undefined) {
            client2Updates.push({ sessionId: rec.sessionId, text: rec.update.content.text });
          }
        }
      },
    });
    cleanups.push(async () => {
      t2.dispose();
      sock2.destroy();
    });
    await t2.sendRequest<DaemonHelloResult>('daemon/hello', {
      clientId: 'ide-win',
      windowKind: 'ide',
      workspaceFolders: [tmpRoot],
    });

    // Client 1 starts prompt
    const promptPromise = t1.sendRequest('session/prompt', {
      sessionId: 'sess-sync-1',
      prompt: [{ type: 'text', text: 'hello' }],
      metadata: { userPrompt: 'hello', cwd: tmpRoot, title: 'Sync Test' },
    });

    // Wait briefly for Part 1 to arrive
    await delay(80);

    // Client 2 queries active turns and snapshot
    const active = await t2.sendRequest<{ turns: DaemonActiveTurnInfo[] }>('daemon/getActiveTurns', {});
    expect(active.turns.length).toBe(1);
    expect(active.turns[0]?.sessionId).toBe('sess-sync-1');
    expect(active.turns[0]?.status).toBe('in_progress');

    const snap = await t2.sendRequest<{ snapshot: DaemonActiveTurnSnapshot | null }>('daemon/getActiveTurnSnapshot', {
      sessionId: 'sess-sync-1',
    });
    expect(snap.snapshot).not.toBeNull();
    expect(snap.snapshot?.updates.length).toBeGreaterThanOrEqual(1);

    // Now disconnect BOTH clients while turn is still running in the background!
    t1.dispose();
    sock1.destroy();
    t2.dispose();
    sock2.destroy();
    await promptPromise.catch(() => {});

    // Wait for background turn to finish writing file & completing
    await delay(400);

    const written = await fsPromises.readFile(targetWritePath, 'utf8');
    expect(written).toBe('written-in-background');

    // Reconnect Client 3 (new window after reload) and verify turn finished cleanly
    const sock3 = await connectPipe(pipePath);
    const t3 = new JsonRpcTransport(sock3, sock3, { requestTimeoutMs: 10_000 });
    cleanups.push(async () => {
      t3.dispose();
      sock3.destroy();
    });
    const hello3 = await t3.sendRequest<DaemonHelloResult>('daemon/hello', {
      clientId: 'ide-win-reloaded',
      windowKind: 'ide',
      workspaceFolders: [tmpRoot],
    });
    expect(hello3.activeTurns).toEqual([]);
    expect(client2Events.some((e) => e.kind === 'started')).toBe(true);
    expect(client2Updates.some((u) => u.text === 'Part 1 ')).toBe(true);

    const readProxyEnv = async (): Promise<unknown> => JSON.parse(await fsPromises.readFile(proxyEnvPath, 'utf8'));
    expect(await readProxyEnv()).toEqual({
      http: initialProxy,
      https: initialProxy,
      all: initialProxy,
      grpc: initialProxy,
      noProxy: expect.stringContaining('localhost,127.0.0.1,::1,[::1],internal.example'),
      noGrpcProxy: expect.stringContaining('localhost,127.0.0.1,::1,[::1],internal.example,grpc.internal.example'),
    });
    await expect(t3.sendRequest('authenticate', { methodId: 'oauth-personal' })).resolves.toEqual({});
    await expect(t3.sendRequest('authenticate', { methodId: 'terminal-login' })).rejects.toThrow(
      'Unsupported Antigravity authentication method',
    );

    const updatedProxy = 'http://127.0.0.1:8080';
    await expect(t3.sendRequest('daemon/restartBackend', { proxy: updatedProxy })).resolves.toMatchObject({
      proxyApplied: true,
      ready: true,
    });
    expect(await readProxyEnv()).toMatchObject({ http: updatedProxy, https: updatedProxy });

    await expect(t3.sendRequest('daemon/restartBackend', { proxy: 'socks5://127.0.0.1:1080' })).rejects.toThrow(
      'must be an HTTP or HTTPS proxy URL',
    );
    expect(await readProxyEnv()).toMatchObject({ http: updatedProxy, https: updatedProxy });

    await t3.sendRequest('daemon/restartBackend', { proxy: '' });
    expect(await readProxyEnv()).toMatchObject({
      http: process.env.HTTP_PROXY ?? null,
      https: process.env.HTTPS_PROXY ?? null,
    });
  });
});
