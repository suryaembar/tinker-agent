import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateReply, riskFlags } from '../extension/lib/validate.js';
import { generate } from '../extension/lib/generate.js';
import { urlMatches, isMatchPattern } from '../extension/lib/matches.js';
import { streamReply, getModel, costOf } from '../extension/lib/providers.js';
import { schemaForModel } from '../extension/lib/schema.js';
import { zip, extensionFiles } from '../extension/lib/export.js';

const good = { name: 'Big text', description: 'Makes text bigger.', matches: ['https://example.com/*'], css: 'p{font-size:2em}', js: '' };
const json = (o = {}) => JSON.stringify({ ...good, ...o });
const gem = getModel('gemini-3.8-flash');
const gpt = getModel('gpt-6-luna');

test('validation accepts a good reply and names each problem', () => {
  assert.equal(validateReply(json()).ok, true);
  const bad = (text, rx) => { const r = validateReply(text); assert.equal(r.ok, false); assert.match(r.errors.join('\n'), rx); return r; };
  assert.equal(bad('{"name":', /Not valid JSON/).jsonOk, false);
  assert.equal(bad(JSON.stringify({ ...good, css: undefined }), /css is missing/).jsonOk, false);
  bad(json({ extra: 1 }), /extra is not an allowed field/);
  bad(JSON.stringify(good).replace('{', '{"__proto__":1,'), /not an allowed field/);
  bad(json({ matches: 'x' }), /matches must be array/);
  bad(json({ css: ' ' }), /both empty/);
  assert.equal(bad(json({ matches: ['example.com'] }), /match pattern/).jsonOk, true);
  bad(json({ js: 'const a = ;' }), /syntax error/);
  assert.match(validateReply('{', { truncated: true }).errors[0], /cut off/);
  assert.equal(validateReply(json({ js: 'if (!x) return; await 1;' })).ok, true);
});

const fake = (...replies) => {
  const calls = [];
  return { calls, stream: async (o) => { calls.push(structuredClone(o.messages)); const text = replies.shift(); o.onText(text); return { text, truncated: false, usage: { input: 10, output: 5 } }; } };
};
test('retries once, sending the validation error back', async () => {
  const f = fake('nope', json());
  const r = await generate({ request: 'x', model: gem, stream: f.stream });
  assert.equal(r.ok, true);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1][1].content, 'nope');
  assert.match(f.calls[1][2].content, /Not valid JSON/);
  assert.deepEqual(r.usage, { input: 20, output: 10 });
});
test('never tries a third time, and does not retry a good reply', async () => {
  const f = fake('a', 'b', json());
  const r = await generate({ request: 'x', model: gem, stream: f.stream });
  assert.equal(r.ok, false); assert.equal(r.spec, null); assert.equal(f.calls.length, 2);
  const g = fake(json());
  await generate({ request: 'x', model: gem, stream: g.stream });
  assert.equal(g.calls.length, 1);
});

test('match patterns', () => {
  for (const p of ['*://*/*', 'https://*.a.com/x*', '<all_urls>', 'http://localhost:3000/*']) assert.ok(isMatchPattern(p), p);
  for (const p of ['a.com', 'https://a.com', 'https://*a.com/*', 'ftp://a.com/*']) assert.ok(!isMatchPattern(p), p);
  assert.ok(urlMatches('https://*.a.com/*', 'https://a.com/'));
  assert.ok(urlMatches('*://*/*', 'http://b.com/q?x=1'));
  assert.ok(!urlMatches('https://*.a.com/*', 'https://nota.com/'));
  assert.ok(!urlMatches('https://a.com/blog/*', 'https://a.com/'));
});

