# Agar Browser

Agar Browser connects an App's page to Fungi or Oyster, the host that opens it.
It is for people building Apps with a web interface. The connection owns its
live context, grants, commands and browser input until you dispose it.

## Quickstart

```sh
npm install @fungi.computer/agar-browser @tanstack/react-query react react-dom
```

```ts
import { connectApp } from "@fungi.computer/agar-browser";

const app = await connectApp({ host: "parent" });
console.log(app.context.get().computerName);
app.dispose();
```

## Examples: React pages

Import `mountApp` from `@fungi.computer/agar-browser/react`. Pass the page's
existing QueryClient in its options. The mount provides that exact client to
TanStack hooks and leaves its cache with the caller when it unmounts.

Install React, ReactDOM and TanStack React Query alongside this package. Query
is a required shared peer. Keymap is a regular dependency. The repository's web
Apps use React and ReactDOM 18.3.1.

Agar keeps backend definitions, host APIs, shared contracts, React hooks and
Query helpers. Node backends use `@fungi.computer/agar` without installing the
browser connection package.

```tsx
import { QueryClient } from "@tanstack/react-query";
import { mountApp } from "@fungi.computer/agar-browser/react";

// rootElement is the page's existing mount element.
const queryClient = new QueryClient();
const unmount = mountApp(rootElement, { name: "My App", queryClient }, () => (
  <main>Hello from the App</main>
));
// Call unmount() when the host removes the page; the caller owns queryClient.
```

## Checks

`pnpm test` covers connection, capability lifetime, browser input and mount
laws. `pnpm stranger` packs and installs the public closure, compiles its
browser consumer and checks the real iframe connection and Query provider in
Chromium. `pnpm test:nightly` checks focus while an App's nested iframe is
active.
