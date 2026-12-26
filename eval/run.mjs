// Runs the baseline tasks on each model and writes results/results.{md,json}.
//   npm run eval                        every model with a key, one run per task
//   npm run eval -- --repeat 3          three runs per task
//   npm run eval -- --model gemini      only models whose id contains "gemini"
//   npm run eval -- --report         rebuild the table from saved results, no model calls
//   npm run eval -- --agent             the agent instead of the one-shot builder
//   npm run eval:check                  prove the checks work, no model needed
import { chromium } from 'playwright';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { TASKS } from './tasks.mjs';
import { generate } from '../extension/lib/generate.js';
import { runAgent } from '../extension/lib/agent.js';
import { findInPage } from '../extension/lib/tools.js';
import { MODELS, PROVIDERS } from '../extension/lib/providers.js';
import { outlinePage } from '../extension/lib/prompt.js';
import { urlMatches } from '../extension/lib/matches.js';
import { wrapJs, cssToJs } from '../extension/lib/script.js';

const root = new URL('..', import.meta.url);
const { values: args } = parseArgs({ options: { 'self-check': { type: 'boolean' }, report: { type: 'boolean' }, agent: { type: 'boolean' }, verbose: { type: 'boolean' }, repeat: { type: 'string', default: '1' }, model: { type: 'string', default: '' }, task: { type: 'string', default: '' } } });
if (existsSync(new URL('.env', root))) process.loadEnvFile(new URL('.env', root));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tasks = TASKS.filter((t) => t.id.includes(args.task));
const browser = await chromium.launch();

// Generated code runs in a throwaway context that cannot reach the real network.
async function withPage(task, work, { keep = false } = {}) {
  const context = await browser.newContext();
  context.setDefaultTimeout(4000);
  await context.route('**/*', (r) => (r.request().url() === task.url ? r.fulfill({ contentType: 'text/html', body: task.html }) : r.fulfill({ contentType: 'text/html', body: '<p>other page</p>' })));
  const page = await context.newPage();
  try {
    await task.before?.(page);
    await page.goto(task.url);
    return await work(page);
  } finally { if (!keep) await context.close(); }
}

const limit = (promise, ms) => Promise.race([promise, sleep(ms).then(() => { throw new Error('check timed out'); })]);
const behaves = (task, spec) => withPage(task, async (page) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  try {
    const pass = await limit((async () => {
      if (spec.css?.trim()) await page.evaluate(cssToJs(spec.css));
      // "void": the page may keep working after this returns.
      if (spec.js?.trim()) await page.evaluate(`void ${wrapJs(spec.js)}`);
      await page.waitForTimeout(300);
      return task.check(page);
    })(), 20000);
    return { pass: pass === true, why: pass === true ? '' : errors[0] ?? 'the page did not behave as asked' };
  } catch (e) { return { pass: false, why: errors[0] ?? e.message.split('\n')[0] }; }
});

