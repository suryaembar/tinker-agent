// The agent's three tools. The model only asks for a tool; this code checks the
// arguments, runs it, and turns every failure into a message the model can act on.
import { parse } from '../vendor/acorn.mjs';
import { SPEC_SCHEMA, schemaForModel } from './schema.js';
import { checkSchema, checkSpec } from './validate.js';
import { urlMatches } from './matches.js';
import { wrapJs, cssToJs } from './script.js';

export const TOOLS = [
  {
    name: 'find_elements',
    description: 'Look at the live page: find the elements a CSS selector matches. Returns how many there are and up to 5 examples, '
      + 'each with its tag, id, classes, visible text, the start of its HTML and a selector that reaches it. Use it before writing code, so you never guess a selector. '
      + 'To find something by what it says, use selector "*" with text set to words you can see. Does not change the page.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['selector', 'text'],
      properties: {
        selector: { type: 'string', description: 'A CSS selector, for example "#comments", ".price" or "article h2". Use "*" to search every element.' },
        text: { type: 'string', description: 'Only keep elements whose own text contains this, ignoring case, for example "Sponsored". Use "" for no filter.' },
      },
    },
  },
  {
    name: 'test_script',
    description: 'Run css and js on the live page and report what happened: errors, how many elements were hidden or added (outermost only, with examples of their text), and how many changed style (colour, border or font). '
      + 'The page is reloaded first if you tested before, so each test starts from the original page. '
      + 'To get a value back, for example to check a sum, end js with a top-level return such as "return total;". '
      + 'Use it to check the code does what was asked before saving. The change stays on screen until the page reloads.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['css', 'js'],
      properties: {
        css: { type: 'string', description: 'Stylesheet to add, for example ".ad { display: none !important; }", or "".' },
        js: { type: 'string', description: 'JavaScript to run once with full DOM access, or "". Top-level await and return are allowed. No chrome.* APIs.' },
      },
    },
  },
  {
    name: 'save_extension',
    description: 'Save the finished extension so it runs on every visit. The user must approve first; the result says whether they did. '
      + 'Call it once, after a test_script run showed the code works. The fields are checked, and any problem is reported back for you to fix.',
    parameters: schemaForModel(SPEC_SCHEMA),
  },
];
const byName = Object.fromEntries(TOOLS.map((t) => [t.name, t]));

// The result of one tool call, as the model will read it. Nothing here throws.
const ok = (content) => ({ ok: true, content });
const err = (error) => ({ ok: false, content: { error } });

export function checkArgs(name, args) {
  const tool = byName[name];
  if (!tool) return `Unknown tool "${name}". Available tools: ${TOOLS.map((t) => t.name).join(', ')}.`;
  const shape = Object.keys(tool.parameters.properties).map((k) => `${k}: ${tool.parameters.properties[k].type}`).join(', ');
  const problems = checkSchema(args, tool.parameters, 'arguments');
  return problems.length ? `Bad arguments for ${name}: ${problems.join('; ')}. Send { ${shape} }.` : null;
}

// env holds what each tool needs from where it runs (the extension, or the eval):
//   find(selector, text)  -> result of findInPage on the live page
//   test(code)            -> result of running testCode(css, js) on a fresh copy of the page
//   pageUrl               -> the page the extension is being built for
//   save(spec)            -> true if the user approved and it was saved, false if they declined
export async function runTool(name, args, env) {
  const bad = checkArgs(name, args);
  if (bad) return err(bad);
  try {
    if (name === 'find_elements') {
      const selector = args.selector.trim();
      if (!selector) return err('selector is empty. Send a CSS selector such as "main h2", or "*" together with some text to look for.');
      const found = await env.find(selector, args.text.trim());
      if (found.invalid) return err(`"${selector}" is not a valid CSS selector (${found.invalid}). Write it like "#comments", ".price" or "article > h2".`);
      if (!found.count) {
        found.hint = args.text.trim()
          ? 'Nothing matches. Try fewer or different words, or selector "*" with only the text.'
          : 'Nothing matches. The page may use other names: try selector "*" with text set to words you can see, to discover them.';
      }
      return ok(found);
    }
    if (name === 'test_script') {
      if (!args.css.trim() && !args.js.trim()) return err('css and js are both empty, so there is nothing to test. Send code in at least one of them.');
      if (args.js.trim()) {
        try { parse(wrapJs(args.js), { ecmaVersion: 'latest', sourceType: 'script' }); } catch (e) {
          return err(`js has a syntax error: ${e.message.replace(/\((\d+):(\d+)\)/, (_, l, c) => `(line ${l - 1}, column ${c})`)}. Fix it and test again.`);
        }
      }
      const report = await env.test(testCode(args.css, args.js));
      if (!report.errors.length && !report.hidden && !report.added && !report.restyled && !report.textChanged) {
        report.hint = 'No errors, but nothing visible changed. Check the selectors with find_elements: they may match nothing.';
      }
      return report.errors.length ? { ok: false, content: { ...report, error: `The code threw: ${report.errors[0]}` } } : ok(report);
    }
    // save_extension
    const problems = checkSpec(args);
    if (problems.length) return err(`Not saved. Fix these and call save_extension again: ${problems.join('; ')}.`);
    if (env.pageUrl && !args.matches.some((m) => urlMatches(m, env.pageUrl))) {
      return err(`Not saved: matches ${JSON.stringify(args.matches)} do not include the current page ${env.pageUrl}. Add a pattern such as "${new URL(env.pageUrl).origin}/*".`);
    }
    return (await env.save(args))
      ? ok({ saved: true, message: `Saved "${args.name}". It now runs on every visit.` })
      : err('The user chose not to save it. Stop and briefly ask what they would like changed.');
  } catch (e) {
    if (e.fatal || e.name === 'AbortError') throw e; // a closed tab or Stop ends the run; retrying cannot help
    return err(`${name} failed: ${e.message}. Try again, or try a different approach.`);
  }
}

