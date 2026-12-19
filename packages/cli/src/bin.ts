#!/usr/bin/env node
import { runCli } from "./index.js";

process.exit(runCli(process.argv.slice(2)));
