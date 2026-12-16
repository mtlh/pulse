import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startServer, waitForUrl } from '../src/server.js';

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
  return port;
}

const workspaces: string[] = [];
const servers: { stop(): Promise<void> }[] = [];

async function workspace(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pulse-server-test-'));
  workspaces.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()));
  await Promise.all(workspaces.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('waitForUrl', () => {
  it('resolves once an existing server answers 2xx', async () => {
    const port = await freePort();
    const httpServer = createServer((_request, response) => {
      response.writeHead(200);
      response.end('ok');
    });
    await new Promise<void>((resolve) => {
      httpServer.listen(port, '127.0.0.1', () => {
        resolve();
      });
    });
    try {
      await expect(waitForUrl(`http://127.0.0.1:${port}/`, { timeoutMs: 5_000 })).resolves.toBeUndefined();
    } finally {
      await new Promise<void>((resolve, reject) => {
        httpServer.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }
  });

  it('rejects with a clear diagnosis when nothing responds before the timeout', async () => {
    const port = await freePort();
    await expect(waitForUrl(`http://127.0.0.1:${port}/`, { timeoutMs: 300 })).rejects.toThrow(
      /Timed out after 300ms waiting for .*127\.0\.0\.1/,
    );
  });
});

describe('startServer', () => {
  it('starts a command, waits for its URL, and stops the whole tree on stop()', async () => {
    const dir = await workspace();
    const port = await freePort();
    await writeFile(
      path.join(dir, 'ready.mjs'),
      `import { createServer } from 'node:http';
const port = Number(process.argv[2]);
const server = createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end('{"ok":true}');
});
server.listen(port, '127.0.0.1');
`,
      'utf8',
    );

    const started = await startServer(`node ready.mjs ${port}`, `http://127.0.0.1:${port}/ready`, {
      cwd: dir,
      timeoutMs: 20_000,
    });
    servers.push(started);
    const response = await fetch(`http://127.0.0.1:${port}/ready`);
    expect(response.status).toBe(200);
    await response.body?.cancel();

    await started.stop();
    await expect(
      fetch(`http://127.0.0.1:${port}/ready`, { signal: AbortSignal.timeout(1_000) }),
    ).rejects.toThrow();
  });

  it('fails fast with the exit code and captured output when the command exits early', async () => {
    const dir = await workspace();
    const port = await freePort();
    await writeFile(
      path.join(dir, 'fail.mjs'),
      `console.error('boom from start command');
process.exit(3);
`,
      'utf8',
    );

    await expect(
      startServer(`node fail.mjs`, `http://127.0.0.1:${port}/`, { cwd: dir, timeoutMs: 10_000 }),
    ).rejects.toThrow(/start command exited with code 3.*boom from start command/s);
  });

  it('times out, kills the child and reports how to diagnose it', async () => {
    const dir = await workspace();
    const port = await freePort();
    await writeFile(path.join(dir, 'hang.mjs'), 'setInterval(() => {}, 1000);\n', 'utf8');

    await expect(
      startServer('node hang.mjs', `http://127.0.0.1:${port}/`, { cwd: dir, timeoutMs: 600 }),
    ).rejects.toThrow(/Timed out after 600ms waiting for .*127\.0\.0\.1.*start command: node hang\.mjs/s);
  });
});
