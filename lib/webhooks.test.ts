import dgram from "dgram";
import dns from "dns/promises";
import http from "http";
import type { AddressInfo } from "net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { post, resolvePublic } from "./webhooks";

let server: http.Server | undefined;
afterEach(() => { server?.closeAllConnections(); server?.close(); });

/** Calls a local server; the real calls differ only in TLS and the port. */
async function call(ms: number, answer: http.RequestListener): Promise<number> {
  server = http.createServer(answer);
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return post(new URL("https://hooks.example.com/x"), "127.0.0.1", "{}", "sha256=0", AbortSignal.timeout(ms), { request: http.request as never, port });
}

describe("post", () => {
  it("returns the status, also while the body goes on", async () => {
    expect(await call(2000, (_req, res) => { res.writeHead(202); res.write("x"); })).toBe(202);
  });

  it("ends in time when the headers arrive a byte at a time", async () => {
    const started = Date.now();
    let timer: NodeJS.Timeout | undefined;
    await expect(call(300, (_req, res) => {
      res.socket!.write("HTTP/1.1 200 OK\r\nX-A: ");
      timer = setInterval(() => res.socket?.write("a"), 20);
    })).rejects.toThrow("timeout");
    clearInterval(timer);
    expect(Date.now() - started).toBeLessThan(1500);
  });
});

describe("resolvePublic", () => {
  it("ends in time when the name server says nothing", async () => {
    const silent = dgram.createSocket("udp4");
    await new Promise<void>((r) => silent.bind(0, "127.0.0.1", r));
    const resolve4 = dns.Resolver.prototype.resolve4 as (this: dns.Resolver, name: string) => Promise<string[]>;
    const spy = vi.spyOn(dns.Resolver.prototype, "resolve4").mockImplementation(function (this: dns.Resolver, name: string) {
      this.setServers([`127.0.0.1:${silent.address().port}`]);
      return resolve4.call(this, name);
    } as never);
    const started = Date.now();
    try {
      await expect(resolvePublic("hooks.example.com", AbortSignal.timeout(200))).rejects.toThrow("timeout");
      expect(Date.now() - started).toBeLessThan(1500);
    } finally {
      spy.mockRestore();
      silent.close();
    }
  });
});
