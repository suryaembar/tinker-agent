import { runAgent } from './lib/agent.js';
import { MODELS, PROVIDERS, getModel } from './lib/providers.js';
import { riskFlags } from './lib/validate.js';
import { findInPage } from './lib/tools.js';
import { extensionFiles, zip } from './lib/export.js';
import { formatLog } from './lib/log.js';
import { listCreations, addCreation, setEnabled, removeCreation, userScriptsReady, syncAll } from './lib/installer.js';

const $ = (id) => document.getElementById(id);
const make = (tag, props = {}) => Object.assign(document.createElement(tag), props);
let running = null; // AbortController while the agent works
let log = ''; // the last finished run, as text
let pending = null; // { spec, answer(yes) } while a save waits for the user

const say = (text) => { $('status').textContent = text; };
const fail = (text) => { $('error').textContent = text ?? ''; };

async function currentTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab && /^https?:/.test(tab.url ?? '') ? tab : null;
}

async function refreshPage() {
  if (running) return; // the tools keep working on the tab the run started on
  const tab = await currentTab();
  $('page-row').hidden = !tab;
  $('create').title = tab ? '' : 'Open a website first';
  if (tab) $('page-host').textContent = new URL(tab.url).hostname;
}

// Asks for Chrome's switch when there is something to run, then watches for it.
let setupTimer = 0;
let needSetup = false;
async function refreshSetup() {
  clearTimeout(setupTimer);
  const ready = await userScriptsReady();
  const wasAsking = !$('setup').hidden;
  $('setup').hidden = ready || !(needSetup || !$('library').hidden);
  $('draft-actions').hidden = !pending || !ready;
  if (ready && wasAsking) { needSetup = false; await syncAll(); }
  if (!$('setup').hidden) setupTimer = setTimeout(refreshSetup, 1000);
  return ready;
}

// The key field shows only when the picked model's provider has no working key.
const CHANGE_KEY = 'change-key';
const provider = () => getModel($('model').value).provider;
const savedKey = async () => (await chrome.storage.local.get({ keys: {} })).keys[provider()];
async function refreshKey() {
  const { name, keyUrl } = PROVIDERS[provider()];
  $('key-label').textContent = `${name} API key`;
  $('key-link').href = keyUrl;
  $('key-form').hidden = !!(await savedKey());
  return $('key-form').hidden;
}
function askForKey() {
  $('key-form').hidden = false;
  $('api-key').focus();
}

const IDEAS = ['Hide the cookie notice', 'Show the reading time on articles', 'Give this site a dark theme'];
function refreshIdeas() {
  $('ideas').hidden = !!(running || $('request').value || !$('steps').hidden || !$('library').hidden);
  $('create').disabled = !$('request').value.trim();
}

// "https://*.example.com/*" reads as "example.com".
function places(matches) {
  if (matches.some((m) => /^(<all_urls>|[^/]+:\/\/\*\/)/.test(m))) return 'Runs on every site';
  const names = matches.map((m) => m.replace(/^[^/]+:\/\/(\*\.)?/, '').replace(/\/\*?$/, '')).filter(Boolean);
  return names.length ? `Runs on ${[...new Set(names)].join(', ')}` : '';
}
const codeOf = (s) => [s.css && `/* CSS */\n${s.css}`, s.js && `// JavaScript\n${s.js}`].filter(Boolean).join('\n\n');

function showDraft(spec) {
  $('draft').hidden = false;
  $('draft-details').open = false;
  $('draft-name').textContent = spec.name;
  $('draft-description').textContent = spec.description;
  $('draft-matches').textContent = places(spec.matches);
  $('draft-code').textContent = codeOf(spec);
  const flags = riskFlags(spec);
  $('draft-flags').hidden = !flags.length;
  $('draft-flags').replaceChildren(...flags.map((f) => make('li', { textContent: f })));
}
function hideDraft() {
  pending = null;
  $('draft').hidden = true;
  $('draft-code').textContent = '';
}