// Serves a body split into tiny chunks, cutting through lines and multi-byte characters.
const withFetch = async (text, run, status = 200) => {
  const real = globalThis.fetch;
  let sent;
  globalThis.fetch = async (url, init) => {
    sent = { url, init, body: JSON.parse(init.body) };
    const bytes = new TextEncoder().encode(text);
    return new Response(new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += 3) c.enqueue(bytes.slice(i, i + 3)); c.close(); } }), { status });
  };
  try { return { result: await run(), sent }; } finally { globalThis.fetch = real; }
};
const ask = (model, seen = []) => streamReply({ model, system: 's', messages: [{ role: 'user', content: 'u' }], apiKey: 'k', onText: (t) => seen.push(t) });

test('Gemini stream: joins chunks, drops thoughts, counts thinking tokens', async () => {
  const ev = (o) => `data: ${JSON.stringify(o)}\r\n\r\n`;
  const seen = [];
  const { result, sent } = await withFetch(
    ev({ candidates: [{ content: { parts: [{ text: 'hmm', thought: true }, { text: '{"é' }] } }] })
    + ev({ candidates: [{ content: { parts: [{ text: '":1}' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, thoughtsTokenCount: 2 } }), () => ask(gem, seen));
  assert.equal(result.text, '{"é":1}');
  assert.deepEqual(seen, ['{"é', '{"é":1}']);
  assert.deepEqual(result.usage, { input: 7, output: 5 });
  assert.ok(!sent.url.includes('key='));
  assert.equal(sent.body.generationConfig.responseMimeType, 'application/json');
});
const gptEnd = (o = {}, type = 'response.completed') => `data: ${JSON.stringify({ type, response: { usage: { input_tokens: 4, output_tokens: 6 }, ...o } })}\n\n`;
const gptText = (delta) => `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta })}\n\n`;
test('GPT stream: joins deltas, sends a strict schema, reports truncation', async () => {
  const { result, sent } = await withFetch(gptText('{"é') + gptText('":1}') + gptEnd(), () => ask(gpt));
  assert.deepEqual(result, { text: '{"é":1}', truncated: false, usage: { input: 4, output: 6 } });
  assert.equal(sent.body.text.format.strict, true);
  assert.equal(sent.body.store, false);
  assert.ok(!('propertyOrdering' in sent.body.text.format.schema));
  const cut = await withFetch(gptText('{') + gptEnd({ incomplete_details: { reason: 'max_output_tokens' } }, 'response.incomplete'), () => ask(gpt));
  assert.equal(cut.result.truncated, true);
  await assert.rejects(withFetch(gptText('{'), () => ask(gpt)), /dropped/);
  await assert.rejects(withFetch(`data: ${JSON.stringify({ type: 'response.refusal.done', refusal: 'no' })}\n\n`, () => ask(gpt)), /declined/);
});
test('provider errors are readable, and dropped streams are not mistaken for replies', async () => {
  await assert.rejects(withFetch('{}', () => ask(gem), 429), /free-tier limit/);
  await assert.rejects(withFetch('{"error":{"message":"Incorrect API key"}}', () => ask(gpt), 401), /Incorrect API key/);
  await assert.rejects(withFetch('data: {"candidates":[{"content":{"parts":[{"text":"{"}]}}]}\n\n', () => ask(gem)), /dropped/);
});

test('cost follows the price change on 1 January 2027', () => {
  const u = { input: 1e6, output: 1e6 };
  assert.equal(costOf(gem, u, Date.UTC(2026, 11, 19)), 4.5);
  assert.equal(costOf(gem, u, Date.UTC(2027, 0, 2)), 9);
  assert.equal(costOf(gpt, u), 0.6);
});
test('model schema has no length limits', () => assert.ok(!/(min|max)Length/.test(JSON.stringify(schemaForModel()))));
test('risk flags', () => {
  assert.equal(riskFlags({ js: 'fetch("/x", {body: document.cookie})' }).length, 2);
  assert.deepEqual(riskFlags({ js: 'document.body.remove()' }), []);
});
test('export is a real zip with a loadable manifest', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'tinker-')), 'x.zip');
  writeFileSync(file, Buffer.from(await zip(extensionFiles({ ...good, js: 'alert("é")' })).arrayBuffer()));
  assert.match(execFileSync('unzip', ['-t', file]).toString(), /No errors/);
  const m = JSON.parse(execFileSync('unzip', ['-p', file, 'manifest.json']));
  assert.deepEqual(m.content_scripts[0].js, ['content.js']);
});

