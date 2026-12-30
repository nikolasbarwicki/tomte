import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";

import { createEgressProxy, isBlockedAddress, type EgressProxy } from "./egress-proxy.ts";

/** Hostnames the fake DNS knows; every allowed address is dialed to the local test origin, recording what was dialed. */
const dns: Record<string, string[]> = {
  "public.test": ["93.184.216.34"],
  "lan.test": ["192.168.1.20"],
  "rebind.test": ["127.0.0.1"],
  "mixed.test": ["93.184.216.34", "10.0.0.1", "127.0.0.1"],
};
const dialed: string[] = [];
let origin: Server;
let originPort: number;
let proxy: EgressProxy;

beforeAll(async () => {
  origin = createServer((req, res) => {
    if (req.url === "/redirect-to-loopback")
      return void res.writeHead(302, { location: "http://127.0.0.1:1/" }).end();
    if (req.url === "/redirect-to-metadata")
      return void res
        .writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" })
        .end();
    res.end(`origin saw host ${req.headers.host}`);
  });
  await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
  originPort = (origin.address() as AddressInfo).port;
  proxy = createEgressProxy({
    resolve: async (host) => dns[host] ?? Promise.reject(new Error("NXDOMAIN")),
    dial: (address) => {
      dialed.push(address);
      return connect({ host: "127.0.0.1", port: originPort });
    },
  });
  await proxy.start();
});

afterAll(async () => {
  await proxy.stop();
  origin.close();
});

describe("addresses", () => {
  test.each([
    "127.0.0.1",
    "127.8.9.10",
    "::1",
    "::",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "169.254.169.254",
    "169.254.0.1",
    "fe80::1",
    "febf::1",
    "0.0.0.0",
    "0.1.2.3",
    "::ffff:169.254.169.254",
    "64:ff9b::7f00:1",
    "fd00:ec2::254",
    "not-an-ip",
  ])("%s is blocked", (a) => {
    expect(isBlockedAddress(a)).toBe(true);
  });

  test.each([
    "93.184.216.34",
    "192.168.1.20",
    "10.0.0.1",
    "172.16.5.5",
    "2606:2800:220:1:248:1893:25c8:1946",
    "fd12:3456::1",
    "::ffff:192.168.1.1",
    "fec0::1",
  ])("%s is allowed", (a) => {
    expect(isBlockedAddress(a)).toBe(false);
  });
});
