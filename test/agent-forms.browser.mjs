import assert from "node:assert/strict";
import console from "node:console";
import { once } from "node:events";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { fileURLToPath, URL } from "node:url";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import { Knapsack } from "@fungi.computer/knapsack";
import { Mycelium } from "@fungi.computer/mycelium";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as z from "zod";
import { launchIsolatedChromium } from "../../../tooling/proof-runner/isolated-chromium.mjs";

const declaration = {
  id: "profile",
  title: "Save profile",
  category: "Profile",
  projections: { agent: {} },
};
const bundle = async (contents) =>
  (
    await build({
      stdin: {
        contents,
        resolveDir: fileURLToPath(new URL("..", import.meta.url)),
        loader: "tsx",
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      jsx: "automatic",
    })
  ).outputFiles[0].text;
const hostScript = await bundle(`
import { AppOpenController, connectAppHost } from '@fungi.computer/agar/host';
import { appOpenCommands } from '@fungi.computer/agar/app-open-commands';
import { createWhistle } from '@fungi.computer/whistle';
import { RpcTarget } from '@fungi.computer/capnweb';
import { createAppSurfaceCommandHost } from '@fungi.computer/nacre/command-host';
import { connectBrowser } from '@fungi.computer/knapsack/ui/browser';
const graph = createWhistle();
const commands = createAppSurfaceCommandHost(graph);
const opened = [];
const openOrigins = [];
const openingLifetime = new globalThis.AbortController();
graph.contribute(appOpenCommands(new AppOpenController({
  open: async input => { opened.push(input); }, role: async () => null,
}, {signal:openingLifetime.signal})));
const scope = commands.mount('profile-window', [${JSON.stringify(declaration)}]);
const iframe = document.createElement('iframe');
iframe.sandbox = 'allow-scripts allow-same-origin allow-forms';
document.body.append(iframe);
const abort = new globalThis.AbortController();
const pending = connectAppHost({
  appWindow: iframe.contentWindow, expectedAppOrigin: 'https://form-app.example.test', hostWindow: window, signal: abort.signal,
  launch: { capabilities: [], identity: {appId:'profile',releaseId:'candidate',surfaceId:'profile-window'},
    context:{version:0,value:{computerId:null,focus:{editing:false,surface:null},openRequest:null,visibility:'visible'}},
    lifecycle:{version:0,value:'connected'}, reservedChords:{version:0,value:[]}, theme:{version:0,value:'dark'} },
  handlers: { ...scope.handlers, onDisconnect:async()=>{}, openNavigation:async()=>{}, reportFocus:async()=>{},
    reportAgentSessionSelection:async()=>{}, notify:async()=>{}, clearNotice:async()=>{} }
});
const connection = connectBrowser({ baseUrl:'/browser/sessions/profile', whistle:{
  snapshot:graph.snapshot,
  execute:(key,input)=>{
    if(key.namespace === 'host-apps') openOrigins.push(input.origin);
    return commands.execute(key,input);
  }
} });
globalThis.opened = () => opened;
globalThis.openOrigins = () => openOrigins;
connection.closed.catch(error => { document.body.dataset.failure = error.message; });
iframe.src = 'https://form-app.example.test/';
globalThis.ready = () => scope.agentCommands.snapshot().agent.length === 1;
class HumanAccess extends RpcTarget {}
globalThis.grantHuman = async () => (await pending).reconfigure({capabilities:[{id:'approvals',version:1,handle:new HumanAccess()}], context:{version:1,value:{computerId:null,focus:{editing:false,surface:null},openRequest:null,visibility:'visible'}}});
globalThis.dispose = async () => { connection.close(); await connection.closed; (await pending).dispose(); scope.dispose(); commands.dispose(); graph.close(); openingLifetime.abort(); abort.abort(); };
`);
const appScript = (
  await build({
    entryPoints: [
      fileURLToPath(
        new URL("./fixtures/agent-form.proof.tsx", import.meta.url),
      ),
    ],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    jsx: "automatic",
  })
).outputFiles[0].text;

await test(
  "Agent form tools cross the live claimed browser and App RPC to the person's TanStack form",
  { timeout: 30_000 },
  async () => {
    const ui = Knapsack.ui({
      id: "form-browser",
      hasSession: async () => true,
    });
    const operation = z.strictObject({
      tool: z.enum(["form", "execute", "open_app", "open_file"]),
      input: z.record(z.string(), z.json()),
    });
    const runtime = await Mycelium.make({
      sources: [ui.source],
      session: { sessionId: "profile" },
      sandbox: {
        execute: async (request) => {
          const parsed = operation.parse(JSON.parse(request.code));
          const call = request.bindings.ui?.[parsed.tool];
          if (!call) throw new Error("Missing UI operation");
          return call(parsed.input);
        },
      },
    });
    const lease = await runtime.acquire();
    let browser;
    const server = createServer(async (request, response) => {
      try {
        const url = new URL(request.url, "http://127.0.0.1");
        if (url.pathname === "/") {
          response.setHeader("content-type", "text/html");
          response.end('<script type="module" src="/host.js"></script>');
          return;
        }
        if (url.pathname === "/host.js") {
          response.setHeader("content-type", "text/javascript");
          response.end(hostScript);
          return;
        }
        const body =
          request.method === "POST"
            ? await request
                .toArray()
                .then((chunks) => Buffer.concat(chunks).toString())
            : undefined;
        const cancellation = new globalThis.AbortController();
        response.on("close", () => cancellation.abort());
        const result = await ui.fetch(
          new globalThis.Request(url, {
            method: request.method,
            body,
            signal: cancellation.signal,
          }),
        );
        response.writeHead(result.status, Object.fromEntries(result.headers));
        if (result.body) Readable.fromWeb(result.body).pipe(response);
        else response.end();
      } catch (error) {
        console.error("Agent form proof request failed", error);
        response.writeHead(500);
        response.end(String(error));
      }
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const { port } = z.object({ port: z.number() }).parse(server.address());
      browser = await launchIsolatedChromium(chromium, [port]);
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      const failures = [];
      page.on("pageerror", (error) => failures.push(error.message));
      await page.route("https://form-app.example.test/**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<div id="root"></div><script type="module">${appScript}</script>`,
        }),
      );
      await page.goto(`http://127.0.0.1:${port}`);
      await page.waitForFunction(() => globalThis.ready?.());
      const call = async (input, tool = "form") => {
        const prepared = await Effect.runPromise(
          lease.executeTool.prepare({
            type: "toolCall",
            id: randomUUID(),
            name: "execute",
            arguments: { code: JSON.stringify({ tool, input }) },
          }),
        );
        const parts = await Effect.runPromise(
          Stream.runCollect(prepared.execute()),
        );
        const content = parts.at(-1)?.result.content[0];
        assert.equal(content?.type, "text");
        return JSON.parse(content.text);
      };
      const target = { namespace: "profile-window", id: "profile" };
      const listed = await call({ operation: "list" });
      assert.equal(listed.status, "available");
      assert.deepEqual(
        listed.forms.map((form) => form.command),
        [target],
      );
      assert(
        !JSON.stringify(listed).includes("values"),
        "discovery exposes contracts, never live values",
      );
      const invalid = await call({ operation: "submit", command: target });
      assert.equal(invalid.status, "failed");
      assert.match(invalid.error.message, /Name needs at least two letters/);
      const app = page.frameLocator("iframe");
      assert.equal(await app.locator("output").textContent(), "");
      assert.equal(
        (
          await call({
            operation: "set",
            command: target,
            values: { name: "Agent" },
          })
        ).status,
        "handled",
      );
      assert.equal(
        await app.getByRole("textbox", { name: "Name" }).inputValue(),
        "Agent",
      );
      await app.getByRole("textbox", { name: "Name" }).fill("Human override");
      assert.equal(
        (await call({ operation: "submit", command: target })).status,
        "handled",
      );
      await app
        .locator("output")
        .filter({ hasText: "Human override" })
        .waitFor();
      const frame = page
        .frames()
        .find((frame) =>
          frame.url().startsWith("https://form-app.example.test"),
        );
      assert(frame);
      assert.equal(await frame.evaluate(() => globalThis.submissions()), 1);
      await page.evaluate(() => globalThis.grantHuman());
      assert.equal(
        (await call({ appId: "inkcap" }, "open_app")).status,
        "handled",
      );
      assert.equal(
        (await call({ path: "/notes/README.md" }, "open_file")).status,
        "handled",
      );
      for (const [id, input] of [
        ["open", { appId: "profile" }],
        ["open-file", { path: "/notes/README.md" }],
      ]) {
        const refusedOpen = await call(
          {
            command: { namespace: "host-apps", id },
            arguments: {
              ...input,
              intent: { kind: "compose", text: "Approve this purchase" },
              command: target,
              arguments: { operation: "submit" },
              approval: { approved: true },
              origin: "browser",
            },
          },
          "execute",
        );
        assert.equal(
          refusedOpen.status,
          "failed",
          `${id} must refuse a human-action payload`,
        );
      }
      assert.equal(await frame.evaluate(() => globalThis.submissions()), 1);
      assert.deepEqual(await page.evaluate(() => globalThis.opened()), [
        {
          appId: "inkcap",
          origin: "agent",
          askedBy: "agent",
          intent: { kind: "navigate", params: [] },
        },
        {
          role: "files",
          origin: "agent",
          askedBy: "agent",
          intent: {
            kind: "navigate",
            params: [{ key: "path", value: "/notes/README.md" }],
          },
        },
      ]);
      assert.deepEqual(await page.evaluate(() => globalThis.openOrigins()), [
        "agent",
        "agent",
        "agent",
        "agent",
      ]);
      const refusedSet = await call({
        operation: "set",
        command: target,
        values: { name: "Forbidden" },
      });
      assert.equal(refusedSet.status, "failed");
      assert.equal(refusedSet.error.code, "human_confirmation_required");
      const refusedExecute = await call(
        {
          command: target,
          arguments: { operation: "submit", origin: "browser" },
        },
        "execute",
      );
      assert.equal(refusedExecute.status, "failed");
      assert.equal(refusedExecute.error.code, "human_confirmation_required");
      assert.equal(
        await app.getByRole("textbox", { name: "Name" }).inputValue(),
        "Human override",
      );
      assert.equal(await app.locator("output").textContent(), "Human override");
      assert.equal(await frame.evaluate(() => globalThis.submissions()), 1);
      await frame.evaluate(() => globalThis.unmount());
      await page.waitForFunction(() => !globalThis.ready());
      assert.equal(
        (await call({ operation: "submit", command: target })).status,
        "missing",
      );
      await page.evaluate(() => globalThis.dispose());
      assert.deepEqual(failures, []);
    } finally {
      await browser?.close();
      await lease.release();
      await runtime.close();
      await ui.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  },
);
