import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** Bind `server` to an ephemeral localhost port and resolve that port. */
export async function listenOnRandomPort(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return (server.address() as AddressInfo).port;
}

/** Close a server and resolve once it has fully stopped. */
export function closeServer(server: Server): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

/** Reserve and immediately release an ephemeral local port. */
export async function freePort(): Promise<number> {
  const server = createServer();
  const port = await listenOnRandomPort(server);
  await closeServer(server);
  return port;
}
