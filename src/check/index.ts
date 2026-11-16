/**
 * Migration check for apps that move their own AI events to `@rudderstack/ai`:
 *
 *     npx @rudderstack/ai check events.jsonl --expect-legacy chatTurnCompleted --expect-joins
 *     npx @rudderstack/ai what-changes before.jsonl after.jsonl
 *
 * `check` validates a JSONL capture (written by `Recorder` from `@rudderstack/ai/testing`) against the
 * AI events spec this package emits and the browser-event schema, and checks legacy events, the AI
 * events switch, client/server joins and app-caught failures. Exit code 0: pass, 1: a check failed,
 * 2: bad usage or an unreadable file. `what-changes` prints a redacted before/after diff of two
 * captures for a PR description. The Python (`python -m rudderstack.ai.check`) and Go (`aicheck`)
 * checkers print the same lines. No production entry imports this module.
 */
import { CaptureError, load } from './capture.js';
import { check, type Options } from './events.js';
import { bundled, CLIENT_FILE, loadSchema, SchemaError, Schemas, SPEC_FILE } from './schema.js';
import { whatChanges } from './what-changes.js';
import { captureContentOf, type CaptureContent } from '../core/capture.js';

/** Where the checker prints. */
export interface Output {
  write(text: string): unknown;
}

export const USAGE = `usage: npx @rudderstack/ai check <events.jsonl> [flags]
       npx @rudderstack/ai what-changes <before.jsonl> <after.jsonl>

check flags (repeat the list flags once per value):
  --spec <file>                 AI events spec schema (default: the one this SDK emits)
  --client-schema <file>        browser AI events schema (default: the one shipped with this SDK)
  --capture-content             the plan sets capture_content: true
  --capture-policy <json>       the plan's capture_content object, snake_case keys
                                ({"default": false, "call_reason": true}); over --capture-content
  --expect-legacy <event>       legacy event that must still be sent
  --absent <event>              legacy event that must not appear (its switch is off)
  --no-ai-events                captured with the AI events switch off: no AI event may appear
  --feature <value>             allowed feature values
  --surface <value>             allowed surface values
  --user-id <id>                userId expected on user-triggered server prompts and answers, and on server
                                feedback that carries one
  --mcp-user-id <id>            userId every MCP event carries: the authenticated subject
  --mcp-anonymous               the MCP server runs without auth: MCP events carry no userId and
                                anonymousId ai_system (not with --mcp-user-id)
  --expect-session              user-triggered server prompts and answers carry context.sessionId
  --expect-joins                the browser was driven with the server's IDs: every client/server gap fails
  --client-surface <[feature:]surface>
                                a surface (of one feature, or all) with a browser client: only its turns
                                need client copies
  --client-opt-out <copy>       client_prompt, client_response, client_feedback or server_feedback:
                                a copy the plan opts out of (fails if sent)
  --feedback-endpoint <[[feature:]surface:]type>
                                action_type with a planned endpoint: its browser copy needs a server one on
                                the turns of that feature and surface (all, when left out)
  --failed-interaction <id>     interaction the app failed and caught: its answer must report the failure
  --mcp-server <name>           allowed MCP server_name values
  --mcp-intent <[server:]intent>
                                allowed opt-in request_context intents (off by default; other is implied); without a server name
                                allowed on every server

exit code: 0 pass, 1 a check failed, 2 bad usage or an unreadable file
`;

type Kind = 'flag' | 'value' | 'list';
const CHECK_FLAGS: Record<string, Kind> = {
  '--spec': 'value',
  '--client-schema': 'value',
  '--user-id': 'value',
  '--mcp-user-id': 'value',
  '--capture-content': 'flag',
  '--capture-policy': 'value',
  '--no-ai-events': 'flag',
  '--expect-session': 'flag',
  '--expect-joins': 'flag',
  '--mcp-anonymous': 'flag',
  '--expect-legacy': 'list',
  '--absent': 'list',
  '--feature': 'list',
  '--surface': 'list',
  '--failed-interaction': 'list',
  '--mcp-server': 'list',
  '--mcp-intent': 'list',
  '--client-surface': 'list',
  '--client-opt-out': 'list',
  '--feedback-endpoint': 'list',
};
const CHOICES: Record<string, string[]> = {
  '--client-opt-out': ['client_prompt', 'client_response', 'client_feedback', 'server_feedback'],
};
// argparse treats these as positionals, not unknown options (Python's \d is any Unicode digit).
const NEGATIVE_NUMBER = /^-\p{Nd}+\n?$|^-\p{Nd}*\.\p{Nd}+\n?$/u;