// --- The agent: tools, the loop, and native tool-call formats. ---
import { TOOLS, runTool, checkArgs } from '../extension/lib/tools.js';
import { runAgent, MAX_TURNS } from '../extension/lib/agent.js';
import { callWithTools } from '../extension/lib/providers.js';

const env = (o = {}) => ({ pageUrl: 'https://example.com/a', find: async () => ({ count: 2, examples: [] }), test: async () => ({ errors: [], hidden: 1, added: 0, restyled: 0, textChanged: true }), save: async () => true, ...o });

test('each tool has a clear name, a described schema, and checked arguments', () => {
  assert.deepEqual(TOOLS.map((t) => t.name), ['find_elements', 'test_script', 'save_extension']);
  for (const t of TOOLS) {
    assert.ok(t.description.length > 80, t.name);
    for (const [k, v] of Object.entries(t.parameters.properties)) assert.ok(v.description, `${t.name}.${k} has no description`);
  }
  assert.match(checkArgs('delete_page', {}), /Unknown tool "delete_page". Available tools: find_elements, test_script, save_extension/);
  assert.match(checkArgs('find_elements', { selector: '#a' }), /Bad arguments for find_elements: arguments.text is missing.*Send \{ selector: string, text: string \}/);
  assert.match(checkArgs('find_elements', { selector: 3, text: '' }), /selector must be string, got number/);
  assert.equal(checkArgs('find_elements', { selector: '#a', text: '' }), null);
});

test('tool errors say what was wrong and what to try next, and nothing throws', async () => {
  const e = async (name, args, o) => { const r = await runTool(name, args, env(o)); assert.equal(r.ok, false); return r.content.error; };
  assert.match(await e('find_elements', { selector: '##x', text: '' }, { find: async () => ({ invalid: 'syntax error' }) }), /not a valid CSS selector.*Write it like "#comments"/);
  assert.match((await runTool('find_elements', { selector: '.x', text: '' }, env({ find: async () => ({ count: 0, examples: [] }) }))).content.hint, /try selector "\*" with text/);
  assert.match(await e('test_script', { css: ' ', js: '' }), /both empty/);
  assert.match(await e('test_script', { css: '', js: 'let a = ;' }), /syntax error: Unexpected token \(line 1, column 8\)/);
  assert.match((await runTool('test_script', { css: 'p{}', js: '' }, env({ test: async () => ({ errors: [], hidden: 0, added: 0, restyled: 0, textChanged: false }) }))).content.hint, /nothing visible changed/);
  assert.match(await e('test_script', { css: '', js: 'x()' }, { test: async () => ({ errors: ['ReferenceError: x is not defined'], hidden: 0, added: 0, restyled: 0, textChanged: false }) }), /The code threw: ReferenceError/);
  assert.match(await e('test_script', { css: 'p{}', js: '' }, { test: async () => { throw new Error('tab was closed'); } }), /test_script failed: tab was closed/);
  assert.match(await e('save_extension', { ...good, matches: ['nope'] }), /Not saved.*not a valid Chrome match pattern/);
  assert.match(await e('save_extension', { ...good, matches: ['https://other.org/*'] }), /do not include the current page https:\/\/example.com\/a. Add a pattern such as "https:\/\/example.com\/\*"/);
  assert.match(await e('save_extension', good, { save: async () => false }), /chose not to save/);
  assert.equal((await runTool('save_extension', good, env())).content.saved, true);
});