// --- Code that runs inside the page. It must not use anything outside itself. ---

export function findInPage(selector, text) {
  let list;
  try { list = [...document.querySelectorAll(selector)]; } catch (e) { return { invalid: e.name === 'SyntaxError' ? 'syntax error' : e.message }; }
  const own = (el) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data).join(' ').replace(/\s+/g, ' ').trim();
  if (text) {
    const want = text.toLowerCase();
    list = list.filter((el) => !['SCRIPT', 'STYLE', 'HEAD', 'TITLE'].includes(el.tagName) && own(el).toLowerCase().includes(want));
  }
  // A short selector that reaches this element: its id, or a path of tags and classes from the nearest id.
  const path = (el) => {
    const parts = [];
    for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
      if (e.id && /^[A-Za-z][\w-]*$/.test(e.id)) { parts.unshift(`#${e.id}`); break; }
      let part = e.tagName.toLowerCase() + [...e.classList].filter((c) => /^[A-Za-z_-][\w-]*$/.test(c)).slice(0, 2).map((c) => `.${c}`).join('');
      const same = e.parentElement ? [...e.parentElement.children].filter((s) => s.tagName === e.tagName) : [];
      if (same.length > 1 && !e.classList.length) part += `:nth-of-type(${same.indexOf(e) + 1})`;
      parts.unshift(part);
      if (parts.length === 4) break;
    }
    return parts.join(' > ');
  };
  return {
    count: list.length,
    examples: list.slice(0, 5).map((el) => ({
      tag: el.tagName.toLowerCase(),
      ...(el.id && { id: el.id }),
      ...(el.classList.length && { classes: [...el.classList].slice(0, 5).join(' ') }),
      text: (el.innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
      html: el.outerHTML.replace(/\s+/g, ' ').slice(0, 200), // shows attributes and children that hold no text
      visible: el.checkVisibility ? el.checkVisibility() : !!el.getClientRects().length,
      selector: path(el),
    })),
  };
}

// The code test_script runs: it notes what is on screen, applies the css and js,
// waits a moment, and reports what changed and what went wrong.
export const testCode = (css, js) => `(async () => {
  const __t_errors = [];
  const __t_onError = (e) => __t_errors.push(String(e.message || e.reason || e));
  addEventListener('error', __t_onError);
  addEventListener('unhandledrejection', __t_onError);
  const __t_realError = console.error;
  console.error = (...a) => { __t_errors.push(a.map(String).join(' ').replace(/^\\[Tinker\\] /, '')); __t_realError.apply(console, a); };
  const __t_shows = (el) => (el.checkVisibility ? el.checkVisibility() : !!el.getClientRects().length);
  const __t_look = (s) => [s.color, s.backgroundColor, s.border, s.outline, s.boxShadow, s.fontSize, s.fontFamily].join();
  const __t_before = new Map();
  for (const el of document.body.querySelectorAll('*')) {
    const s = getComputedStyle(el);
    __t_before.set(el, { shown: __t_shows(el), look: __t_look(s) });
  }
  const __t_text = document.body.innerText;
  let __t_returned;
  try {
    ${css.trim() ? cssToJs(css) : ''}
    ${js.trim() ? `__t_returned = await ${wrapJs(js)}` : ''}
  } catch (e) { __t_errors.push(String(e)); }
  await new Promise((r) => setTimeout(r, 600));
  removeEventListener('error', __t_onError);
  removeEventListener('unhandledrejection', __t_onError);
  console.error = __t_realError;
  // Only the outermost hidden or added elements count, so hiding one post is 1, not 1 plus its insides.
  const gone = new Set();
  let restyled = 0;
  for (const [el, b] of __t_before) {
    if (b.shown && (!el.isConnected || !__t_shows(el))) gone.add(el);
    else if (el.isConnected && b.shown) { const s = getComputedStyle(el); if (__t_look(s) !== b.look) restyled++; }
  }
  const hiddenTop = [...gone].filter((el) => !gone.has(el.parentElement));
  const newOnes = new Set([...document.body.querySelectorAll('*')].filter((el) => !__t_before.has(el) && __t_shows(el)));
  const addedTop = [...newOnes].filter((el) => !newOnes.has(el.parentElement));
  const sample = (els) => els.slice(0, 3).map((el) => (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60) || \`<\${el.tagName.toLowerCase()}>\`);
  const after = document.body.innerText;
  return {
    errors: [...new Set(__t_errors)].slice(0, 3),
    hidden: hiddenTop.length, added: addedTop.length, restyled,
    ...(hiddenTop.length && { hiddenExamples: sample(hiddenTop) }),
    ...(addedTop.length && { addedExamples: sample(addedTop) }),
    textChanged: after !== __t_text,
    ...(__t_returned !== undefined && { returned: (() => { try { return JSON.stringify(__t_returned).slice(0, 600); } catch { return String(__t_returned).slice(0, 600); } })() }),
  };
})()`;
