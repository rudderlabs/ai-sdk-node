#!/usr/bin/env node
import { run } from './check/index.js';

process.exitCode = run(process.argv.slice(2), process.stdout, process.stderr);