// A scripted model: each reply is { text, calls }.
const scripted = (...replies) => {
  const seen = [];
  return { seen, call: async (o) => { seen.push(structuredClone(o.history.map(({ raw, ...m }) => m))); const r = replies.shift(); return { text: r.text ?? '', calls: r.calls ?? [], raw: {}, usage: { input: 100, output: 10 } }; } };
};
test('the loop sends the whole history every turn and answers each call by its id', async () => {
  const m = scripted(
    { text: 'Look first.', calls: [{ id: 'x1', name: 'find_elements', args: { selector: 'p', text: '' } }, { id: 'x2', name: 'nope', args: {} }, { id: 'x3', name: 'test_script', args: {}, argsError: 'Unexpected end' }] },
    { calls: [{ id: 'y1', name: 'save_extension', args: good }] },
    { text: 'Saved Big text.' },
  );
  const steps = [];
  const r = await runAgent({ request: 'bigger text', page: { url: 'https://example.com/a', title: 'A' }, model: gem, apiKey: 'k', env: env(), call: m.call, onStep: (s) => steps.push(s.type) });
  assert.equal(r.status, 'saved');
  assert.deepEqual(r.spec, good);
  assert.equal(r.turns, 3);
  assert.equal(r.toolCalls, 4);
  assert.deepEqual(m.seen.map((h) => h.map((x) => x.role)), [['user'], ['user', 'assistant', 'tool'], ['user', 'assistant', 'tool', 'assistant', 'tool']]);
  const results = m.seen[1][2].results;
  assert.deepEqual(results.map((x) => x.id), ['x1', 'x2', 'x3']);
  assert.equal(results[0].content.count, 2);
  assert.match(results[1].content.error, /Unknown tool "nope"/);
  assert.match(results[2].content.error, /not valid JSON/);
  assert.deepEqual(steps.slice(0, 4), ['thinking', 'say', 'call', 'result']);
  assert.equal(r.usage.input, 300);
});

test('the loop stops at the turn limit, and waits when the provider is busy', async () => {
  const forever = { call: async () => ({ text: '', calls: [{ id: 'z', name: 'find_elements', args: { selector: 'p', text: '' } }], raw: {}, usage: { input: 1, output: 1 } }) };
  const r = await runAgent({ request: 'x', page: { url: 'https://example.com/', title: '' }, model: gem, apiKey: 'k', env: env(), call: forever.call });
  assert.equal(r.status, 'limit');
  assert.equal(r.turns, MAX_TURNS);
  let n = 0;
  const waits = [];
  const busy = async () => { if (n++ < 2) { const e = new Error('Gemini is overloaded'); e.status = 503; throw e; } return { text: 'Done.', calls: [], raw: {}, usage: { input: 1, output: 1 } }; };
  const r2 = await runAgent({ request: 'x', page: null, model: gem, apiKey: 'k', env: env(), call: busy, retry: { tries: 3, waitMs: () => 1 }, onStep: (s) => s.type === 'wait' && waits.push(s) });
  assert.equal(r2.status, 'answered');
  assert.equal(waits.length, 2);
  const bad = async () => { const e = new Error('Bad key'); e.status = 401; throw e; };
  await assert.rejects(runAgent({ request: 'x', page: null, model: gem, apiKey: 'k', env: env(), call: bad, retry: { tries: 3, waitMs: () => 1 } }), /Bad key/);
});