if (args['self-check']) {
  let bad = 0;
  for (const t of tasks) {
    const without = await behaves(t, {});
    const withRef = await behaves(t, t.reference);
    const ok = !without.pass && withRef.pass;
    if (!ok) bad++;
    console.log(`${ok ? 'ok  ' : 'BAD '} ${t.id}  untouched page: ${without.pass ? 'PASS' : 'fail'}, known-good answer: ${withRef.pass ? 'pass' : `FAIL (${withRef.why})`}`);
  }
  await browser.close();
  process.exit(bad ? 1 : 0);
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return !s.length ? NaN : s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
let models = args.report ? [] : MODELS.filter((m) => m.id.includes(args.model));
if (!args.report && (!models.length || !tasks.length)) { console.error('No model or task matches.'); process.exit(1); }
// Models without a key in .env are skipped, so you can start with the keys you have.
const hasKey = (m) => !!process.env[PROVIDERS[m.provider].env]?.trim();
for (const m of models.filter((x) => !hasKey(x))) console.log(`Skipping ${m.label}: no ${PROVIDERS[m.provider].env} in .env`);
models = models.filter(hasKey);
if (!args.report && !models.length) process.exit(1);

// Rate limits and overloads are not the model's fault: wait and ask again, untimed.
async function ask(options) {
  for (let tries = 1; ; tries++) {
    if (args.agent) return agentRun(options); // the agent waits for busy providers itself
    try { return await generate(options); } catch (e) {
      if (![429, 500, 503].includes(e.status) || e.daily || tries === 5) throw e;
      console.log(`    ${e.message} Waiting ${tries * 20}s…`);
      await sleep(tries * 20000);
    }
  }
}

// The agent's tools act on a live copy of the task page; each test runs on a fresh copy.
async function agentRun({ request, page, model, apiKey, task }) {
  let live = null;
  await withPage(task, async (p) => { live = p; }, { keep: true });
  try {
    const env = {
      pageUrl: task.url,
      find: (selector, text) => live.evaluate(`(${findInPage})(${JSON.stringify(selector)}, ${JSON.stringify(text)})`),
      test: (code) => withPage(task, async (p) => { await p.waitForTimeout(1000); return limit(p.evaluate(code), 15000); }), // like a page the user has had open a moment
      save: async () => true,
    };
    const log = (s) => {
      if (!args.verbose) return;
      if (s.type === 'wait') console.log(`      ${s.why} Waiting ${s.ms / 1000}s…`);
      if (s.type === 'say') console.log(`      says: ${s.text.replace(/\s+/g, ' ').slice(0, 140)}`);
      if (s.type === 'call') console.log(`      call ${s.name} ${JSON.stringify(s.args).slice(0, 140)}`);
      if (s.type === 'result') console.log(`      ${s.ok ? 'ok ' : 'ERR'} ${JSON.stringify(s.content).slice(0, 160)}`);
    };
    return await runAgent({ request, page: { url: task.url, title: page.title }, model, apiKey, env, onStep: log, retry: { tries: 6, waitMs: (n) => n * 20000 } });
  } finally { await live.context().close(); }
}

const rows = [];
for (const model of models) {
  console.log(`\n${model.label}`);
  for (let run = 1; run <= Number(args.repeat); run++) {
    for (const task of tasks) {
      const row = { model: model.id, task: task.id, run, mode: args.agent ? 'agent' : 'one-shot' };
      try {
        const page = await withPage(task, (p) => p.evaluate(outlinePage));
        const r = await ask({ request: task.request, page, model, task, apiKey: process.env[PROVIDERS[model.provider].env].trim() });
        if (args.agent) {
          const outcome = r.spec ? await behaves(task, r.spec) : { pass: false, why: `not saved (${r.status}): ${r.text.slice(0, 80)}` };
          Object.assign(row, { mode: 'agent', success: outcome.pass, why: outcome.why, status: r.status, turns: r.turns, toolCalls: r.toolCalls,
            tools: r.history.filter((m) => m.calls).flatMap((m) => m.calls.map((c) => c.name)), latencyMs: Math.round(r.latencyMs), usage: r.usage, cost: r.cost, spec: r.spec });
          rows.push(row);
          console.log(`  ${row.success ? 'PASS' : 'FAIL'} ${task.id.padEnd(17)} ${(row.latencyMs / 1000).toFixed(1)}s, ${r.turns} turns, ${r.toolCalls} tool calls ${row.why}`);
          continue;
        }
        let outcome = { pass: false, why: r.errors.join('; ') };
        if (r.ok) outcome = r.spec.matches.some((m) => urlMatches(m, task.url)) ? await behaves(task, r.spec) : { pass: false, why: `does not run on ${task.url}` };
        Object.assign(row, {
          success: outcome.pass, why: outcome.why, jsonFirst: r.attempts[0].jsonOk, validFirst: r.attempts[0].ok, validFinal: r.ok,
          jsonFinal: r.attempts.at(-1).jsonOk, attempts: r.attempts.length, firstErrors: r.attempts[0].errors,
          latencyMs: Math.round(r.latencyMs), firstTextMs: Math.round(r.firstTextMs ?? 0), usage: r.usage, cost: r.cost, spec: r.spec,
        });
      } catch (e) {
        // Running out of requests says nothing about the model, so stop without saving instead of recording a failure.
        if (e.status === 429) { console.error(`\n${e.message} Stopped at ${task.id}; nothing from this run was saved.`); await browser.close(); process.exit(2); }
        Object.assign(row, { error: e.message, success: false, why: e.message });
      }
      rows.push(row);
      console.log(`  ${row.success ? 'PASS' : 'FAIL'} ${task.id.padEnd(17)} ${row.error ? '' : `${(row.latencyMs / 1000).toFixed(1)}s, ${row.attempts} attempt(s)`} ${row.why}`);
    }
  }
}
await browser.close();

const path = (f) => new URL(`results/${f}`, root);
// Re-running one model and mode keeps the other saved rows. A --task run is a spot check and saves nothing.
if (!args.task && !args['self-check']) {
  const mode = args.agent ? 'agent' : 'one-shot';
  const old = existsSync(path('results.json')) && !args.report ? JSON.parse(readFileSync(path('results.json'))).rows : [];
  const all = args.report ? JSON.parse(readFileSync(path('results.json'))).rows
    : [...old.filter((r) => !(r.mode === mode && models.some((m) => m.id === r.model))), ...rows];
  const MODES = ['one-shot', 'agent'];
  const groups = MODELS.flatMap((m) => MODES.map((mo) => ({ m, mo, rows: all.filter((r) => r.model === m.id && r.mode === mo) }))).filter((g) => g.rows.length);
  const hardIds = new Set(TASKS.filter((x) => x.hard).map((x) => x.id));
  const frac = (xs) => `${xs.filter((r) => r.success).length}/${xs.length}`;
  const avg = (xs, f) => (xs.length ? xs.reduce((s, r) => s + f(r), 0) / xs.length : NaN);
  const line = ({ m, mo, rows: mine }) => {
    const got = mine.filter((r) => !r.error);
    const agent = mo === 'agent';
    return `| ${m.label} | ${agent ? '**Agent**' : 'One-shot'} | ${frac(mine)} | ${frac(mine.filter((r) => hardIds.has(r.task)))} | ${frac(mine.filter((r) => !hardIds.has(r.task)))} | `
      + `${agent ? avg(got, (r) => r.turns).toFixed(1) : '1–2'} | ${agent ? avg(got, (r) => r.toolCalls).toFixed(1) : '0'} | `
      + `${got.length ? `${(median(got.map((r) => r.latencyMs)) / 1000).toFixed(1)}s` : 'n/a'} | ${got.length ? `$${avg(got, (r) => r.cost).toFixed(5)}` : 'n/a'} |`;
  };
  const cell = (g, t) => {
    const xs = g.rows.filter((r) => r.task === t.id);
    return xs.length ? (xs.every((r) => r.success) ? 'pass' : xs.some((r) => r.success) ? frac(xs) : '**fail**') : '–';
  };
  const runs = Math.max(...all.map((r) => r.run));
  const md = `# Results

Generated by \`npm run eval\` on ${new Date().toLocaleDateString('en-AU', { day: 'numeric', month: 'long', year: 'numeric' })}. ${TASKS.length} tasks (${hardIds.size} hard), ${runs} run(s) of each, per model and mode.

| Model | Mode | All tasks | Hard tasks | Easy tasks | Model calls per task | Tool calls per task | Median time | Avg cost per task |
|---|---|---|---|---|---|---|---|---|
${groups.map(line).join('\n')}

- **One-shot:** the earlier Tinker, without tools. One model call (plus one retry if the reply fails validation), given a text outline of the page.
- **Agent:** the model gets only the page address and title, and uses find_elements, test_script and save_extension in a loop.
- **Success:** the saved code ran on a fresh copy of the page in a real browser, and the page did what was asked.
- **Hard tasks:** pages where the outline misses what matters: content past the outline's size limit, a popup that appears after loading, generated class names, and prices held in a data attribute.
- **Time:** request to saved result, not counting waits for rate limits. **Cost:** paid list price, counting thinking tokens. On Gemini's free tier the actual charge is $0.

## By task

| Task | ${groups.map((g) => `${g.m.label} ${g.mo}`).join(' | ')} |
|---|${groups.map(() => '---').join('|')}|
${TASKS.map((t) => `| ${t.hard ? '**Hard:** ' : ''}${t.request.replaceAll('|', '\\|')} | ${groups.map((g) => cell(g, t)).join(' | ')} |`).join('\n')}
`;
  writeFileSync(path('results.json'), JSON.stringify({ rows: all }, null, 2));
  writeFileSync(path('results.md'), md);
  console.log(`\n${md.split('\n').slice(4, 6 + groups.length).join('\n')}\n\nSaved to results/results.md`);
}
