#!/usr/bin/env node
// Manual smoke test, not run in CI: it needs a real Chromium and the network
// (registry.npmjs.org and esm.sh). It runs npm MCP servers in sdk/mcp-host.html
// the way the browser terminal does, then sends initialize and tools/list.
//
//   node sdk/tests/smoke-mcp-host-browser.mjs [--host path/to/mcp-host.html] [pkg@version ...]
//
// Playwright is resolved from the current folder, so run it from a checkout
// that has it installed (unbound-fe does), or set PLAYWRIGHT_DIR.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const argv = process.argv.slice(2);
const hostIndex = argv.indexOf("--host");
const hostPath = hostIndex >= 0 ? resolve(argv.splice(hostIndex, 2)[1]) : new URL("../mcp-host.html", import.meta.url);
const timeoutMs = Number(process.env.SMOKE_TIMEOUT_MS || 120000);

// Each entry: package, version or dist-tag, args, env. A server needing a real
// key still answers tools/list with a dummy one.
const defaults = [
  ["@modelcontextprotocol/server-memory", "latest", [], {}],
  ["@modelcontextprotocol/server-memory", "2026.8.31", [], {}],
  ["@modelcontextprotocol/server-sequential-thinking", "latest", [], {}],
  ["@modelcontextprotocol/server-everything", "latest", ["stdio"], {}],
  ["@modelcontextprotocol/server-filesystem", "latest", ["/tmp"], {}],
  ["@upstash/context7-mcp", "latest", [], {}],
  ["firecrawl-mcp", "latest", [], { FIRECRAWL_API_KEY: "fc-dummy" }],
  ["tavily-mcp", "latest", [], { TAVILY_API_KEY: "tvly-dummy" }],
  ["exa-mcp-server", "latest", [], { EXA_API_KEY: "dummy" }],
  ["@notionhq/notion-mcp-server", "latest", [], {}],
];
const servers = argv.length
  ? argv.map((spec) => {
      const at = spec.lastIndexOf("@");
      return at > 0 ? [spec.slice(0, at), spec.slice(at + 1), [], {}] : [spec, "latest", [], {}];
    })
  : defaults;

const playwrightRequire = createRequire(pathToFileURL(resolve(process.env.PLAYWRIGHT_DIR || process.cwd(), "noop.js")));
let playwright;
try {
  playwright = await import(pathToFileURL(playwrightRequire.resolve("playwright")).href);
} catch {
  playwright = await import(pathToFileURL(playwrightRequire.resolve("@playwright/test")).href);
}
const chromium = playwright.chromium ?? playwright.default?.chromium;

const hostHtml = await readFile(hostPath, "utf8");
// The parent page: one sandboxed host frame, and a function that runs one server.
const page = `<!doctype html><meta charset="utf-8"><iframe id="host" sandbox="allow-scripts" src="/host.html"></iframe>
<script>
const ready = new Promise((done) => addEventListener("message", (e) => e.data?.type === "mcp-host-ready" && done()));
window.runServer = async (pkg, version, args, env, timeoutMs) => {
  await ready;
  const channel = new MessageChannel();
  const port = channel.port1;
  let stdout = "", stderr = "";
  const answers = new Map();
  const send = (m) => port.postMessage({ type: "stdin", line: JSON.stringify(m) + "\\n" });
  return await new Promise((finish) => {
    const timer = setTimeout(() => finish({ ok: false, error: "timed out", stderr }), timeoutMs);
    const end = (result) => { clearTimeout(timer); port.postMessage({ type: "stop" }); finish(result); };
    port.onmessage = ({ data }) => {
      if (data.type === "stderr") stderr += data.text;
      else if (data.type === "error") end({ ok: false, error: data.message, stderr });
      else if (data.type === "exit") end({ ok: false, error: "exited " + data.code, stderr });
      else if (data.type === "started") {
        send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } } });
      } else if (data.type === "stdout") {
        stdout += data.text;
        let n;
        while ((n = stdout.indexOf("\\n")) >= 0) {
          const line = stdout.slice(0, n); stdout = stdout.slice(n + 1);
          let m; try { m = JSON.parse(line); } catch { continue; }
          if (m.id === 1) {
            if (m.error) return end({ ok: false, error: "initialize: " + m.error.message, stderr });
            send({ jsonrpc: "2.0", method: "notifications/initialized" });
            send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
          } else if (m.id === 2) {
            end(m.result ? { ok: true, tools: m.result.tools.length } : { ok: false, error: "tools/list: " + m.error?.message, stderr });
          }
        }
      }
    };
    document.getElementById("host").contentWindow.postMessage({ type: "start", pkg, version, env, args }, "*", [channel.port2]);
  });
};
</script>`;

const server = createServer((request, response) => {
  if (request.url === "/host.html") {
    response.writeHead(200, { "content-type": "text/html", "content-security-policy": "frame-ancestors 'self'" });
    response.end(hostHtml);
  } else {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(page);
  }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${server.address().port}`;

// Behind a TLS-intercepting proxy, SMOKE_FETCH_IN_NODE=1 has Playwright make
// the page's requests from Node, which trusts NODE_EXTRA_CA_CERTS.
const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
const browser = await chromium.launch(proxy ? { proxy: { server: proxy, bypass: "127.0.0.1" } } : {});
const context = await browser.newContext();
if (process.env.SMOKE_FETCH_IN_NODE) {
  await context.route(/^https:/, async (route) => {
    try {
      await route.fulfill({ response: await route.fetch() });
    } catch (error) {
      await route.abort();
    }
  });
}
let failed = 0;
try {
  console.log(`host: ${hostPath instanceof URL ? hostPath.pathname : hostPath}`);
  for (const [pkg, version, args, env] of servers) {
    // A fresh page per server, so one server's crash cannot affect the next.
    const tab = await context.newPage();
    await tab.goto(origin);
    const started = Date.now();
    const result = await tab.evaluate(([p, v, a, e, t]) => window.runServer(p, v, a, e, t), [pkg, version, args, env, timeoutMs]);
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    if (result.ok) {
      console.log(`PASS ${pkg}@${version}: ${result.tools} tools (${seconds}s)`);
    } else {
      failed += 1;
      const detail = (result.stderr || "").trim().split("\n").find((l) => /error|not supported/i.test(l)) || "";
      console.log(`FAIL ${pkg}@${version}: ${result.error}${detail ? ` | ${detail.slice(0, 200)}` : ""} (${seconds}s)`);
    }
    await tab.close();
  }
} finally {
  await browser.close();
  server.close();
}
process.exitCode = failed ? 1 : 0;
