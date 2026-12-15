// Writes spec/model-prices-v1.json, the default model price table, from pydantic's genai-prices
// (MIT, see THIRD-PARTY-NOTICES) at a pinned commit.
// Run: node scripts/seed-model-prices.mjs [--commit <sha>] [--as-of YYYY-MM-DD]
// Without --commit it reuses the commit already in the file; the same commit and --as-of always
// give byte-identical output. Prices are those in force on --as-of (default: today, UTC).
import { readFileSync, writeFileSync } from 'node:fs';

const OUT = new URL('../spec/model-prices-v1.json', import.meta.url);
const SOURCE = {
  name: 'genai-prices',
  url: 'https://github.com/pydantic/genai-prices',
  license: 'MIT',
  copyright: 'Copyright (c) Pydantic Services Inc. 2025 to present',
};

// genai-prices provider id -> SDK provider labels. Gateways and routers report their own cost.
const PROVIDERS = {
  openai: ['openai'],
  anthropic: ['anthropic'],
  google: ['gcp.gemini', 'gcp.vertex_ai'],
  aws: ['aws.bedrock'],
  azure: ['azure.ai.openai'],
  mistral: ['mistral'],
  'x-ai': ['xai'],
  deepseek: ['deepseek'],
  cohere: ['cohere'],
  groq: ['groq'],
};
// Mainly non-text models, by id.
const NON_TEXT =
  /audio|realtime|tts|transcribe|whisper|image|dall-e|embed|moderation|sonic|(?:^|[^a-z0-9])live(?:$|[^a-z0-9])/;
// SDK service tier -> genai-prices `price_variants` contexts, first usable one wins. The SDK
// normalises `priority` to `fast` (Anthropic's `speed: fast` too) and `processing: batch` to `batch`.
const TIER_CONTEXTS = [
  ['batch', [{ processing: 'batch' }]],
  ['flex', [{ service_tier: 'flex' }]],
  ['fast', [{ service_tier: 'priority' }, { service_tier: 'fast' }, { speed: 'fast' }]],
];
// Keep in step with SERVICE_TIERS in src/core/constants.ts.
const SERVICE_TIERS = new Set(['batch', 'flex', 'standard', 'fast', 'other']);
const BEDROCK_GLOBAL = 'global.';
const BEDROCK_REGIONAL = 'regional.';
// The December 1 Gemini API reroutes explicitly leave Vertex AI pricing unchanged.
const VERTEX_PRICE_CUTOFFS = new Map([
  ['gemini-2.5-flash', new Date('2026-11-30')],
  ['gemini-2.5-pro', new Date('2026-11-30')],
]);

const round8 = (n) => Math.round(n * 1e8) / 1e8;
const ratio6 = (n) => Math.round(n * 1e6) / 1e6;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const base = (v) => (v !== null && typeof v === 'object' ? v.base : v);
const warn = (msg) => console.error(`warning: ${msg}`);

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    if ((name !== '--commit' && name !== '--as-of') || argv[i + 1] === undefined) {
      throw new Error('usage: seed-model-prices.mjs [--commit <sha>] [--as-of YYYY-MM-DD]');
    }
    args[name.slice(2)] = argv[i + 1];
  }
  return args;
}

/** Every `equals` and `starts_with` value of a match clause, through `or`; other clauses are ignored. */
function matchKeys(clause, out = []) {
  if (!clause) return out;
  if ('or' in clause) for (const c of clause.or) matchKeys(c, out);
  else if ('equals' in clause) out.push(clause.equals);
  else if ('starts_with' in clause) out.push(clause.starts_with);
  return out;
}

const secondsOf = (t) => {
  const [h, m, sec] = t.replace('Z', '').split(':').map(Number);
  return h * 3600 + m * 60 + (sec || 0);
};

/** Whether a constraint holds on `asOf` at UTC minute `minute`; time of day never holds without one. */
function active(constraint, asOf, minute) {
  if (!constraint) return true;
  if ('start_date' in constraint) return new Date(constraint.start_date) <= asOf;
  if ('start_time' in constraint) {
    if (minute === undefined) return false;
    const [start, end, now] = [
      secondsOf(constraint.start_time),
      secondsOf(constraint.end_time),
      minute * 60,
    ];
    return end < start ? now >= start || now < end : now >= start && now < end;
  }
  throw new Error(`unknown price constraint ${JSON.stringify(constraint)}`);
}

/**
 * The conditional price in force for the largest share of the UTC day on `asOf` (genai-prices picks
 * the last entry in force at each moment); on a tie the later entry. Undefined when none is in force.
 */
