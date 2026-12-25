import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, test } from "node:test";
import { fileURLToPath, URL } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";
import {
  launchIsolatedChromium,
  portsOf,
} from "../../../tooling/proof-runner/isolated-chromium.mjs";

// An App in its own frame on the desktop's command host. People press Save
// while the caret is in their text, so every key here is pressed in a field:
// Ctrl or Command shortcuts run there, single letters are text.
const commands = [
  ["save", "mod+s"],
  ["open", "mod+p"],
  ["find", "mod+shift+f"],
  ["next", "j"],
].map(([id, key]) => ({
  id,
  title: id,
  category: "editor",
  projections: { bindings: { values: [key] } },
}));
const bundle = async (contents) =>
  (
    await build({
      stdin: {
        contents,
        resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
    })
  ).outputFiles[0].text;
const files = new Map([
  [
    "/host.js",
    await bundle(`
import { connectAppHost } from "@fungi.computer/agar/host";
import { createWhistle } from "@fungi.computer/whistle";
import { createAppSurfaceCommandHost, windowShellReservedChordsForUserAgent } from "@fungi.computer/nacre/command-host";
const scope = createAppSurfaceCommandHost(createWhistle()).mount("surface", ${JSON.stringify(commands)});
const frame = document.createElement("iframe");
document.body.append(frame);
const nothing = async () => {};
void connectAppHost({
  appWindow: frame.contentWindow, expectedAppOrigin: location.origin, hostWindow: window,
  launch: { capabilities: [], identity: { appId: "app", releaseId: "release", surfaceId: "surface" },
    context: { version: 0, value: { computerId: null, focus: { editing: false, surface: null }, openRequest: null, visibility: "visible" } },
    lifecycle: { version: 0, value: "connected" }, theme: { version: 0, value: "dark" },
    reservedChords: { version: 0, value: windowShellReservedChordsForUserAgent(navigator.userAgent) } },
  handlers: { ...scope.handlers, onDisconnect: nothing, openNavigation: nothing, reportFocus: nothing,
    reportAgentSessionSelection: nothing, notify: nothing, clearNotice: nothing },
});
frame.src = "/app";
`),
  ],
  [
    "/app.js",
    await bundle(`
import { connectApp } from "./src/index.ts";
const app = await connectApp({ host: "parent" });
globalThis.ran = [];
await Promise.all(${JSON.stringify(commands)}.map((command) =>
  app.commands.register(command, () => { globalThis.ran.push(command.id); })));
globalThis.ready = true;
`),
  ],
]);
const pages = new Map([
  [
    "/",
    '<!doctype html><title>desktop</title><script type="module" src="/host.js"></script>',
  ],
  [
    "/app",
    `<!doctype html><title>App</title><button>plain</button><input aria-label="input">
<div role="textbox" aria-label="editor" contenteditable="true"></div><div id="component"></div>
<script>document.querySelector("#component").attachShadow({ mode: "open" }).innerHTML = '<div role="textbox" aria-label="shadow editor" contenteditable="true"></div>';</script>
<script type="module" src="/app.js"></script>`,
  ],
]);
const server = createServer((request, response) => {
  const text = pages.get(request.url) ?? files.get(request.url);
  response.statusCode = text === undefined ? 404 : 200;
  response.setHeader(
    "content-type",
    files.has(request.url) ? "text/javascript" : "text/html",
  );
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

for (const { platform, mod } of [
  { platform: "Linux", mod: "Control" },
  { platform: "macOS", mod: "Meta" },
])
  test(`an App's ${mod} shortcuts run while a person types on ${platform}`, async () => {
    const page = await browser.newPage();
    try {
      await page.addInitScript((value) => {
        Object.defineProperty(globalThis.navigator, "userAgentData", {
          value: { platform: value },
        });
      }, platform);
      await page.goto(origin);
      const app = page.frameLocator("iframe");
      await app.locator("button").waitFor();
      const frame = page.frames().find((one) => one.url().endsWith("/app"));
      await frame.waitForFunction(() => globalThis.ready === true);
      const ran = () => frame.evaluate(() => globalThis.ran.splice(0));
      const runs = async (id, where) => {
        await frame
          .waitForFunction(() => globalThis.ran.length > 0, null, {
            timeout: 5_000,
          })
          .catch((cause) => {
            throw new Error(`${id} did not run in ${where}`, { cause });
          });
        assert.deepEqual(await ran(), [id], where);
      };
      // The shortcut code loads beside the App: a key outside any field first.
      await app.locator("button").focus();
      await page.keyboard.press(`${mod}+s`);
      await runs("save", "no field");
      await page.keyboard.press("j");
      await runs("next", "no field");
      for (const name of ["input", "editor", "shadow editor"]) {
        const field = app.getByRole("textbox", { name, exact: true });
        await field.focus();
        await page.keyboard.press("j");
        await page.keyboard.press(`${mod}+s`);
        await runs("save", name);
        await page.keyboard.press(`${mod}+p`);
        await runs("open", name);
        await page.keyboard.press(`${mod}+Shift+F`);
        await runs("find", name);
        assert.equal(
          await field.evaluate((element) => element.value ?? element.innerText),
          "j",
          `${name} keeps the letter`,
        );
      }
    } finally {
      await page.close();
    }
  });