const history = [
  { role: 'user', text: 'Request: hide ads' },
  { role: 'assistant', text: '', calls: [], raw: null },
  { role: 'tool', results: [{ id: 'call_1', name: 'find_elements', content: { count: 1 } }] },
];
test('OpenAI tool format: strict function tools, raw output replayed, results matched by call_id', async () => {
  const output = [{ type: 'reasoning', encrypted_content: 'abc' }, { type: 'function_call', call_id: 'call_1', name: 'find_elements', arguments: '{"selector":".ad","text":""}' }];
  const h = structuredClone(history); h[1].raw = output;
  const reply = { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Testing now.' }] }, { type: 'function_call', call_id: 'call_2', name: 'test_script', arguments: '{"css":' }], usage: { input_tokens: 50, output_tokens: 9 } };
  const { result, sent } = await withFetch(JSON.stringify(reply), () => callWithTools({ model: gpt, system: 's', history: h, tools: TOOLS, apiKey: 'k' }));
  assert.equal(sent.body.tools[0].strict, true);
  assert.equal(sent.body.store, false);
  assert.deepEqual(sent.body.include, ['reasoning.encrypted_content']);
  assert.deepEqual(sent.body.input.slice(1, 3), output);
  assert.deepEqual(sent.body.input[3], { type: 'function_call_output', call_id: 'call_1', output: '{"count":1}' });
  assert.equal(result.text, 'Testing now.');
  assert.equal(result.calls[0].id, 'call_2');
  assert.match(result.calls[0].argsError, /JSON/);
});

test('Gemini tool format: function declarations, raw content replayed, results matched by id', async () => {
  const h = structuredClone(history); h[1].raw = { role: 'model', parts: [{ functionCall: { id: 'call_1', name: 'find_elements', args: {} }, thoughtSignature: 'sig' }] };
  const reply = { candidates: [{ content: { role: 'model', parts: [{ text: 'Checking.', thought: false }, { functionCall: { name: 'find_elements', args: { selector: 'p', text: '' } } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 5, thoughtsTokenCount: 7 } };
  const { result, sent } = await withFetch(JSON.stringify(reply), () => callWithTools({ model: gem, system: 's', history: h, tools: TOOLS, apiKey: 'k' }));
  assert.deepEqual(sent.body.tools[0].functionDeclarations.map((f) => f.name), ['find_elements', 'test_script', 'save_extension']);
  assert.ok(sent.body.tools[0].functionDeclarations[0].parametersJsonSchema.properties.selector.description);
  assert.equal(sent.body.contents[1].parts[0].thoughtSignature, 'sig');
  assert.deepEqual(sent.body.contents[2].parts[0].functionResponse, { id: 'call_1', name: 'find_elements', response: { count: 1 } });
  assert.equal(result.text, 'Checking.');
  assert.deepEqual(result.calls, [{ id: 'gem-0', name: 'find_elements', args: { selector: 'p', text: '' } }]);
  assert.deepEqual(result.usage, { input: 40, output: 12 });
});

test('an empty or malformed reply is sent back as a message, and a closed tab ends the run', async () => {
  const m = scripted({ text: '', calls: [] }, { text: 'Nothing to change here.' });
  const r = await runAgent({ request: 'x', page: { url: 'https://example.com/', title: '' }, model: gem, apiKey: 'k', env: env(), call: m.call });
  assert.equal(r.status, 'answered');
  assert.equal(r.text, 'Nothing to change here.');
  assert.match(m.seen[1].at(-1).text, /Your last reply was empty/);
  const reply = { candidates: [{ content: { role: 'model' }, finishReason: 'MALFORMED_FUNCTION_CALL' }], usageMetadata: {} };
  const { result } = await withFetch(JSON.stringify(reply), () => callWithTools({ model: gem, system: 's', history: [{ role: 'user', text: 'x' }], tools: TOOLS, apiKey: 'k' }));
  assert.equal(result.problem, 'MALFORMED_FUNCTION_CALL');
  const closed = env({ find: async () => { throw Object.assign(new Error('The tab was closed.'), { fatal: true }); } });
  await assert.rejects(runTool('find_elements', { selector: 'p', text: '' }, closed), /tab was closed/);
});

test('a used-up daily allowance is reported at once instead of being retried', async () => {
  const body = JSON.stringify({ error: { message: 'Quota exceeded', details: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }] } });
  const waits = [];
  await assert.rejects(withFetch(body, () => runAgent({ request: 'x', page: null, model: gem, apiKey: 'k', env: env(), retry: { tries: 3, waitMs: () => 1 }, onStep: (s) => s.type === 'wait' && waits.push(s) }), 429), /free Gemini requests are used up/);
  assert.equal(waits.length, 0);
});
