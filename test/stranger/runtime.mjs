import process from "node:process";
import { test } from "node:test";
import console from "node:console";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { build } from "esbuild";
import { chromium } from "playwright";
import * as z from "zod";

await test("connects and mounts through public Agar Browser imports", async () => {
  const host = await bundle(`
import { connectAppHost } from "@fungi.computer/agar/host";
const iframe = document.createElement('iframe');
document.body.append(iframe);
const abort = new AbortController();
let pending;
function mountFrame(source) {
pending = connectAppHost({
  appWindow: iframe.contentWindow, expectedAppOrigin: location.origin, hostWindow: window, signal: abort.signal,
  launch: {
    capabilities: [], identity: {appId:'packed',releaseId:'candidate',surfaceId:'packed-surface'},
    context: {version:0,value:{computerId:null,focus:{editing:false,surface:null},openRequest:null,visibility:'visible'}},
    lifecycle:{version:0,value:'connected'}, reservedChords:{version:0,value:[]}, theme:{version:0,value:'dark'}
  },
  handlers: {
    invokeReservedChord: async()=>{}, onDisconnect: async()=>{}, openNavigation: async()=>{},
    reportFocus: async()=>{}, reportAgentSessionSelection: async()=>{}, notify: async()=>{}, clearNotice: async()=>{},
    registerCommands: async()=>({update:()=>{},dispose:()=>{}})
  }
});
iframe.src=source;
globalThis.connection = pending;
}
mountFrame('/app');
globalThis.connectRaw = async()=> { (await pending).dispose(); mountFrame('/raw'); };
globalThis.stopHost = async()=> { (await pending).dispose(); abort.abort(); };
`);
  const app = await bundle(`
import { mountApp } from '@fungi.computer/agar-browser/react';
import { createQueryClient } from '@fungi.computer/agar/query';
import { useAppContext } from '@fungi.computer/agar/react';
import { useQueryClient, useQuery } from '@tanstack/react-query';
import { createElement, StrictMode } from 'react';
const client=createQueryClient(); client.setQueryData(['caller-owned'],'retained');
function Probe({app}) {
 const supplied=useQueryClient(); const context=useAppContext(app);
 const query=useQuery({queryKey:['native'],queryFn:async()=> 'loaded'});
 return createElement('p',{'data-live':app!==null,'data-client':supplied===client,'data-query':query.data??'waiting','data-computer':context?.computerId??''},'packed');
}
globalThis.stopApp=mountApp(document.getElementById('root'),{name:'Packed App',queryClient:client},({app})=>createElement(StrictMode,null,createElement(Probe,{app})));
globalThis.cacheValue=()=>client.getQueryData(['caller-owned']);
`);
  const raw = await bundle(`
import { connectApp } from '@fungi.computer/agar-browser';
const app=await connectApp({host:'parent'});
document.body.setAttribute('data-raw',app.identity.surfaceId);
globalThis.stopRaw=()=> app.dispose();
`);
  const server = createServer((request, response) => {
    response.setHeader("content-type", "text/html");
    response.end(
      request.url === "/raw"
        ? `<script type="module">${raw}</script>`
        : request.url === "/app"
          ? `<div id="root"></div><script type="module">${app}</script>`
          : `<script type="module">${host}</script>`,
    );
  });
  let browser;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = z.object({ port: z.number() }).parse(server.address());
    browser = await chromium.launch();
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${port}`);
    const frame = page.frameLocator("iframe");
    await frame
      .locator('[data-live="true"][data-client="true"][data-query="loaded"]')
      .waitFor();
    await page.evaluate(async () => {
      const host = await globalThis.connection;
      await host.updateContext({
        version: 1,
        value: {
          computerId: "second",
          focus: { editing: false, surface: null },
          openRequest: null,
          visibility: "visible",
        },
      });
    });
    await frame.locator('[data-computer="second"]').waitFor();
    const appFrame = page
      .frames()
      .find((frame) => frame.url().endsWith("/app"));
    assert.ok(appFrame);
    assert.equal(
      await appFrame.evaluate(() => {
        globalThis.stopApp();
        globalThis.stopApp();
        return globalThis.cacheValue();
      }),
      "retained",
    );
    await page.evaluate(() => globalThis.connectRaw());
    await frame.locator('[data-raw="packed-surface"]').waitFor();
    const rawFrame = page
      .frames()
      .find((frame) => frame.url().endsWith("/raw"));
    assert.ok(rawFrame);
    await rawFrame.evaluate(() => globalThis.stopRaw());
    await page.evaluate(() => globalThis.stopHost());
    assert.deepEqual(errors, []);
    console.log(
      "PASS packed Agar Browser: installed host/iframe MessagePort; shared caller QueryClient; query, reconfiguration, StrictMode, unmount and retained cache",
    );
  } finally {
    await browser?.close();
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

async function bundle(contents) {
  const result = await build({
    stdin: { contents, resolveDir: process.cwd(), loader: "js" },
    bundle: true,
    format: "esm",
    platform: "browser",
    write: false,
  });
  assert.equal(result.outputFiles.length, 1);
  return result.outputFiles[0].text;
}
