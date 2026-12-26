// Drives the real extension in Chromium, with the model's replies faked.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ext = fileURLToPath(new URL('../extension', import.meta.url));
const shots = process.env.SHOTS;
const server = createServer((q, s) => {
  // A strict CSP, to prove creations still work on locked-down sites.
  s.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'none'" });
  s.end('<title>Daily News</title><header>Daily News</header><main><h1>Bridge opens</h1><p>It opened today.</p></main><aside class="recommended">Recommended</aside>');
}).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const site = `http://127.0.0.1:${server.address().port}/`;

const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'tinker-e2e-')), {
  channel: 'chromium', headless: true, viewport: { width: 400, height: 760 },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
try {
  const worker = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker');
  const id = new URL(worker.url()).host;
  const problems = [];

  const panel = await ctx.newPage();
  panel.on('pageerror', (e) => problems.push(e.message));
  await panel.goto(`chrome-extension://${id}/sidepanel.html`);
  await panel.waitForFunction(() => document.querySelector('#model').options.length === 3);
  await panel.locator('#key-form').waitFor();
  await panel.locator('#ideas').waitFor();
  assert.equal(await panel.locator('#setup').isHidden(), true);
  if (shots) await panel.screenshot({ path: `${shots}/1-first-open.png` });
  await panel.fill('#api-key', 'test');
  await panel.click('#key-form button');
  await panel.locator('#key-form').waitFor({ state: 'hidden' });
  await panel.selectOption('#model', 'change-key');
  await panel.locator('#key-form').waitFor();
  assert.equal(await panel.locator('#model').inputValue(), 'gemini-3.8-flash');
  await panel.selectOption('#model', 'gpt-6-luna');
  await panel.waitForFunction(() => document.querySelector('#key-label').textContent === 'OpenAI API key' && !document.querySelector('#key-form').hidden);
  await panel.selectOption('#model', 'gemini-3.8-flash');
  await panel.locator('#key-form').waitFor({ state: 'hidden' });
  await panel.reload();
  await panel.waitForFunction(() => document.querySelector('#model').value);
  console.log('ok  asks once for a key per provider, and it can be changed later');

  const web = await ctx.newPage();
  await web.goto(site);
  await web.bringToFront(); // the panel reads the active tab
  // Clicks from inside the panel, so the website stays the active tab.
  const click = (sel) => panel.evaluate((s) => document.querySelector(s).click(), sel);
  const status = (rx, timeout = 15000) => panel.waitForFunction((s) => new RegExp(s).test(document.querySelector('#status').textContent), rx.source, { timeout, polling: 100 });
  const ask = (text) => panel.evaluate((x) => { document.querySelector('#request').value = x; document.querySelector('#request').dispatchEvent(new Event('input')); document.querySelector('#create').click(); }, text);
  // Fake Gemini: each reply is a list of parts; every request body is kept.
  const script = (replies) => panel.evaluate((rs) => {
    window.bodies = [];
    window.fetch = async (_, init) => {
      window.bodies.push(JSON.parse(init.body));
      await new Promise((r) => setTimeout(r, 60));
      return new Response(JSON.stringify({ candidates: [{ content: { role: 'model', parts: rs.shift() }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 800, candidatesTokenCount: 60 } }));
    };
  }, replies);
  const call = (id, name, args) => ({ functionCall: { id, name, args } });
  const spec = { name: 'Quiet News', description: 'Hides the recommended stories.', matches: ['http://127.0.0.1/*'], css: '.recommended { display: none !important; }', js: '' };

  await ask('Hide the recommended section');
  await panel.locator('#setup').waitFor();
  assert.match(await panel.locator('#error').textContent(), /Chrome needs your OK/);
  if (shots) await panel.screenshot({ path: `${shots}/2-switch.png` });
  const settings = await ctx.newPage();
  await settings.goto('chrome://extensions');
  await settings.evaluate((extensionId) => chrome.developerPrivate.updateExtensionConfiguration({ extensionId, userScriptsAccess: true }), id);
  await settings.close();
  await web.bringToFront();
  await panel.locator('#setup').waitFor({ state: 'hidden', timeout: 8000 });
  console.log('ok  asks for the Allow User Scripts switch before the agent starts, and notices it by itself');

  await script([
    [{ text: 'Looking for the sidebar.' }, call('a1', 'find_elements', { selector: '##bad', text: '' }), call('a2', 'find_elements', { selector: '*', text: 'Recommended' })],
    [{ text: 'Testing a first try.' }, call('b1', 'test_script', { css: '', js: 'document.body.insertAdjacentHTML("beforeend", "<b id=t1>marker</b>"); document.querySelector("h1").style.border = "3px solid green"; return { rows: 1 };' })],
    [{ text: 'Testing the real fix.' }, call('c1', 'test_script', { css: spec.css, js: '' })],
    [call('d1', 'save_extension', { ...spec, matches: ['bad pattern'] })],
    [call('e1', 'save_extension', spec)],
    [{ text: 'Saved Quiet News.' }],
  ]);
  await ask('Hide the recommended section');
  await panel.locator('#draft-actions').waitFor();
  assert.equal(await panel.locator('#draft-name').textContent(), 'Quiet News');
  assert.equal(await panel.locator('#status').textContent(), 'Waiting for you');
  // Each test started from the original page: the second one reloaded it, so the first test's marker is gone.
  assert.equal(await web.locator('#t1').count(), 0);
  assert.equal(await web.locator('.recommended').isVisible(), false);
  if (shots) await panel.screenshot({ path: `${shots}/3-approve.png`, fullPage: true });
  await click('#approve');
  await status(/Done ·/);
  const bodies = await panel.evaluate(() => window.bodies);
  assert.equal(bodies.length, 6);
  // Every request carries the whole conversation so far, and each result goes back under its call id.
  assert.deepEqual(bodies.map((b) => b.contents.length), [1, 3, 5, 7, 9, 11]);
  assert.match(bodies[0].contents[0].parts[0].text, /Request: Hide the recommended section/);
  assert.deepEqual(bodies[0].tools[0].functionDeclarations.map((f) => f.name), ['find_elements', 'test_script', 'save_extension']);
  const answers = bodies[1].contents[2].parts.map((p) => p.functionResponse);
  assert.deepEqual(answers.map((a) => a.id), ['a1', 'a2']);
  assert.match(answers[0].response.error, /not a valid CSS selector/);
  assert.equal(answers[1].response.count, 1);
  assert.match(answers[1].response.examples[0].html, /class="recommended"/);
  const firstTest = bodies[2].contents[4].parts[0].functionResponse.response;
  assert.equal(firstTest.added, 1);
  assert.equal(firstTest.restyled, 1); // a border counts as a visible change
  assert.equal(firstTest.returned, '{"rows":1}');
  const secondTest = bodies[3].contents[6].parts[0].functionResponse.response;
  assert.equal(secondTest.hidden, 1); // the aside, not also its heading and link
  assert.deepEqual(secondTest.hiddenExamples, ['Recommended']);
  assert.match(bodies[4].contents[8].parts[0].functionResponse.response.error, /not a valid Chrome match pattern/);
  assert.equal(bodies[5].contents[10].parts[0].functionResponse.response.saved, true);
  console.log('ok  loops with the whole history, answers parallel calls by id, and errors teach the model');
  const shown = await panel.$$eval('#steps li', (xs) => xs.map((x) => x.className + ': ' + (x.querySelector('summary')?.textContent ?? x.textContent)));
  assert.equal(shown.filter((s) => s.startsWith('tool')).length, 6);
  assert.equal(shown.filter((s) => s.startsWith('say')).length, 4);
  assert.ok(shown.some((s) => /tool bad: .*not a valid CSS selector/.test(s)), shown.join('\n'));
  assert.ok(shown.some((s) => /tool bad: Not saved: matches: "bad pattern" is not a valid/.test(s)), shown.join('\n'));
  assert.ok(shown.some((s) => /tool ok: Tested: .*hidden/.test(s)), shown.join('\n'));
  await panel.locator('#steps li.tool details').first().evaluate((d) => { d.open = true; });
  assert.match(await panel.locator('#steps li.tool pre.got').first().textContent(), /not a valid CSS selector/);
  console.log('ok  shows every model sentence, tool call and result, with the raw data a click away');
  if (shots) await panel.screenshot({ path: `${shots}/4-chain.png`, fullPage: true });
  await panel.evaluate(() => { navigator.clipboard.writeText = async (t) => { window.copied = t; }; });
  await click('#copy-log');
  const log = await (await panel.waitForFunction(() => window.copied)).jsonValue();
  assert.match(log, /find_elements ×2, test_script ×2, save_extension ×2/);
  assert.equal(log.match(/^## Query/gm).length, 6);
  assert.equal(log.match(/^\*\*Tool call:/gm).length, 6);
  assert.equal(log.match(/^\*\*Tool result:/gm).length, 6);
  assert.match(log, /\*\*Final result\*\*\n\n> Saved Quiet News/);
  console.log('ok  Copy log gives the whole conversation, every tool call and every result');
  await web.reload();
  await web.waitForFunction(() => getComputedStyle(document.querySelector('.recommended')).display === 'none');
  console.log('ok  saves only after approval, and the saved extension runs after a reload');

  await script([[call('f1', 'save_extension', { ...spec, name: 'Second try' })], [{ text: 'Not saved. What should change?' }]]);
  await ask('Something else');
  await panel.locator('#draft-actions').waitFor();
  await click('#decline');
  await panel.waitForFunction(() => document.querySelector('#steps .say')?.textContent.includes('What should change'));
  assert.match((await panel.evaluate(() => window.bodies))[1].contents[2].parts[0].functionResponse.response.error, /chose not to save/);
  assert.equal(await panel.locator('#list li').count(), 1);
  console.log('ok  "Don\'t save" saves nothing and tells the model');

  // Test code that never finishes must not hang the panel: Stop ends the run at once.
  await script([[call('g1', 'test_script', { css: '', js: 'await new Promise(() => {});' })]]);
  await ask('Wait forever');
  await panel.waitForFunction(() => document.querySelector('#steps li.running'));
  await click('#stop');
  await status(/Stopped/, 5000);
  assert.equal(await panel.locator('#create').isVisible(), true);
  assert.equal(await panel.locator('#model').isDisabled(), false);
  console.log('ok  Stop works even while test code hangs');

  await click('#list input');
  await status(/is off/);
  await web.reload();
  assert.equal(await web.locator('.recommended').isVisible(), true);
  console.log('ok  switching it off stops it');

  const del = '#list .text:last-child';
  await click(del);
  assert.equal(await panel.locator('#list li').count(), 1);
  if (shots) { await click('#list summary'); await panel.screenshot({ path: `${shots}/5-delete.png` }); }
  await click(del);
  await status(/Deleted/);
  assert.equal(await panel.locator('#list li').count(), 0);
  console.log('ok  Delete asks first');

  assert.deepEqual(problems, []);
} finally { await ctx.close(); server.close(); }
