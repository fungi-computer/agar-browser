# Connect a browser App

The root entry connects an App page to its authenticated host. `/react` owns
React mounting and accepts the caller's QueryClient. Use Agar's existing
`/react` hooks and `/query` helpers inside the mounted page.

The host stays in `@fungi.computer/agar/host`. Both sides use Agar's shared
`/host-contract` decoders and RPC lifetimes. Closing the page releases the
connection, browser listeners and mounted React root.
