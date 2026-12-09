#!/usr/bin/env node
// Unbound fork: a host keeps only some built-in slash commands.
//
// With slashCommands set, the picker and /help offer only the kept commands,
// /help shows no tab for a category with nothing kept, and every other
// built-in typed in full runs as an unknown command (no picker opens for
// /model, /provider or /login). Without it, every built-in command stays.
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

// Every built-in command name, read from the source so a new one is covered too.
const commandsSource = await readFile(resolve(scriptDir, "../../src/builtins/commands.zig"), "utf8");
const builtins = [...new Set([...commandsSource.matchAll(/\.command = "(\/[a-z-]+)"/g)].map((m) => m[1]))];
assert.ok(builtins.length > 30, `found only ${builtins.length} built-in commands`);
const demoKeep = ["help", "clear", "new", "mcp", "skills"];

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
  await kept.waitFor(/Unknown command/, "a hidden command typed in full runs as unknown");
  kept.runtime.dispose?.();
}

{
  // The Try It keep list: every other built-in is refused, not just hidden.
  const demo = await start({ slashCommands: demoKeep });
  await demo.waitFor(/Run \/help for commands/, "startup banner");
  demo.terminal.screen = "";
  demo.runtime.write("/help\r");
  await demo.waitFor(/tab category/, "/help opens the help menu");
  await demo.settle();
  const header = demo.plain().split(/\r?\n/).find((line) => /Commands \d+/.test(line)) ?? "";
  assert.match(header, /Commands 5\b/, `the help menu lists the 5 kept commands: ${header}`);
  for (const empty of ["Account", "Model", "Appearance", "Workspace", "Media", "Agents", "Product"]) {
    assert.doesNotMatch(header, new RegExp(`\\b${empty}\\b`), `/help shows the empty ${empty} tab: ${header}`);
  }
  demo.runtime.write("\x1b");
  await demo.settle();

  const refused = builtins
    .filter((command) => !demoKeep.includes(command.slice(1)))
    .concat(["/model x high", "/provider x", "/login x", "/setup"]);
  for (const typed of refused) {
    demo.terminal.screen = "";
    demo.runtime.write(`${typed}\r`);
    await demo.waitFor(/Unknown command/, `${typed} is refused as an unknown command`);
    assert.doesNotMatch(demo.plain(), /Models \d|Providers \d|Models unavailable/, `${typed} opened a picker`);
    await demo.settle();
  }

  // Ctrl+P is the model catalog's shortcut, so it stays closed with /model hidden.
  demo.terminal.screen = "";
  demo.runtime.write("\x10");
  await demo.settle();
  await demo.settle();
  assert.doesNotMatch(demo.plain(), /Models \d|Models unavailable|Loading models/, "Ctrl+P opened the model catalog");
  demo.runtime.dispose?.();
}

{
  // Without /help, the banner doesn't point to it.
  const noHelp = await start({ slashCommands: ["clear", "new"] });
  await noHelp.settle();
  assert.match(noHelp.plain(), /𝒇x/, "startup banner");
  assert.doesNotMatch(noHelp.plain(), /Run \/help/, "the banner points to a hidden /help");
  noHelp.runtime.dispose?.();
}

{
  // A keep list with no real command keeps everything and says why.
  const typo = await start({ slashCommands: ["hlep", "claer"] });
  await typo.waitFor(/FX_SLASH_COMMANDS names no slash command \(first: hlep\)/, "the typo is reported");
  typo.terminal.screen = "";
  typo.runtime.write("/");
  await typo.waitFor(/Commands \d+/, "the picker opens");
  assert.ok(Number(/Commands (\d+)/.exec(typo.plain())[1]) > 30, "a list with no real command keeps every command");
  typo.runtime.dispose?.();
}

{
  const all = await start({});
  await all.waitFor(/Run \/help for commands/, "startup banner");
  all.terminal.screen = "";
  all.runtime.write("/");
  await all.waitFor(/Commands \d+/, "the default picker opens");
  assert.ok(Number(/Commands (\d+)/.exec(all.plain())[1]) > 30, "the default picker shows every built-in command");
  all.runtime.write("\x1b");
  await all.settle();
  all.terminal.screen = "";
  all.runtime.write("\x10");
  await all.waitFor(/Models \d|Models unavailable|Loading models/, "Ctrl+P opens the model catalog when /model is kept");
  all.runtime.dispose?.();
}

console.error("term host slash commands passed");
process.exit(0);