function standardPrices(model, asOf) {
  if (!Array.isArray(model.prices)) return model.prices;
  const minutes = new Map();
  for (let minute = 0; minute < 1440; minute++) {
    const entry = model.prices.findLast((e) => active(e.constraint, asOf, minute));
    if (entry) minutes.set(entry, (minutes.get(entry) ?? 0) + 1);
  }
  let best;
  for (const entry of model.prices) {
    if (minutes.has(entry) && (!best || minutes.get(entry) >= minutes.get(best))) best = entry;
  }
  return best?.prices;
}

/** The standard prices with the first in-force value per key of every variant matching `context`. */
function variantPrices(model, standard, context, asOf) {
  const overrides = {};
  for (const variant of model.price_variants ?? []) {
    if (!active(variant.constraint, asOf)) continue;
    if (!Object.entries(variant.when).every(([k, v]) => context[k] === v)) continue;
    for (const [key, price] of Object.entries(variant.prices)) {
      if (price != null && !(key in overrides)) overrides[key] = price;
    }
  }
  return Object.keys(overrides).length ? { ...standard, ...overrides } : undefined;
}

const RATE_KEYS = {
  input_per_mtok: ['input_mtok'],
  output_per_mtok: ['output_mtok'],
  cached_input_per_mtok: ['cache_read_mtok'],
  cache_write_per_mtok: ['cache_write_mtok', 'cache_write_5m_mtok'],
  cache_write_1h_per_mtok: ['cache_write_1h_mtok'],
};
const sourceKey = (prices, field) => RATE_KEYS[field].find((k) => prices[k] != null);

/** Flat rates by SDK field (a tiered rate gives its base). */
function rates(prices, tier) {
  const out = {};
  for (const field of Object.keys(RATE_KEYS)) {
    const key = sourceKey(prices, field);
    if (key === undefined) continue;
    const v = tier ? (prices[key]?.tiers?.[0]?.price ?? prices[key]) : base(prices[key]);
    out[field] = v;
  }
  return out;
}

/**
 * `long_context` from a model whose tiered rates share one tier and one start; `null` when none is
 * tiered, `'skip'` when the tiers are not that simple. genai-prices charges every token at the
 * tier's rate once the call's total input tokens are > `start`, which is the SDK's rule.
 */
function longContext(prices) {
  const starts = new Set();
  for (const field of Object.keys(RATE_KEYS)) {
    const key = sourceKey(prices, field);
    const v = key && prices[key];
    if (v === undefined || typeof v !== 'object') continue;
    if (v.tiers.length !== 1) return 'skip';
    starts.add(v.tiers[0].start);
  }
  if (starts.size === 0) return null;
  if (starts.size > 1) return 'skip';
  const { input_per_mtok, output_per_mtok, ...rest } = rates(prices, true);
  return {
    threshold_tokens: [...starts][0],
    input_per_mtok,
    output_per_mtok,
    ...rest,
  };
}

/** Variant rates as a multiple of the standard ones, or undefined when input and output disagree. */
function multiplier(standard, variant) {
  const [s, v] = [rates(standard), rates(variant)];
  if (!(s.input_per_mtok > 0) || !(s.output_per_mtok > 0)) return undefined;
  const m = v.input_per_mtok / s.input_per_mtok;
  if (!Number.isFinite(m) || ratio6(v.output_per_mtok / s.output_per_mtok) !== ratio6(m))
    return undefined;
  return round8(m);
}

/** One table entry for a model, `undefined` when it has no text rates, or a reason string to skip. */
function convert(model, asOf, stats) {
  const standard = standardPrices(model, asOf);
  if (!standard) return { skip: 'no price in force' };
  const flat = rates(standard);
  if (flat.input_per_mtok === undefined || flat.output_per_mtok === undefined)
    return { skip: 'no input or output rate' };
  const entry = { ...flat };
  const tierMultipliers = {};
  for (const [tier, contexts] of TIER_CONTEXTS) {
    let found = false;
    for (const context of contexts) {
      const variant = variantPrices(model, standard, context, asOf);
      if (!variant) continue;
      found = true;
      const m = multiplier(standard, variant);
      if (m === undefined) continue;
      if (m !== 1) tierMultipliers[tier] = m;
      found = 'ok';
      break;
    }
    if (found === true) stats.tierSkipped.push(`${model.id} (${tier})`);
  }
  if (Object.keys(tierMultipliers).length) entry.tier_multipliers = tierMultipliers;
  const lc = longContext(standard);
  if (lc === 'skip') return { skip: 'tiers not one shared start' };
  if (lc) entry.long_context = lc;
  if (standard.web_searches_kcount != null) {
    const perCall = round8(base(standard.web_searches_kcount) / 1000);
    entry.server_tool_per_call = { web_search: perCall };
  }
  return { entry };
}

