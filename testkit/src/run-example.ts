// Runs an example app as a real child process, the way a user would start it.

import { spawn, type ChildProcess } from 'node:child_process';

export interface ExampleRun {
  readonly child: ChildProcess;
  /** Everything written to stdout and stderr so far. */
  output(): string;
  /** Resolves with the first match of `pattern` in the output. */
  waitForOutput(pattern: RegExp, timeoutMs?: number): Promise<RegExpMatchArray>;
  /** Resolves with the exit code once the process exits. */
  readonly exited: Promise<number | null>;
  /** Stops the process (SIGTERM) and waits for it to exit. */
  stop(): Promise<number | null>;
}

/**
 * Starts `node <entry> ...args` in `cwd` with `env` added to the current environment; an
 * `undefined` value removes an inherited variable.
 * Example entries are TypeScript run directly by Node's type stripping.
 */
export function runExample(
  entry: string,
  {
    cwd,
    env = {},
    args = [],
  }: { cwd: string; env?: Record<string, string | undefined>; args?: string[] },
): ExampleRun {
  const child = spawn(process.execPath, [entry, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const listeners = new Set<() => void>();
  const append = (chunk: Buffer) => {
    output += chunk.toString('utf8');
    for (const l of listeners) l();
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  return {
    child,
    output: () => output,
    exited,
    waitForOutput(pattern, timeoutMs = 20_000) {
      return new Promise((resolve, reject) => {
        const check = () => {
          const match = output.match(pattern);
          if (match) {
            cleanup();
            resolve(match);
          }
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`timed out waiting for ${String(pattern)}; output:\n${output}`));
        }, timeoutMs);
        const cleanup = () => {
          clearTimeout(timer);
          listeners.delete(check);
        };
        listeners.add(check);
        void exited.then(() => {
          if (listeners.has(check)) {
            check();
            if (listeners.has(check)) {
              cleanup();
              reject(new Error(`process exited before ${String(pattern)}; output:\n${output}`));
            }
          }
        });
        check();
      });
    },
    async stop() {
      if (child.exitCode === null) child.kill('SIGTERM');
      return exited;
    },
  };
}

/**
 * Environment that points an example at the mock LLM server and the mock data plane
 * instead of the real APIs. Variable names match the examples' `.env.example`.
 */
export function mockEnv(
  llm: { openaiBaseUrl: string; anthropicBaseUrl: string; googleBaseUrl: string },
  dataPlane: { url: string },
): Record<string, string> {
  return {
    OPENAI_API_KEY: 'test-openai-key',
    OPENAI_BASE_URL: llm.openaiBaseUrl,
    ANTHROPIC_API_KEY: 'test-anthropic-key',
    ANTHROPIC_BASE_URL: llm.anthropicBaseUrl,
    GEMINI_API_KEY: 'test-gemini-key',
    GEMINI_BASE_URL: llm.googleBaseUrl,
    RUDDERSTACK_WRITE_KEY: 'test-write-key',
    RUDDERSTACK_DATA_PLANE_URL: dataPlane.url,
    // Keeps the Claude Code process from calling anything but the mock API.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    // 0.3.304+ defers MCP tools behind ToolSearch, which the mock LLM never calls.
    ENABLE_TOOL_SEARCH: 'false',
  };
}
