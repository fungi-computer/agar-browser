import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";
import {
  launchIsolatedChromium,
  portsOf,
} from "../../../tooling/proof-runner/isolated-chromium.mjs";

// The shortcut code is its own file, fetched beside an App's connection. On a
// slow or failing network the App is there first: typing must reach the field,
// an early shortcut must stay the browser's, and a failed fetch must cost no
// more than the shortcuts.
const source = (name) =>
  fileURLToPath(new globalThis.URL(`../src/internal/${name}`, import.meta.url));
const bundle = await build({
  stdin: {
    contents: `
import { createLocalBindingState, createReservedChordState, installBrowserBridge } from ${JSON.stringify(source("browser-bridge.ts"))};
import { loadAppKeymap } from ${JSON.stringify(source("app-keymap-loader.ts"))};
const ok = () => Promise.resolve({ ok: true, value: undefined, [Symbol.dispose]() {} });
const bindings = createLocalBindingState();
globalThis.ran = [];
installBrowserBridge({
  bindings,
  chords: createReservedChordState([]),
  keymap: loadAppKeymap(),
  identity: { appId: "app", releaseId: "release", surfaceId: "surface" },
  onBroken: () => {},
  remote: { invokeReservedChord: ok, reportFocus: ok },
  window,
});
bindings.update(["j", "ctrl+s"].map((key) => ({ key, run: () => globalThis.ran.push(key) })));
globalThis.ready = true;
`,
    resolveDir: fileURLToPath(new globalThis.URL("..", import.meta.url)),
  },
  bundle: true,
  splitting: true,
  format: "esm",
  outdir: "/app",
  entryNames: "main",
  chunkNames: "[name]-[hash]",
  write: false,
  platform: "browser",
});
const files = new Map(
  bundle.outputFiles.map((file) => [file.path.replace("/app", ""), file.text]),
);
const shortcuts = [...files.keys()].find((path) =>
  path.startsWith("/app-keymap-"),
);
assert.ok(shortcuts, "the shortcut code is not a file of its own");

const server = createServer((request, response) => {
  if (request.url === "/") {
    response.setHeader("content-type", "text/html");
    response.end(
      '<!doctype html><title>late</title><input id="field"><button id="plain">plain</button><script type="module" src="/main.js"></script>',
    );
    return;
  }
  const text = files.get(new globalThis.URL(request.url, origin).pathname);
  response.statusCode = text === undefined ? 404 : 200;
  response.setHeader("content-type", "text/javascript");
  response.end(text);
});
await new Promise((resolve) => {
  server.listen(0, "127.0.0.1", resolve);
});
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await launchIsolatedChromium(chromium, portsOf(origin));
after(async () => {
  await browser.close();
  server.close();
});

async function openApp(context, answerShortcuts) {
  const page = await context.newPage();
  await page.route(`**${shortcuts}`, answerShortcuts);
  // Firefox and WebKit hold the load event back while the code is on its way.
  await page.goto(origin, { waitUntil: "commit" });
  await page.waitForFunction(() => globalThis.ready === true);
  return page;
}
const ran = (page) => page.evaluate(() => globalThis.ran);
/** Presses `j` outside the field until the shortcut code answers it. */
async function pressUntilItRuns(page) {
  await page.locator("#plain").focus();
  await page.waitForTimeout(1300);
  await page.keyboard.press("j");
  await page.waitForFunction(() => globalThis.ran.length > 0);
}

test("typing and early shortcuts stay the browser's until the code arrives", async () => {
  const context = await browser.newContext();
  try {
    let arrive;
    const arrival = new Promise((resolve) => {
      arrive = resolve;
    });
    const page = await openApp(context, async (route) => {
      await arrival;
      await route.continue();
    });
    await page.locator("#plain").focus();
    await page.keyboard.press("j");
    await page.locator("#field").focus();
    await page.keyboard.type("jam jar");
    arrive();
    await page.keyboard.type(" and jelly");
    assert.equal(await page.inputValue("#field"), "jam jar and jelly");
    assert.deepEqual(await ran(page), []);
    await pressUntilItRuns(page);
    assert.deepEqual(await ran(page), ["j"]);
    await page.locator("#field").focus();
    await page.keyboard.press("j");
    await page.keyboard.press("Control+s");
    assert.equal(await page.inputValue("#field"), "jam jar and jellyj");
    assert.deepEqual(await ran(page), ["j", "ctrl+s"]);
  } finally {
    await context.close();
  }
});

test("a failed fetch leaves the App working without shortcuts", async () => {
  const context = await browser.newContext();
  try {
    const page = await openApp(context, (route) =>
      route.abort("internetdisconnected"),
    );
    const faults = [];
    page.on("pageerror", (error) => faults.push(error));
    await page.locator("#field").focus();
    await page.keyboard.type("still here");
    assert.equal(await page.inputValue("#field"), "still here");
    await page.locator("#plain").focus();
    await page.waitForTimeout(1300);
    await page.keyboard.press("j");
    assert.deepEqual(await ran(page), []);
    assert.deepEqual(faults, []);
  } finally {
    await context.close();
  }
});