/** Table keys of a model: its id plus every equals / starts_with value, lower-cased. */
function modelKeys(model) {
  const keys = new Map([[model.id.toLowerCase(), true]]);
  for (const k of matchKeys(model.match))
    if (!keys.has(k.toLowerCase())) keys.set(k.toLowerCase(), false);
  return keys;
}

/**
 * Bedrock ids are `global.<vendor>.<model>` or `regional.<vendor>.<model>` (a naming convention here,
 * not a real prefix). With both, the global price is keyed `global.<vendor>.<model>` and the regional
 * one `<vendor>.<model>`; with one, it is keyed `<vendor>.<model>`. Keys stay under the vendor prefix:
 * a bare `claude-...` or an inference-profile-prefixed key would match other vendors' or regions' calls.
 */
function bedrockKeys(model, scopes) {
  const id = model.id.toLowerCase();
  const scope = [BEDROCK_GLOBAL, BEDROCK_REGIONAL].find((s) => id.startsWith(s)) ?? '';
  const name = id.slice(scope.length);
  const vendor = name.slice(0, name.indexOf('.') + 1);
  const peers = scopes.get(name);
  const prefix = scope === BEDROCK_GLOBAL && peers.size > 1 ? BEDROCK_GLOBAL : '';
  const keys = new Map();
  for (const [raw, isId] of modelKeys(model)) {
    const bare = raw.startsWith(BEDROCK_GLOBAL) ? raw.slice(BEDROCK_GLOBAL.length) : raw;
    const unscoped = bare.startsWith(BEDROCK_REGIONAL) ? bare.slice(BEDROCK_REGIONAL.length) : bare;
    if (unscoped.startsWith(vendor)) keys.set(prefix + unscoped, isId);
  }
  const regional = peers.get(BEDROCK_REGIONAL);
  if (prefix && regional) {
    for (const [key] of bedrockKeys(regional, scopes)) {
      if (!keys.has(prefix + key)) keys.set(prefix + key, false);
    }
  }
  return keys;
}

/** The global / regional / plain entries for each Bedrock model name. */
function bedrockScopes(models) {
  const scopes = new Map();
  for (const model of models) {
    const lower = model.id.toLowerCase();
    const scope = [BEDROCK_GLOBAL, BEDROCK_REGIONAL].find((s) => lower.startsWith(s)) ?? '';
    const name = lower.slice(scope.length);
    scopes.set(name, (scopes.get(name) ?? new Map()).set(scope, model));
  }
  return scopes;
}

const num = (n) => {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw new Error(`bad number ${n}`);
  return JSON.stringify(n);
};
const compact = (v) =>
  v !== null && typeof v === 'object'
    ? `{${Object.entries(v)
        .map(([k, x]) => `${JSON.stringify(k)}: ${compact(x)}`)
        .join(', ')}}`
    : typeof v === 'number'
      ? num(v)
      : JSON.stringify(v);

/** The same checks `registerPrice` applies, so a bad row fails the run rather than the SDK's first call. */
function validate(entry) {
  const where = `${entry.provider}/${entry.model}`;
  const fail = (what) => {
    throw new Error(`invalid price for ${where}: ${what}`);
  };
  const rate = (v, what) => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0)
      fail(`${what} must be a number >= 0`);
  };
  if (!entry.provider || !entry.model) fail('provider and model are required');
  rate(entry.input_per_mtok, 'input_per_mtok');
  rate(entry.output_per_mtok, 'output_per_mtok');
  for (const f of ['cached_input_per_mtok', 'cache_write_per_mtok', 'cache_write_1h_per_mtok'])
    if (entry[f] !== undefined) rate(entry[f], f);
  for (const [tier, m] of Object.entries(entry.tier_multipliers ?? {})) {
    if (!SERVICE_TIERS.has(tier)) fail(`unknown service tier ${tier}`);
    rate(m, `tier_multipliers.${tier}`);
  }
  const lc = entry.long_context;
  if (lc) {
    rate(lc.threshold_tokens, 'long_context.threshold_tokens');
    rate(lc.input_per_mtok, 'long_context.input_per_mtok');
    rate(lc.output_per_mtok, 'long_context.output_per_mtok');
    for (const f of ['cached_input_per_mtok', 'cache_write_per_mtok', 'cache_write_1h_per_mtok'])
      if (lc[f] !== undefined) rate(lc[f], `long_context.${f}`);
  }
  for (const [kind, v] of Object.entries(entry.server_tool_per_call ?? {}))
    rate(v, `server_tool_per_call.${kind}`);
}

