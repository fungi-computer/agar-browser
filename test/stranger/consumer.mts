import {
  connectApp,
  type ConnectAppOptions,
} from "@fungi.computer/agar-browser";
import {
  mountApp,
  type AppMountOptions,
  type AppMountState,
} from "@fungi.computer/agar-browser/react";
import { createQueryClient } from "@fungi.computer/agar/query";
import { createElement } from "react";

export const connect: (
  options: ConnectAppOptions,
) => ReturnType<typeof connectApp> = connectApp;
export const options: AppMountOptions = {
  name: "Packed consumer",
  queryClient: createQueryClient(),
};
export const render = (state: AppMountState) =>
  createElement("p", null, state.status);
export const mount: typeof mountApp = mountApp;
