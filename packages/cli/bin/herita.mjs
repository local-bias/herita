#!/usr/bin/env node
import { runCli } from '../dist/index.js';

process.stdout.on('error', (error) => {
  if (error && error.code === 'EPIPE') {
    process.exit(0);
  }
  throw error;
});

const exitCode = await runCli(process.argv.slice(2));
process.exitCode = exitCode;