class UsageError extends Error {}

interface Parsed {
  positionals: string[];
  flags: Set<string>;
  values: Map<string, string>;
  lists: Map<string, string[]>;
}

/** An option argument: its flag and kind (null when unknown) and the value given after `=`. */
interface Option {
  flag: string;
  kind: Kind | null;
  explicit: string | null;
}

/**
 * Python argparse's parse of `args` (add_help=False, allow_abbrev=False), so exactly the same command
 * lines pass: options and positionals in any order, `--` ending the options, `--flag=value`.
 */
function parse(args: string[], flags: Record<string, Kind>, positionalCount: number): Parsed {
  const kindOf = (flag: string) => (Object.hasOwn(flags, flag) ? (flags[flag] ?? null) : null);
  const option = (arg: string): Option | null => {
    if (!arg.startsWith('-') || arg === '-') return null;
    if (kindOf(arg)) return { flag: arg, kind: kindOf(arg), explicit: null };
    const eq = arg.indexOf('=');
    const flag = arg.slice(0, eq);
    if (eq >= 0 && kindOf(flag)) return { flag, kind: kindOf(flag), explicit: arg.slice(eq + 1) };
    if (NEGATIVE_NUMBER.test(arg) || arg.includes(' ')) return null;
    return { flag: arg, kind: null, explicit: null }; // an unknown option
  };
  // 'O' an option, 'A' an argument, '-' the first '--' (everything after it is an argument)
  const options = new Map<number, Option>();
  let pattern = '';
  for (const [i, arg] of args.entries()) {
    if (pattern.includes('-')) pattern += 'A';
    else if (arg === '--') pattern += '-';
    else {
      const found = option(arg);
      if (found) options.set(i, found);
      pattern += found ? 'O' : 'A';
    }
  }
  const parsed: Parsed = { positionals: [], flags: new Set(), values: new Map(), lists: new Map() };
  const extras: string[] = [];
  const consumePositionals = (start: number): number => {
    for (let n = positionalCount - parsed.positionals.length; n > 0; n--) {
      const m = new RegExp(`^${'(-*A-*)'.repeat(n)}`).exec(pattern.slice(start));
      if (!m) continue;
      for (const group of m.slice(1)) {
        const taken = args.slice(start, start + group.length);
        if (group.includes('-')) taken.splice(taken.indexOf('--'), 1);
        parsed.positionals.push(...taken);
        start += group.length;
      }
      return start;
    }
    return start;
  };
  const consumeOptional = (start: number, { flag, kind, explicit }: Option): number => {
    if (kind === null) {
      extras.push(flag);
      return start + 1;
    }
    if (kind === 'flag') {
      if (explicit !== null) throw new UsageError(`argument ${flag}: ignored explicit argument`);
      parsed.flags.add(flag);
      return start + 1;
    }
    let value = explicit;
    let stop = start + 1;
    if (value === null && pattern[stop] === 'A') value = args[stop++] ?? null;
    if (value === null) throw new UsageError(`argument ${flag}: expected one argument`);
    const choices = CHOICES[flag];
    if (choices && !choices.includes(value)) {
      throw new UsageError(`argument ${flag}: invalid choice: ${value}`);
    }
    if (kind === 'list') parsed.lists.set(flag, [...(parsed.lists.get(flag) ?? []), value]);
    else parsed.values.set(flag, value);
    return stop;
  };

  let start = 0;
  const last = Math.max(-1, ...options.keys());
  while (start <= last) {
    const next = Math.min(...[...options.keys()].filter((i) => i >= start));
    if (start !== next) {
      const end = consumePositionals(start);
      if (end > start) {
        start = end;
        continue;
      }
    }
    if (!options.has(start)) {
      extras.push(...args.slice(start, next));
      start = next;
    }
    const found = options.get(start);
    if (found) start = consumeOptional(start, found);
  }
  extras.push(...args.slice(consumePositionals(start)));
  if (parsed.positionals.length < positionalCount) throw new UsageError('missing arguments');
  if (extras.length) throw new UsageError(`unrecognized arguments: ${extras.join(' ')}`);
  return parsed;
}