const ORDER = [
  'provider',
  'model',
  'input_per_mtok',
  'output_per_mtok',
  'cached_input_per_mtok',
  'cache_write_per_mtok',
  'cache_write_1h_per_mtok',
  'tier_multipliers',
  'long_context',
  'server_tool_per_call',
];

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const commit = args.commit ?? JSON.parse(readFileSync(OUT, 'utf8')).source.commit;
  const asOfDate = args['as-of'] ?? new Date().toISOString().slice(0, 10);
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`commit must be a full sha: ${commit}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOfDate) || Number.isNaN(Date.parse(asOfDate)))
    throw new Error(`--as-of must be YYYY-MM-DD: ${asOfDate}`);
  const asOf = new Date(asOfDate);

  const url = `https://raw.githubusercontent.com/pydantic/genai-prices/${commit}/prices/new_data/v2/data.json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const providers = await res.json();

  const rows = new Map(); // `${provider}|${key}` -> { entry, isId, modelId }
  const stats = { skipped: new Map(), tierSkipped: [] };
  const skip = (reason, id) => {
    if (!stats.skipped.has(reason)) stats.skipped.set(reason, []);
    stats.skipped.get(reason).push(id);
  };
  for (const [sourceId, labels] of Object.entries(PROVIDERS)) {
    const source = providers.find((p) => p.id === sourceId);
    if (!source) throw new Error(`genai-prices has no provider ${sourceId}`);
    const scopes = sourceId === 'aws' ? bedrockScopes(source.models) : undefined;
    // Azure OpenAI serves OpenAI's models: those Azure does not define take OpenAI's price.
    const fallback = sourceId === 'azure' ? providers.find((p) => p.id === 'openai').models : [];
    const models = [...source.models.map((m) => [m, false]), ...fallback.map((m) => [m, true])];
    for (const [model, isFallback] of models) {
      if (NON_TEXT.test(model.id.toLowerCase())) {
        skip('non-text model id', `${sourceId}/${model.id}`);
        continue;
      }
      const { entry, skip: reason } = convert(model, asOf, stats);
      if (reason) {
        skip(reason, `${sourceId}/${model.id}`);
        continue;
      }
      const keys = scopes ? bedrockKeys(model, scopes) : modelKeys(model);
      for (const label of labels) {
        // The Gemini API serves Gemini and Gemma only; Vertex AI also serves partner models.
        if (label === 'gcp.gemini' && !/^(gemini|gemma)/.test(model.id.toLowerCase())) continue;
        const cutoff = label === 'gcp.vertex_ai' ? VERTEX_PRICE_CUTOFFS.get(model.id) : undefined;
        const rates = cutoff && cutoff < asOf ? convert(model, cutoff, stats).entry : entry;
        if (!rates) continue;
        for (const [key, isId] of keys) {
          if (NON_TEXT.test(key) || /[-@:._]$|^ft:/.test(key)) continue;
          const slot = `${label}|${key}`;
          const prior = rows.get(slot);
          if (prior && isFallback) continue;
          if (prior) {
            warn(`${label} ${key}: ${prior.modelId} and ${model.id} share a key`);
            if (prior.isId || !isId) continue;
          }
          rows.set(slot, {
            entry: { provider: label, model: key, ...rates },
            isId,
            modelId: model.id,
          });
        }
      }
    }
  }

  const entries = [...rows.values()].map((r) => r.entry);
  entries.sort((a, b) => cmp(a.provider, b.provider) || cmp(a.model, b.model));
  const lines = entries.map((e) => {
    validate(e);
    const ordered = Object.fromEntries(
      ORDER.filter((k) => e[k] !== undefined).map((k) => [k, e[k]]),
    );
    return `    ${compact(ordered)}`;
  });
  const source = { ...SOURCE, commit, prices_as_of: asOfDate };
  const sourceLines = ['name', 'url', 'commit', 'license', 'copyright', 'prices_as_of'].map(
    (k) => `    ${JSON.stringify(k)}: ${JSON.stringify(source[k])}`,
  );
  const text = `{\n  "version": 1,\n  "source": {\n${sourceLines.join(',\n')}\n  },\n  "prices": [\n${lines.join(',\n')}\n  ]\n}\n`;
  writeFileSync(OUT, text);

  const perProvider = {};
  for (const e of entries) perProvider[e.provider] = (perProvider[e.provider] ?? 0) + 1;
  console.error(`wrote ${entries.length} prices at ${commit} as of ${asOfDate}`);
  console.error(`per provider: ${JSON.stringify(perProvider)}`);
  for (const [reason, ids] of stats.skipped)
    console.error(`skipped (${reason}): ${ids.length}, e.g. ${ids.slice(0, 4).join(', ')}`);
  if (stats.tierSkipped.length)
    console.error(
      `tier multiplier skipped (input/output ratios differ): ${stats.tierSkipped.join(', ')}`,
    );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
