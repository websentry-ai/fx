#!/usr/bin/env node
import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { gzipSync } from "node:zlib";

const html = await readFile(new URL("../mcp-host.html", import.meta.url), "utf8");
const workerSource = html.match(/<script type="text\/plain" id="server-worker">([\s\S]*?)<\/script>/)?.[1];
assert.ok(workerSource, "MCP worker source is present");
// Chrome leaves Web Crypto out of a worker started from an opaque origin's blob: URL, so workers start from data: URLs.
assert.match(html, /const workerSource = `data:text\/javascript;charset=utf-8,\$\{encodeURIComponent\(/, "workers start from a data: URL");
assert.match(html, /worker-src data: blob:/, "the host CSP allows data: workers");

const context = vm.createContext({
  Blob,
  DecompressionStream,
  Map,
  Set,
  TextDecoder,
  TextEncoder,
  Uint8Array,
  URL,
  crypto: {},
  fetch,
  self: {},
});
vm.runInContext(workerSource, context);
const integrityMetadata = vm.runInContext("integrityMetadata", context);
const readBounded = vm.runInContext("readBounded", context);
const unpackTar = vm.runInContext("unpackTar", context);
const unpackTarball = vm.runInContext("unpackTarball", context);

const bytes = new TextEncoder().encode("trusted package");
const digest = Buffer.from(await webcrypto.subtle.digest("SHA-256", bytes)).toString("base64");
assert.equal(integrityMetadata(`sha256-${digest}`), `sha256-${digest}`);
assert.throws(() => integrityMetadata("md5-deadbeef"), /supported integrity/);

const bounded = new ReadableStream({
  start(controller) {
    controller.enqueue(Uint8Array.of(1, 2));
    controller.enqueue(Uint8Array.of(3));
    controller.close();
  },
});
assert.deepEqual([...await readBounded(bounded, 3, "fixture")], [1, 2, 3]);
const oversized = new ReadableStream({
  start(controller) {
    controller.enqueue(Uint8Array.of(1, 2, 3, 4));
  },
});
await assert.rejects(readBounded(oversized, 3, "fixture"), /exceeds 3 bytes/);

function tarEntry(name, contents = "x") {
  const body = new TextEncoder().encode(contents);
  const tar = new Uint8Array(512 + Math.ceil(body.length / 512) * 512 + 512);
  tar.set(new TextEncoder().encode(name), 0);
  tar.set(new TextEncoder().encode(body.length.toString(8).padStart(11, "0")), 124);
  tar[156] = "0".charCodeAt(0);
  tar.set(body, 512);
  return tar;
}

const writes = [];
const fs = {
  mkdirSync() {},
  writeFileSync(path, contents) {
    writes.push([path, new TextDecoder().decode(contents)]);
  },
};
unpackTar(tarEntry("package/bin/server.js", "ok"), fs, "/node_modules/server");
assert.deepEqual(writes, [["/node_modules/server/bin/server.js", "ok"]]);
writes.length = 0;
unpackTar(tarEntry("./package/./lib/dot.js", "dot"), fs, "/node_modules/server");
assert.deepEqual(writes, [["/node_modules/server/lib/dot.js", "dot"]], "tarballs with ./ entries unpack");
assert.throws(() => unpackTar(tarEntry("/etc/passwd", "no"), fs, "/node_modules/server"), /unsafe file path/);
assert.throws(
  () => unpackTar(tarEntry("package/../../secret", "no"), fs, "/node_modules/server"),
  /unsafe file path/,
);
const archive = gzipSync(tarEntry("package/bin/verified.js", "verified"));
const archiveDigest = Buffer.from(await webcrypto.subtle.digest("SHA-512", archive)).toString("base64");
await unpackTarball(
  `data:application/octet-stream;base64,${archive.toString("base64")}`,
  `sha512-${archiveDigest}`,
  fs,
  "/node_modules/verified",
);
assert.deepEqual(writes.at(-1), ["/node_modules/verified/bin/verified.js", "verified"]);
await assert.rejects(
  unpackTarball(
    `data:application/octet-stream;base64,${archive.toString("base64")}`,
    "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
    fs,
    "/node_modules/rejected",
  ),
  /fetch|integrity/i,
);

// MCP SDK v2 packages resolve with Node's conditions, so stdio gets the Node build.
const resolveExports = vm.runInContext("resolveExports", context);
const resolveImports = vm.runInContext("resolveImports", context);
const nodeConditions = vm.runInContext("NODE_CONDITIONS", context);
const isNodeResolved = vm.runInContext("isNodeResolved", context);
const splitSpecifier = vm.runInContext("splitSpecifier", context);
const pickVersion = vm.runInContext("pickVersion", context);
const importedNames = vm.runInContext("importedNames", context);
const sdkManifest = {
  name: "@modelcontextprotocol/server",
  exports: {
    ".": { import: { types: "./dist/index.d.mts", default: "./dist/index.mjs" }, require: "./dist/index.cjs" },
    "./stdio": { import: { types: "./dist/stdio.d.mts", default: "./dist/stdio.mjs" } },
    "./_shims": {
      node: { import: { default: "./dist/shimsNode.mjs" } },
      browser: { import: { default: "./dist/shimsBrowser.mjs" } },
      default: { import: { default: "./dist/shimsNode.mjs" } },
    },
    "./ext/*": { import: "./dist/ext/*/index.mjs" },
  },
  imports: { "#shims": { node: "./dist/shimsNode.mjs", default: "./dist/shimsBrowser.mjs" }, "#dep": "zod" },
};
assert.equal(resolveExports(sdkManifest, "./_shims", nodeConditions), "./dist/shimsNode.mjs");
assert.equal(resolveExports(sdkManifest, "./_shims", ["browser", "import", "default"]), "./dist/shimsBrowser.mjs");
assert.equal(resolveExports(sdkManifest, ".", nodeConditions), "./dist/index.mjs");
assert.equal(resolveExports(sdkManifest, "./ext/skills", nodeConditions), "./dist/ext/skills/index.mjs");
assert.throws(() => resolveExports(sdkManifest, "./missing", nodeConditions), /does not export/);
assert.equal(resolveExports({ name: "plain", exports: "./main.mjs" }, ".", nodeConditions), "./main.mjs");
assert.equal(resolveExports({ name: "old", main: "lib/index.js" }, ".", nodeConditions), "./lib/index.js");
assert.throws(() => resolveExports({ name: "bad", exports: { ".": "../escape.js" } }, ".", nodeConditions), /does not export/);
assert.equal(resolveImports(sdkManifest, "#shims", nodeConditions), "./dist/shimsNode.mjs");
assert.equal(resolveImports(sdkManifest, "#dep", nodeConditions), "zod");
assert.equal(isNodeResolved("@modelcontextprotocol/server"), true);
assert.equal(isNodeResolved("@modelcontextprotocol/sdk"), true, "the v1 SDK loads from npm with Node conditions too");
assert.equal(isNodeResolved("zod"), false);
assert.equal(JSON.stringify(splitSpecifier("@modelcontextprotocol/server/stdio")), JSON.stringify({ name: "@modelcontextprotocol/server", subpath: "./stdio" }));
assert.equal(JSON.stringify(splitSpecifier("zod")), JSON.stringify({ name: "zod", subpath: "." }));
const packument = { name: "x", "dist-tags": { latest: "2.5.0" }, versions: { "2.3.1": { version: "2.3.1" }, "2.5.0": { version: "2.5.0" }, "3.0.0": { version: "3.0.0" } } };
const semver = { maxSatisfying: (versions, range) => (range === "^2.3.1" ? "2.5.0" : versions.includes(range) ? range : null) };
assert.equal(pickVersion(packument, "^2.3.1", semver).version, "2.5.0");
assert.equal(pickVersion(packument, "latest", semver).version, "2.5.0");
assert.equal(pickVersion(packument, "", semver).version, "2.5.0");
assert.throws(() => pickVersion(packument, "^9", semver), /no version matching/);
assert.equal(JSON.stringify(importedNames('import { isIP, BlockList as B } from "node:net"')), JSON.stringify(["isIP", "BlockList"]));
assert.equal(JSON.stringify(importedNames('import net from "node:net"')), "[]");
assert.equal(JSON.stringify(importedNames('import{Http2ServerRequest as Ti,constants as QD}from"node:http2"')), JSON.stringify(["Http2ServerRequest", "constants"]), "minified imports have names too");

// node:net's address helpers and BlockList behave like Node's.
const { mkdtemp, writeFile } = await import("node:fs/promises");
const { tmpdir } = await import("node:os");
const net = await import("node:net");
const netSource = vm.runInContext("NET_SHIM", context);
const netFile = `${await mkdtemp(`${tmpdir()}/mcp-host-net-`)}/net.mjs`;
await writeFile(netFile, netSource);
const shimNet = await import(netFile);
for (const address of ["1.2.3.4", "01.2.3.4", "256.1.1.1", "::", "::1", "1:2:3:4:5:6:7::", "1:2:3:4:5:6:7:8:9", "::ffff:10.0.0.1", "fe80::1%eth0", ":1::", "1:::2", "localhost"]) {
  assert.equal(shimNet.isIP(address), net.isIP(address), `isIP(${address})`);
}
const lists = [net, shimNet].map(({ BlockList }) => {
  const list = new BlockList();
  list.addSubnet("10.0.0.0", 8, "ipv4");
  list.addSubnet("fc00::", 7, "ipv6");
  list.addAddress("192.0.0.9", "ipv4");
  list.addRange("192.168.1.10", "192.168.1.20", "ipv4");
  list.addSubnet("2000::", 3, "ipv6");
  return list;
});
for (const [address, family] of [["10.1.2.3", "ipv4"], ["11.0.0.1", "ipv4"], ["192.168.1.15", "ipv4"], ["192.168.1.21", "ipv4"], ["fd00::1", "ipv6"], ["fe80::1", "ipv6"], ["::ffff:10.0.0.1", "ipv6"], ["2001:db8::1", "ipv6"]]) {
  assert.equal(lists[1].check(address, family), lists[0].check(address, family), `BlockList.check(${address})`);
}

// require() of an ES module: CommonJS gets module.exports back when the
// default export holds every named export, and the namespace otherwise.
const interop = vm.runInContext("interop", context);
const exportsObject = { a: 1, b: 2 };
assert.equal(interop({ default: exportsObject, a: 1, b: 2 }), exportsObject);
const onlyDefault = () => "fn";
assert.equal(interop({ default: onlyDefault }), onlyDefault);
const mixed = { default: () => "x", named: 3 };
assert.equal(interop(mixed), mixed);
const noDefault = { named: 3 };
assert.equal(interop(noDefault), noDefault);

const diagnostics = await import(`data:text/javascript,${encodeURIComponent(vm.runInContext("DIAGNOSTICS_CHANNEL_SHIM", context))}`);
const seen = [];
diagnostics.subscribe("fx:test", (message, name) => seen.push([message, name]));
assert.equal(diagnostics.hasSubscribers("fx:test"), true);
diagnostics.channel("fx:test").publish("hello");
assert.equal(JSON.stringify(seen), JSON.stringify([["hello", "fx:test"]]));
const traced = diagnostics.tracingChannel("fx:trace");
assert.equal(traced.hasSubscribers, false);
assert.equal(traced.traceSync((x) => x * 2, {}, undefined, 21), 42);
assert.equal(await traced.tracePromise(async () => "done", {}), "done");
assert.ok(vm.runInContext("BUILTINS", context).has("diagnostics_channel"), "newer builtins resolve as Node modules");

const relaySource = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)?.[1];
assert.ok(relaySource, "MCP relay source is present");
const topLevelWindow = { origin: "https://example.com" };
topLevelWindow.parent = topLevelWindow;
assert.throws(
  () => vm.runInNewContext(relaySource, { window: topLevelWindow }),
  /opaque-origin sandboxed iframe/,
);

console.error("browser MCP host security passed");