// --- The reasoning chain: every model sentence, tool call and tool result. ---
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
// Models write a little markdown: show **bold** and `code` as such, without using innerHTML.
function rich(text) {
  const li = make('li', { className: 'say' });
  for (const piece of text.split(/(\*\*[^*]+\*\*|`[^`]+`)/)) {
    if (/^\*\*.+\*\*$/.test(piece)) li.append(make('b', { textContent: piece.slice(2, -2) }));
    else if (/^`.+`$/.test(piece)) li.append(make('code', { textContent: piece.slice(1, -1) }));
    else if (piece) li.append(piece);
  }
  return li;
}
const quote = (s) => `“${s.length > 40 ? `${s.slice(0, 40)}…` : s}”`;
function callLabel(name, a) {
  if (name === 'find_elements') return `Looking for ${a.selector === '*' ? 'anything' : quote(a.selector ?? '')}${a.text ? ` that says ${quote(a.text)}` : ''}`;
  if (name === 'test_script') return 'Testing it on this page';
  if (name === 'save_extension') return `Asking you to save ${quote(a.name ?? 'it')}`;
  return `Using ${name}`;
}
function resultLabel(name, a, ok, c) {
  if (c.error && name === 'save_extension') return c.error.replace(/^Not saved\. Fix these and call save_extension again: /, 'Not saved: ').split(/; |\. (?=[A-Z])/)[0];
  if (c.error && name !== 'test_script') return c.error.split(/\. (?=[A-Z])/)[0];
  if (name === 'find_elements') {
    const what = a.selector === '*' ? quote(a.text) : `${quote(a.selector)}${a.text ? ` that says ${quote(a.text)}` : ''}`;
    return c.count ? `Found ${plural(c.count, 'match', 'matches')} for ${what}` : `Nothing found for ${what}`;
  }
  if (name === 'test_script') {
    if (!ok) return `Test failed: ${c.errors?.[0] ?? c.error}`;
    const parts = [c.hidden && `${c.hidden} hidden`, c.added && `${c.added} added`, c.restyled && `${c.restyled} restyled`].filter(Boolean);
    return parts.length ? `Tested: ${parts.join(', ')}, no errors` : c.returned ? 'Inspected the page' : 'Tested: nothing visible changed';
  }
  if (name === 'save_extension') return 'Saved';
  return ok ? 'Done' : 'Failed';
}
const steps = new Map(); // call id -> its list item
function addStep(e) {
  const list = $('steps');
  list.hidden = false;
  if (e.type === 'say') list.append(rich(e.text));
  if (e.type === 'wait') list.append(make('li', { className: 'wait', textContent: `${getModel($('model').value).label} is busy. Asking again in ${Math.round(e.ms / 1000)}s.` }));
  if (e.type === 'call') {
    const li = make('li', { className: 'tool running' });
    const details = make('details');
    const summary = make('summary', { textContent: callLabel(e.name, e.args ?? {}) });
    details.append(summary, make('p', { className: 'hint', textContent: `${e.name}  ·  call ${e.id}` }), make('pre', { className: 'sent', textContent: JSON.stringify(e.args, null, 2) }));
    li.append(details);
    li.args = e.args ?? {};
    steps.set(e.id, li);
    list.append(li);
  }
  if (e.type === 'result') {
    const li = steps.get(e.id);
    if (!li) return;
    li.className = `tool ${!e.ok ? 'bad' : e.content.count === 0 ? 'none' : 'ok'}`;
    li.querySelector('summary').textContent = resultLabel(e.name, li.args, e.ok, e.content);
    li.querySelector('.hint').textContent += `  ·  ${Math.round(e.ms)} ms`;
    li.querySelector('details').append(make('pre', { className: 'got', textContent: JSON.stringify(e.content, null, 2) }));
  }
  list.lastElementChild?.scrollIntoView({ block: 'nearest' });
}
function clearSteps() {
  steps.clear();
  $('steps').replaceChildren();
  $('steps').hidden = true;
  $('copy-log').hidden = true;
}

const money = (n) => (n === 0 ? 'free' : `$${n.toFixed(4)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Ends early on Stop, on a closed tab, or after ms, so a tool can never hang the panel.
function guard(work, ms, tabId, signal) {
  let cleanup;
  const stop = new Promise((_, reject) => {
    const onAbort = () => reject(signal.reason);
    const onRemoved = (id) => { if (id === tabId) reject(Object.assign(new Error('The tab was closed.'), { fatal: true })); };
    const timer = setTimeout(() => reject(new Error(`no answer from the page within ${ms / 1000}s (code that waits for something may never finish)`)), ms);
    signal.addEventListener('abort', onAbort, { once: true });
    chrome.tabs.onRemoved.addListener(onRemoved);
    cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); chrome.tabs.onRemoved.removeListener(onRemoved); };
  });
  return Promise.race([work(), stop]).catch((e) => {
    if (/No tab with id|Cannot access|cannot be scripted|chrome:\/\//i.test(e.message)) e.fatal = true; // no point retrying
    throw e;
  }).finally(cleanup);
}

// The tools act on the tab that was open when the request was made.
function toolsFor(tab, request, signal) {
  let tested = false;
  const reloaded = () => new Promise((resolve, reject) => {
    const done = (id, info) => { if (id === tab.id && info.status === 'complete') { chrome.tabs.onUpdated.removeListener(done); resolve(); } };
    chrome.tabs.onUpdated.addListener(done);
    chrome.tabs.reload(tab.id).catch((e) => { chrome.tabs.onUpdated.removeListener(done); reject(e); });
  });
  return {
    pageUrl: tab.url,
    find: (selector, text) => guard(async () => (await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: findInPage, args: [selector, text] }))[0].result, 10000, tab.id, signal),
    test: (code) => guard(async () => {
      if (tested) { await reloaded(); await sleep(1000); } // each test starts from the original page
      tested = true;
      const [r] = await chrome.userScripts.execute({ target: { tabId: tab.id }, js: [{ code }] });
      if (r?.error) throw new Error(r.error);
      return r.result;
    }, 25000, tab.id, signal),
    save: (spec) => new Promise((resolve, reject) => {
      showDraft(spec);
      const onAbort = () => { hideDraft(); reject(signal.reason); };
      signal.addEventListener('abort', onAbort, { once: true });
      pending = {
        spec,
        answer: async (yes) => {
          pending = null; // one answer only, however fast the clicks
          signal.removeEventListener('abort', onAbort);
          try {
            if (yes) await addCreation(spec, request);
          } catch (e) {
            hideDraft();
            return reject(e); // the model hears "save_extension failed: ..." with Chrome's reason
          }
          hideDraft();
          if (yes) await renderList();
          resolve(yes);
        },
      };
      say('Waiting for you');
      refreshSetup().then(() => $('approve').focus());
    }),
  };
}

$('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (running) return;
  const request = $('request').value.trim();
  if (!request) return;
  if (!(await refreshKey())) return askForKey();
  const tab = await currentTab();
  if (!tab) return fail('Open the website you want to change, then try again.');
  if (!(await refreshSetup())) { needSetup = true; await refreshSetup(); return fail('Tinker tests code on the page, so Chrome needs your OK first.'); }
  if (running) return;
  running = new AbortController();
  hideDraft();
  clearSteps();
  fail(null);
  refreshIdeas();
  $('create').hidden = true;
  $('model').disabled = true;
  $('stop').hidden = false;
  try {
    const model = getModel($('model').value);
    const page = { url: tab.url.split(/[?#]/)[0], title: tab.title ?? '' };
    const result = await runAgent({
      request, page, model, apiKey: await savedKey(), signal: running.signal,
      env: toolsFor(tab, request, running.signal),
      onStep: (e) => {
        if (e.type === 'thinking') say(e.turn === 1 ? 'Thinking…' : `Thinking… (round ${e.turn})`);
        else addStep(e);
      },
    });
    const facts = `${(result.latencyMs / 1000).toFixed(1)}s · ${plural(result.turns, 'model call')} · ${plural(result.toolCalls, 'tool call')} · ${(result.usage.input + result.usage.output).toLocaleString()} tokens · ${money(result.cost)}`;
    log = formatLog({ request, page, model, result });
    $('copy-log').hidden = false;
    if (result.status === 'saved') { $('request').value = ''; say(`Done · ${facts}`); }
    else if (result.status === 'limit') { say(facts); fail('The agent ran out of rounds before finishing. Try a simpler or more specific request.'); }
    else say(facts);
  } catch (e) {
    say('');
    if (e.name !== 'AbortError') fail(e.message);
    else say('Stopped.');
    if ([401, 403].includes(e.status) || /api key/i.test(e.message)) askForKey();
  } finally {
    running = null;
    hideDraft();
    refreshPage();
    $('create').hidden = false;
    $('model').disabled = false;
    $('stop').hidden = true;
    refreshIdeas();
  }
});
$('stop').addEventListener('click', () => running?.abort());
$('copy-log').addEventListener('click', () => act($('copy-log'), async () => {
  await navigator.clipboard.writeText(log);
  $('copy-log').textContent = 'Copied';
  setTimeout(() => { $('copy-log').textContent = 'Copy log'; }, 1500);
}));
$('request').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('form').requestSubmit();
});

async function act(button, work) {
  button.disabled = true;
  fail(null);
  try { await work(); } catch (e) { fail(e.message); } finally { button.disabled = false; }
}
// Both buttons stay disabled while either answer is being handled.
for (const [id, yes] of [['approve', true], ['decline', false]]) {
  $(id).addEventListener('click', async () => {
    $('approve').disabled = $('decline').disabled = true;
    try { await pending?.answer(yes); } finally { $('approve').disabled = $('decline').disabled = false; }
  });
}

function download(c) {
  const url = URL.createObjectURL(zip(extensionFiles(c)));
  const name = c.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'extension';
  Object.assign(document.createElement('a'), { href: url, download: `${name}.zip` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function renderList() {
  const items = await listCreations();
  $('library').hidden = !items.length;
  const button = (label, name, onClick) => {
    const b = make('button', { className: 'text', textContent: label });
    b.setAttribute('aria-label', `${label} ${name}`);
    b.addEventListener('click', () => act(b, () => onClick(b)));
    return b;
  };
  $('list').replaceChildren(...items.map((c) => {
    const toggle = make('input', { type: 'checkbox', checked: c.enabled });
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-label', c.name);
    toggle.addEventListener('change', () => act(toggle, async () => {
      await setEnabled(c.id, toggle.checked);
      say(`${c.name} is ${toggle.checked ? 'on' : 'off'}. Reload the page to see it.`);
    }));
    const bar = make('div', { className: 'bar' });
    bar.append(button('Download', c.name, () => download(c)), button('Delete', c.name, async (b) => {
      if (!b.classList.contains('danger')) { // first press asks, second press deletes
        b.classList.add('danger');
        b.textContent = 'Delete for good?';
        b.setAttribute('aria-label', `Delete ${c.name} for good?`);
        return;
      }
      await removeCreation(c.id);
      say(`Deleted ${c.name}`);
      await renderList();
    }));
    const details = make('details', {});
    details.append(make('summary', { textContent: c.name }), make('p', { textContent: c.description }), make('p', { className: 'hint', textContent: places(c.matches) }), bar);
    const li = make('li', {});
    li.append(details, toggle);
    return li;
  }));
  refreshIdeas();
  await refreshSetup();
}

$('request').addEventListener('input', refreshIdeas);
$('ideas').replaceChildren(...IDEAS.map((text) => {
  const li = document.createElement('li');
  const b = Object.assign(document.createElement('button'), { type: 'button', textContent: text });
  b.addEventListener('click', () => { $('request').value = text; refreshIdeas(); $('request').focus(); });
  li.append(b);
  return li;
}));
$('key-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const { keys } = await chrome.storage.local.get({ keys: {} });
  await chrome.storage.local.set({ keys: { ...keys, [provider()]: $('api-key').value.trim() } });
  $('api-key').value = '';
  fail(null);
  await refreshKey();
  $('request').focus();
});
let picked; // the model in use; "Change API key…" is an action, not a model
$('model').addEventListener('change', async () => {
  if ($('model').value === CHANGE_KEY) {
    $('model').value = picked;
    return askForKey();
  }
  picked = $('model').value;
  fail(null);
  $('api-key').value = '';
  await chrome.storage.local.set({ model: picked });
  await refreshKey();
});
$('open-details').addEventListener('click', () => chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` }));
chrome.tabs.onActivated.addListener(refreshPage);
chrome.tabs.onUpdated.addListener((_, info) => { if (info.url || info.status === 'complete') refreshPage(); });
addEventListener('focus', refreshSetup);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshSetup(); });

$('model').replaceChildren(...MODELS.map((m) => new Option(m.label, m.id)), document.createElement('hr'), new Option('Change API key…', CHANGE_KEY));
picked = getModel((await chrome.storage.local.get('model')).model).id;
$('model').value = picked;
await Promise.all([refreshPage(), refreshKey(), renderList()]);
$('request').focus();