const camel = (key: string) => key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/** `--capture-policy` JSON (snake_case keys, as in the AI events plan) as a capture policy. */
function capturePolicyOf(json: string | undefined): CaptureContent | null {
  if (json === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    const policy =
      typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? Object.fromEntries(
            Object.entries(parsed).map(([k, v]) => [
              camel(k),
              k === 'spans' && typeof v === 'object' && v !== null
                ? Object.fromEntries(
                    Object.entries(v as Record<string, unknown>).map(([s, b]) => [camel(s), b]),
                  )
                : (v as unknown),
            ]),
          )
        : parsed;
    return captureContentOf(policy) ?? null;
  } catch (error) {
    throw new UsageError(
      `argument --capture-policy: ${error instanceof Error ? error.message : 'invalid JSON'}`,
    );
  }
}

function options({ flags, values, lists }: Parsed): Options {
  const list = (flag: string) => lists.get(flag) ?? [];
  return {
    captureContent: flags.has('--capture-content'),
    capturePolicy: capturePolicyOf(values.get('--capture-policy')),
    expectLegacy: list('--expect-legacy'),
    noAiEvents: flags.has('--no-ai-events'),
    absent: list('--absent'),
    feature: list('--feature'),
    surface: list('--surface'),
    userId: values.get('--user-id') ?? null,
    mcpUserId: values.get('--mcp-user-id') ?? null,
    mcpAnonymous: flags.has('--mcp-anonymous'),
    expectSession: flags.has('--expect-session'),
    expectJoins: flags.has('--expect-joins'),
    clientSurface: list('--client-surface'),
    clientOptOut: list('--client-opt-out'),
    feedbackEndpoint: list('--feedback-endpoint'),
    failedInteraction: list('--failed-interaction'),
    mcpServer: list('--mcp-server'),
    mcpIntent: list('--mcp-intent'),
  };
}

/** Runs the checker with command-line arguments (without the program name); returns the exit code. */
export function run(argv: readonly string[], stdout: Output, stderr: Output): number {
  const args = [...argv];
  if (args.some((a) => a === '-h' || a === '--help')) {
    stdout.write(USAGE);
    return 0;
  }
  let out = '';
  const print = (line: string) => (out += line + '\n');
  try {
    let code: number;
    if (args[0] === 'what-changes') {
      const [before = '', after = ''] = parse(args.slice(1), {}, 2).positionals;
      code = whatChanges(load(before), load(after), print);
    } else if (args[0] === 'check') {
      const parsed = parse(args.slice(1), CHECK_FLAGS, 1);
      if (parsed.flags.has('--mcp-anonymous') && parsed.values.has('--mcp-user-id')) {
        throw new UsageError('argument --mcp-anonymous: not allowed with argument --mcp-user-id');
      }
      const events = load(parsed.positionals[0] ?? '');
      const specPath = parsed.values.get('--spec') ?? bundled(SPEC_FILE);
      const clientPath = parsed.values.get('--client-schema') ?? bundled(CLIENT_FILE);
      const spec = loadSchema(specPath);
      const client = loadSchema(clientPath);
      const paths = new Map([
        [spec.get('$id') as string, specPath],
        [client.get('$id') as string, clientPath],
      ]);
      code = check(events, new Schemas(spec, client, paths), options(parsed), print);
    } else {
      throw new UsageError(args.length ? `unknown command ${args[0] ?? ''}` : 'no command');
    }
    stdout.write(out);
    return code;
  } catch (err) {
    if (err instanceof UsageError) stderr.write(`error: ${err.message}\n${USAGE}`);
    else if (err instanceof CaptureError || err instanceof SchemaError)
      stderr.write(`error: ${err.message}\n`);
    else throw err;
    return 2;
  }
}
