#!/usr/bin/env node
// `npx @rudderstack/ai check|what-changes`: the migration check (see src/check/index.ts).
import { run } from './check/index.js';

process.exitCode = run(process.argv.slice(2), process.stdout, process.stderr);
