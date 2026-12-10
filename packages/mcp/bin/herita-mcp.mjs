#!/usr/bin/env node
import { runMcpCli } from '../dist/index.js';

const exitCode = await runMcpCli(process.argv.slice(2));
if (exitCode !== 0) {
  process.exitCode = exitCode;
}
