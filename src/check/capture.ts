/** Reading JSONL captures, with the same rules in every AI SDK's checker. */
import { readFileSync } from 'node:fs';
import { isObject, parseJson, truthy, type JsonObject } from './json.js';

const LINE_BREAK = /\r\n|\r|\n/;
const BLANK = /^[ \t\f\v]*$/;

/** A capture or schema that cannot be read: exit code 2. */
export class CaptureError extends Error {}

/** UTF-8 text of a file, the byte order mark kept (Python's `bytes.decode('utf-8')`). */
export function readText(path: string): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
}

/** Every JSON object in a JSONL file, in order; blank lines are skipped. */
export function load(path: string): JsonObject[] {
  let text: string;
  try {
    text = readText(path);
  } catch {
    throw new CaptureError(`${path}: cannot read file`);
  }
  const messages: JsonObject[] = [];
  text.split(LINE_BREAK).forEach((line, index) => {
    if (BLANK.test(line)) return;
    let message;
    try {
      message = parseJson(line);
    } catch {
      throw new CaptureError(`${path}:${index + 1}: not valid JSON`);
    }
    if (!isObject(message)) throw new CaptureError(`${path}:${index + 1}: not a JSON object`);
    messages.push(message);
  });
  return messages;
}

/** Track calls with an event name; messages without `type` are track calls. */
export function tracks(messages: JsonObject[]): JsonObject[] {
  return messages.filter((m) => {
    const event = m.get('event');
    return (
      (!m.has('type') || m.get('type') === 'track') && typeof event === 'string' && truthy(event)
    );
  });
}
