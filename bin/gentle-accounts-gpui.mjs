#!/usr/bin/env node
// Optional launcher for GPUI; real gentle-shell handles management commands.
process.env.GENTLE_ACCOUNTS_DESKTOP_ENTRY = "1";
await import("./gentle-accounts.mjs");
