import { applyTheme, getTheme } from "@fungi.computer/stipe/theme";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import {
  createElement,
  Fragment,
  useLayoutEffect,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import { connectApp } from "./connect.js";
import { AppError } from "@fungi.computer/agar/errors";
import type { AppRoot } from "@fungi.computer/agar";
import type { Disposer } from "@fungi.computer/agar";

/** The App connection state passed to `mountApp`'s `render` callback:
 * `live` once connected, or `connecting`/`standalone`/`ended` while there
 * is no usable App. An embedded page whose handshake fails is `not-hosted`,
 * never standalone; Agar also renders that failure visibly. */
export type AppMountState = Readonly<
  | { app: AppRoot; status: "live" }
  | { app: null; status: "connecting" | "standalone" | "ended" }
  | { app: null; status: "not-hosted"; error: AppError }
>;

/** Options passed to `mountApp`. */
export type AppMountOptions = Readonly<{
  /** App name used when reporting a failed host connection. */
  name: string;
  /** The caller owns the cache and its query policy. */
  queryClient?: QueryClient;
  /**
   * The App draws a failed host connection (`not-hosted`) itself, naming its
   * cause and offering Retry, so Agar's generic line is not drawn as well.
   */
  drawsHostFailure?: boolean;
}>;

/** Own this page's React root, authenticated App connection and host theme. */
export function mountApp(
  element: HTMLElement,
  options: AppMountOptions,
  render: (state: AppMountState) => ReactNode,
): Disposer {
  element.style.isolation = "isolate";
  const root = createRoot(element);
  const controller = new AbortController();
  const themeRoot = element.ownerDocument.documentElement;
  const previousTheme = getTheme(themeRoot);
  let mounted: AppRoot | undefined;
  let releaseTheme: Disposer | undefined;
  let releaseLifecycle: Disposer | undefined;
  let themed = false;
  const publish = (state: AppMountState) => {
    const view = createElement(AppView, {
      state,
      render,
      showHostFailure: options.drawsHostFailure !== true,
    });
    root.render(
      options.queryClient
        ? createElement(
            QueryClientProvider,
            { client: options.queryClient },
            view,
          )
        : view,
    );
  };
  const releaseConnection = () => {
    releaseLifecycle?.();
    releaseLifecycle = undefined;
    releaseTheme?.();
    releaseTheme = undefined;
    const connection = mounted;
    mounted = undefined;
    connection?.dispose();
    if (themed) {
      if (previousTheme === null) themeRoot.removeAttribute("data-theme");
      else applyTheme(previousTheme, themeRoot);
      themed = false;
    }
  };
  const { defaultView } = element.ownerDocument;
  performance.mark("fungi.app-open.react-root-render-start");
  if (!defaultView) {
    publish({
      app: null,
      status: "not-hosted",
      error: new AppError("The App document has no window", {
        code: "DISCONNECTED",
        retryable: false,
      }),
    });
  } else if (defaultView.parent === defaultView) {
    publish({ app: null, status: "standalone" });
  } else {
    publish({ app: null, status: "connecting" });
    void connectApp({
      host: "parent",
      signal: controller.signal,
    })
      .then((app) => {
        if (controller.signal.aborted) {
          app.dispose();
          return;
        }
        mounted = app;
        const onLifecycle = () => {
          const state = app.lifecycle.get();
          if (
            state === "disposing" ||
            state === "disconnected" ||
            state === "disposed"
          ) {
            releaseConnection();
            publish({ app: null, status: "ended" });
            return true;
          }
          return false;
        };
        releaseLifecycle = app.lifecycle.subscribe(onLifecycle);
        if (onLifecycle()) return;
        themed = true;
        applyTheme(app.theme.get(), themeRoot);
        releaseTheme = app.theme.subscribe((theme) => {
          applyTheme(theme, themeRoot);
        });
        publish({ app, status: "live" });
      })
      .catch((cause: unknown) => {
        if (
          controller.signal.aborted &&
          cause instanceof AppError &&
          cause.code === "CANCELLED"
        )
          return;
        console.error(`${options.name} host connection failed`, cause);
        releaseConnection();
        if (!controller.signal.aborted)
          publish({
            app: null,
            status: "not-hosted",
            error:
              cause instanceof AppError
                ? cause
                : new AppError("The App host is unavailable", {
                    cause,
                    code: "HOST_FAILURE",
                    retryable: true,
                  }),
          });
      });
  }
  return () => {
    if (controller.signal.aborted) return;
    controller.abort();
    root.unmount();
    releaseConnection();
  };
}

function AppView({
  state,
  render,
  showHostFailure,
}: {
  state: AppMountState;
  render: (state: AppMountState) => ReactNode;
  showHostFailure: boolean;
}): ReactNode {
  useLayoutEffect(() => {
    performance.mark("fungi.app-open.react-initial-commit");
  }, []);
  useLayoutEffect(() => {
    if (state.app) performance.mark("fungi.app-open.react-connected-commit");
  }, [state.app]);
  return createElement(
    Fragment,
    null,
    state.status === "not-hosted" && showHostFailure
      ? createElement(
          "p",
          { role: "alert" },
          "App host connection unavailable. Open this App through its host to try again.",
        )
      : null,
    render(state),
  );
}
