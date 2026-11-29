// A TCP proxy in front of the collector that a test can cut: every open connection (the live event stream included) is destroyed, the
// way a flaky network or a restarted reverse proxy ends them, while new connections are accepted again at once. Browser emulation of
// "offline" does not end a connection that is already open, so a test that needs the page's event stream to reconnect goes through this.

import net from "node:net";

export interface CuttableProxy {
  /** Origin the browser should use instead of the collector's. */
  origin: string;
  /** Destroys every connection that is open now. */
  cut(): void;
  close(): Promise<void>;
}

export async function startCuttableProxy(targetPort: number): Promise<CuttableProxy> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const upstream = net.connect(targetPort, "127.0.0.1");
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => socket.destroy());
    }
    client.pipe(upstream);
    upstream.pipe(client);
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    cut: () => {
      for (const socket of sockets) socket.destroy();
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
