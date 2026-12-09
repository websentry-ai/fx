#!/usr/bin/env node
// Unbound fork: a host keeps only some built-in slash commands.
//
// With slashCommands set, the picker offers only the kept commands and a
// hidden one typed in full runs as an unknown command. Without it, every
// built-in command stays.
//
// Run: node --experimental-wasm-jspi sdk/tests/test-term-slash-commands.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createFxTerminal, supportsJspi } from "../node.js";

const scriptDir = fileURLToPath(new URL(".", import.meta.url));
const wasmPath = resolve(process.argv[2] || resolve(scriptDir, "../../zig-out/bin/fx-term.wasm"));

if (!supportsJspi()) {
  console.error("Node JSPI is disabled. Run with: node --experimental-wasm-jspi");
  process.exit(2);
}

const wasm = await readFile(wasmPath);

function fakeTerminal() {
  const decoder = new TextDecoder();
  const terminal = {
    screen: "",
    cols: 100,
    rows: 30,
    write(bytes) {
      terminal.screen += decoder.decode(bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(bytes), { stream: true });
      return true;
    },
    async drain() {},
    onData() {
      return () => {};
    },
    onResize() {
      return () => {};
    },
  };
  return terminal;
}

async function start(extra) {
  const terminal = fakeTerminal();
  const runtime = await createFxTerminal({
    backend: "wasm",
    wasm,
    terminal,
    env: { AI_GATEWAY_API_KEY: "term-test-key", HOME: "/home/visitor" },
    fetch: async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    stderr() {},
    ...extra,
  });
  await Promise.race([
    runtime.interactive,
    new Promise((_, reject) => setTimeout(() => reject(new Error("fx-term never became interactive")), 15000)),
  ]);
  const plain = () => terminal.screen.replace(/\x1b\[[0-9;?<>=]*[a-zA-Z~]/g, "").replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "");
  const waitFor = async (pattern, why) => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !pattern.test(plain())) await new Promise((done) => setTimeout(done, 100));
    assert.match(plain(), pattern, why);
  };
  const settle = () => new Promise((done) => setTimeout(done, 500));
  return { runtime, terminal, plain, waitFor, settle };
}

for (const slashCommands of [[], ["help", ""], ["/help clear"], "help", [1]]) {
  await assert.rejects(
    createFxTerminal({ backend: "wasm", wasm, terminal: fakeTerminal(), slashCommands }),
    { name: "TypeError", message: /slashCommands/ },
  );
}

{
  const kept = await start({ slashCommands: ["help", "/clear", "quit"] });
  await kept.waitFor(/Run \/help for commands/, "startup banner");
  kept.terminal.screen = "";
  kept.runtime.write("/");
  await kept.waitFor(/Commands 3\b/, "the picker offers only the 3 kept commands");
  assert.doesNotMatch(kept.plain(), /\/new|\/login|\/credits/, "the picker lists a hidden command");

  kept.runtime.write("help\r");
  await kept.waitFor(/tab category/, "/help opens the help menu");
  await kept.settle();
  assert.match(kept.plain(), /Commands 3\b/, "the help menu lists only the kept commands");
  kept.runtime.write("\x1b");
  await kept.settle();

  kept.terminal.screen = "";
  kept.runtime.write("/version\r");
  await kept.waitFor(/Unknown command/, "a hidden command typed in full is not unknown");
  kept.runtime.dispose?.();
}

{
  const all = await start({});
  await all.waitFor(/Run \/help for commands/, "startup banner");
  all.terminal.screen = "";
  all.runtime.write("/");
  await all.waitFor(/Commands \d+/, "the default picker opens");
  assert.ok(Number(/Commands (\d+)/.exec(all.plain())[1]) > 30, "the default picker hides built-in commands");
  all.runtime.dispose?.();
}

console.error("term host slash commands passed");
process.exit(0);
