#!/usr/bin/env node
import { runCli } from "./index.js";

// Node calls its own SQLite module experimental on every run. Agents read stderr, so leave only what is ours.
const emitWarning = process.emitWarning.bind(process) as (...args: unknown[]) => void;
process.emitWarning = ((...args: unknown[]) => {
  if (!String(args[0]).startsWith("SQLite is an experimental feature")) emitWarning(...args);
}) as typeof process.emitWarning;

process.exit(await runCli(process.argv.slice(2)));
