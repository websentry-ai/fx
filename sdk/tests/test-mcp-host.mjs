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
assert.match(html, /worker-src data:">/, "the host CSP allows data: workers and nothing else");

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
assert.equal(resolveImports({ name: "a", imports: { "#dep": ["zod", "./fallback.js"] } }, "#dep", nodeConditions), "zod", "a bare package in an imports array resolves");
const declaredRange = vm.runInContext("declaredRange", context);
assert.equal(declaredRange({ dependencies: { ws: "^7" }, optional: { ws: "^8" }, peers: {} }, "ws"), "^8", "optionalDependencies override dependencies");
assert.equal(declaredRange({ dependencies: {}, optional: {}, peers: { zod: "^3" } }, "zod"), "^3");
assert.equal(declaredRange({ dependencies: {}, optional: {}, peers: {} }, "zod"), undefined);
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

// ws listeners: a once() listener can be removed before it fires, and
// listeners for one event don't affect the same function on another.
class FakeNativeWebSocket extends EventTarget {
  constructor(url) { super(); this.url = url; }
  send() {}
  close() {}
}
const realWebSocket = globalThis.WebSocket;
globalThis.WebSocket = FakeNativeWebSocket;
const wsFile = `${await mkdtemp(`${tmpdir()}/mcp-host-ws-`)}/ws.mjs`;
await writeFile(wsFile, vm.runInContext("WS_SHIM", context));
const { WebSocket: ShimWebSocket } = await import(wsFile);
globalThis.WebSocket = realWebSocket;
const socket = new ShimWebSocket("wss://example.com");
const calls = [];
const dropped = () => calls.push("dropped");
socket.once("message", dropped);
socket.off("message", dropped);
socket.dispatchEvent(Object.assign(new Event("message"), { data: "a" }));
assert.deepEqual(calls, [], "a removed once() listener does not fire");
const onceListener = (data, isBinary) => calls.push(["once", String(data), isBinary]);
socket.once("message", onceListener);
socket.dispatchEvent(Object.assign(new Event("message"), { data: "b" }));
socket.dispatchEvent(Object.assign(new Event("message"), { data: "c" }));
assert.deepEqual(calls, [["once", "b", false]], "a once() listener fires once with ws arguments");
const shared = (...args) => calls.push(["shared", args.length]);
socket.on("open", shared);
socket.on("close", shared);
socket.off("open", shared);
socket.dispatchEvent(new Event("open"));
socket.dispatchEvent(Object.assign(new Event("close"), { code: 1000, reason: "" }));
assert.deepEqual(calls.at(-1), ["shared", 2], "off() for one event leaves the same listener on another");
assert.equal(calls.filter((call) => call[0] === "shared").length, 1);
socket.on("message", shared);
socket.removeAllListeners();
socket.dispatchEvent(Object.assign(new Event("message"), { data: "d" }));
socket.dispatchEvent(Object.assign(new Event("close"), { code: 1000, reason: "" }));
assert.equal(calls.filter((call) => call[0] === "shared").length, 1, "removeAllListeners() removes every listener");

// A dependency's name becomes its install folder, so names that are not
// npm package names are refused before anything installs.
const packageName = vm.runInContext("PACKAGE_NAME", context);
for (const bad of ["..", "../evil", "@scope/..", "@../x", ".hidden", "a/b", "@scope/a/b", "UPPER"]) {
  assert.equal(packageName.test(bad), false, `${bad} is not a package name`);
}
for (const good of ["zod", "@modelcontextprotocol/sdk", "lodash.merge", "a-b_c~d"]) assert.equal(packageName.test(good), true, `${good} is a package name`);
assert.match(workerSource, /if \(!PACKAGE_NAME\.test\(name\)\) throw new Error\(`\$\{owner\.manifest/, "dependency names are checked");
assert.match(workerSource, /if \(!PACKAGE_NAME\.test\(real\)\) throw/, "alias targets are checked");
const installFolder = vm.runInContext("installFolder", context);
assert.equal(installFolder("zod", "zod", "4.1.12", true), "/node_modules/zod");
assert.equal(
  installFolder("zod", "zod", "3.25.76", false),
  "/node_modules/.store/zod@3.25.76/node_modules/zod",
  "a second version of a name installs in the version store",
);
assert.equal(
  installFolder("@scope/pkg", "@scope/real", "1.0.0-beta.1+build", false),
  "/node_modules/.store/@scope+real@1.0.0-beta.1+build/node_modules/@scope/pkg",
);
for (const [name, real, version] of [["../evil", "zod", "1.0.0"], ["zod", "../evil", "1.0.0"], ["zod", "zod", "../../x"], ["zod", "zod", "1.0.0/x"], ["zod", "zod", ".."], ["zod", "zod", undefined]]) {
  assert.throws(() => installFolder(name, real, version, false), /cannot be installed at/, `${name} ${real}@${version} is refused`);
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

// The host's own pinned packages load from memory: relative files, the other
// pinned packages and JSON resolve, and a name in `unused` throws when used.
function tarball(files) {
  const blocks = Object.entries(files).map(([name, contents]) => tarEntry(`package/${name}`, contents).subarray(0, -512));
  const tar = new Uint8Array(blocks.reduce((size, block) => size + block.length, 1024));
  let offset = 0;
  for (const block of blocks) { tar.set(block, offset); offset += block.length; }
  return gzipSync(tar);
}
const pinned = {
  "https://registry.example/one.tgz": tarball({
    "package.json": JSON.stringify({ main: "lib/main.js" }),
    "lib/main.js": 'const helper = require("./helper"); const two = require("two"); const meta = require("../package.json"); const left = require("left-out"); module.exports = { value: helper.value + two.value, main: meta.main, left };',
    "lib/helper.js": "exports.value = 40;",
  }),
  "https://registry.example/two.tgz": tarball({ "package.json": "{}", "index.js": "exports.value = 2;" }),
};
const sri = async (bytes) => `sha512-${Buffer.from(await webcrypto.subtle.digest("SHA-512", bytes)).toString("base64")}`;
const pinnedContext = vm.createContext({
  Blob, DecompressionStream, Map, Set, TextDecoder, TextEncoder, Uint8Array, URL, Proxy, JSON,
  crypto: webcrypto,
  fetch: async (url, init) => {
    assert.equal(init?.integrity, await sri(pinned[url]), "pinned tarballs are fetched with their integrity");
    return new Response(pinned[url]);
  },
  self: {},
});
vm.runInContext(workerSource, pinnedContext);
const one = await vm.runInContext("loadPinned", pinnedContext)([
  { name: "one", tarball: "https://registry.example/one.tgz", integrity: await sri(pinned["https://registry.example/one.tgz"]) },
  { name: "two", tarball: "https://registry.example/two.tgz", integrity: await sri(pinned["https://registry.example/two.tgz"]) },
], "one", ["left-out"]);
assert.equal(one.value, 42);
assert.equal(one.main, "lib/main.js");
assert.equal(one.left.__esModule, undefined, "an unused package looks like CommonJS");
assert.throws(() => one.left.anything, /one called left-out, which the host leaves out/);
for (const name of ["SEMVER", "SUCRASE", "TS_INTERFACE_CHECKER"]) {
  assert.match(vm.runInContext(`${name}_INTEGRITY`, context), /^sha512-/, `${name} is pinned by hash`);
}

// Import cycles: the cycles of an import graph, and the CommonJS form of their
// ES modules, run here the way the worker requires them.
const cyclesOf = vm.runInContext("cyclesOf", context);
const graph = new Map([["/a", new Set(["/b"])], ["/b", new Set(["/a", "/c"])], ["/c", new Set(["/c"])], ["/d", new Set(["/a"])]]);
assert.equal(JSON.stringify(cyclesOf(graph).map((members) => members.sort()).sort()), JSON.stringify([["/a", "/b"], ["/c"]]));
const npmContext = vm.createContext({
  Blob, DecompressionStream, Map, Set, TextDecoder, TextEncoder, Uint8Array, URL, Proxy, JSON, WebAssembly, Buffer, atob,
  crypto: webcrypto,
  fetch,
  self: { cycleBindings: new Map() },
});
vm.runInContext(workerSource, npmContext);
const pinnedPackage = (name, version, integrity) => ({ name, tarball: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`, integrity });
const [sucrase, lexer] = await Promise.all([
  vm.runInContext("loadSucrase()", npmContext),
  vm.runInContext("loadPinned", npmContext)([pinnedPackage("es-module-lexer", "1.7.0", "sha512-jEQoCwk8hyb2AZziIOLhDqpm5+2ww5uIE6lkO/6jcOCusfk6LhMHpXXfBLXTZ7Ydyt0j4VoUQv6uGNYbdW+kBA==")], "es-module-lexer"),
]);
await lexer.init;
const toCommonJs = vm.runInContext("cycleModuleToCommonJs", npmContext);
const sources = {
  "/a.js": 'import { fromB, readLate } from "./b.js";\nexport function helper() { return "helper-from-a"; }\nexport let counter = 0;\nexport function bump() { counter += 1; }\nexport default "default-a";\nexport const check = () => `B_INIT=${fromB} LATE=${readLate()}`;',
  "/d.js": 'import { fromD } from "./e.js";\nexport default function /* hoisted */ () { return "d-default"; }\nexport const seen = () => fromD;',
  "/e.js": 'import run from "./d.js";\nexport const fromD = run();',
  "/g.js": 'import { fromG } from "./h.js";\nexport function h() { return "local-h"; }\nexport const seenG = () => fromG;',
  "/h.js": 'import { h } from "./g.js";\nexport const fromG = h();',
  "/p.js": 'import { later } from "./q.js";\nimport{later as again}from"./q.js";\nimport qd from "./q.js";\nexport { later, again as renamed, qd };',
  "/q.js": 'import * as p from "./p.js";\nexport const later = "q-later";\nexport default "q-default";\nexport const readP = () => `${p.later}/${p.renamed}/${p.qd}`;',
  "/r.js": 'import * as s from "./s.js";\nexport { s as ns };',
  "/s.js": 'import { ns } from "./r.js";\nexport const seenNs = typeof ns;\nexport const marker = "s-marker";',
  "/b.js": 'import def, { helper, counter } from "./a.js";\nimport { basename } from "node:path";\nexport const fromB = `${helper()}@${basename("/x/b.js")}`;\nexport const readLate = () => `${def}/${counter}`;\nexport var Method;\n(function (Method) { Method.GET = "get"; })(Method || (Method = {}));\nexport const meta = import.meta.filename;',
};
const resolved = new Map([["./a.js", "/a.js"], ["./b.js", "/b.js"], ["./d.js", "/d.js"], ["./e.js", "/e.js"], ["./g.js", "/g.js"], ["./h.js", "/h.js"], ["./p.js", "/p.js"], ["./q.js", "/q.js"], ["./r.js", "/r.js"], ["./s.js", "/s.js"]]);
const forms = Object.fromEntries(Object.entries(sources).map(([file, code]) => [file, toCommonJs(code, { file, imports: resolved, lexer, sucrase })]));
const cache = new Map();
const requireCycle = (file) => {
  if (file === "node:path") return { basename: (name) => name.split("/").at(-1) };
  if (cache.has(file)) return cache.get(file).exports;
  const module = { exports: {} };
  cache.set(file, module);
  vm.runInContext(`(function (exports, require, module) {${forms[file].code}\n})`, npmContext)(module.exports, requireCycle, module);
  return module.exports;
};
const a = requireCycle("/a.js");
const b = requireCycle("/b.js");
let refreshes = 0;
npmContext.self.refreshCycleBindings = () => { refreshes += 1; };
a.bump();
assert.equal(a.counter, 1, "an exported let is live");
assert.ok(refreshes > 0, "a write to an export refreshes the ES module copies of every converted module");
assert.equal(a.check(), "B_INIT=helper-from-a@b.js LATE=default-a/1", "a hoisted function exists before its module runs, as in Node");
assert.equal(b.Method.GET, "get", "an exported var is written through exports");
assert.equal(b.meta, "/b.js", "import.meta names the file");
const d = requireCycle("/d.js");
assert.equal(d.seen(), "d-default", "an anonymous default function is hoisted, as in Node");
assert.equal(d.default.name, "default", "an anonymous default function keeps the name default");
assert.equal(requireCycle("/g.js").seenG(), "local-h", "a hoisted function named like an import's file is still hoisted");
assert.equal(requireCycle("/q.js").readP(), "q-later/q-later/q-default", "a re-exported import stays live, as in Node");
const r = requireCycle("/r.js");
assert.equal(`${r.ns.seenNs}/${r.ns.marker}`, "object/s-marker", "a re-exported namespace import exists before its module runs, as in Node");
for (const source of ['export default async /* a */ function // b\n* /* c */ () { yield 1; }', 'export default function* named() { yield 1; }']) {
  const form = toCommonJs(`import "./a.js";\n${source}`, { file: "/f.js", imports: resolved, lexer, sucrase });
  const module = { exports: {} };
  let during;
  vm.runInContext(`(function (exports, require, module) {${form.code}\n})`, npmContext)(module.exports, () => { during = typeof module.exports.default; return {}; }, module);
  assert.equal(during, "function", `a generator default is hoisted while its imports load: ${source}`);
  assert.equal(typeof module.exports.default, "function", `a generator default stays exported: ${source}`);
}
assert.equal(toCommonJs('import "./a.js";\nawait 1;\nexport const x = 1;', { file: "/c.js", imports: resolved, lexer, sucrase }), null, "top-level await stays an ES module");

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

// A worker's timers return numbers; servers such as server-memory call unref() on theirs.
const timerScope = {
  setTimeout: (...args) => +setTimeout(...args), clearTimeout: (id) => clearTimeout(id),
  setInterval: (...args) => +setInterval(...args), clearInterval: (id) => clearInterval(id),
};
vm.runInContext("nodeTimers", context)(timerScope);
let ticks = 0;
const heartbeat = timerScope.setInterval(() => { ticks += 1; }, 5);
assert.equal(heartbeat.unref(), heartbeat, "unref() returns the timer, as in Node");
assert.equal(heartbeat.hasRef(), false);
assert.equal(heartbeat.ref().hasRef(), true);
await new Promise((resolve) => setTimeout(resolve, 30));
timerScope.clearInterval(heartbeat);
const ticked = ticks;
assert.ok(ticked > 0, "the interval runs");
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(ticks, ticked, "clearInterval takes the timer object");
let fired = 0;
const once = timerScope.setTimeout(() => { fired += 1; }, 10);
assert.equal(typeof +once, "number", "a timer still converts to its id");
timerScope.clearTimeout(+once);
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(fired, 0, "clearTimeout takes the id too");
const refreshed = timerScope.setTimeout(() => { fired += 1; }, 10);
await new Promise((resolve) => setTimeout(resolve, 20));
refreshed.refresh();
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(fired, 2, "refresh() starts the timer again");
const pending = timerScope.setTimeout(() => { fired += 1; }, 10);
const pendingId = +pending;
pending.refresh();
assert.equal(+pending, pendingId, "refresh() keeps the timer's number, as in Node");
timerScope.clearTimeout(pendingId);
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(fired, 2, "clearing by the number from before refresh() stops the refreshed timer");
let receiver;
const self = timerScope.setTimeout(function () { receiver = this; }, 5);
let selfTicks = 0;
const selfInterval = timerScope.setInterval(function () { selfTicks += 1; if (selfTicks === 2) timerScope.clearInterval(this); }, 5);
await new Promise((resolve) => setTimeout(resolve, 40));
assert.equal(receiver, self, "a timeout's callback gets the timer as this, as in Node");
assert.equal(selfTicks, 2, "an interval's callback gets the timer as this, so it can clear itself");
timerScope.clearInterval(selfInterval);

const relaySource = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)?.[1];
assert.ok(relaySource, "MCP relay source is present");
const topLevelWindow = { origin: "https://example.com" };
topLevelWindow.parent = topLevelWindow;
assert.throws(
  () => vm.runInNewContext(relaySource, { window: topLevelWindow }),
  /opaque-origin sandboxed iframe/,
);

console.error("browser MCP host security passed");
