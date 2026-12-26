// Turns a finished run into a readable log: every query, reply, tool call and tool result, in order.
const FENCE = '`'.repeat(3);
const json = (v) => [`${FENCE}json`, JSON.stringify(v, null, 2), FENCE].join('\n');
const quoted = (text) => text.replace(/^/gm, '> ');

// [{ calls: [{ name }] }] reads as "find_elements ×2, test_script ×1".
export function toolsUsed(history) {
  const n = {};
  for (const c of history.flatMap((m) => m.calls ?? [])) n[c.name] = (n[c.name] ?? 0) + 1;
  return Object.entries(n).map(([name, k]) => `${name} ×${k}`).join(', ') || 'none';
}

export function formatLog({ request, page, model, result }) {
  const { history, turns, toolCalls, latencyMs, usage, cost } = result;
  const out = [
    `# ${request}`, '',
    `- **Page:** ${page.url}`,
    `- **Model:** ${model.label}`,
    `- **Tools used:** ${toolsUsed(history)}`,
    `- **Run:** ${turns} model calls, ${toolCalls} tool calls, ${(latencyMs / 1000).toFixed(1)}s, ${(usage.input + usage.output).toLocaleString('en')} tokens, $${cost.toFixed(4)}`,
    '- **Sent with every query:** the system prompt (extension/lib/agent.js) and the three tool definitions (extension/lib/tools.js)',
  ];
  let query = 0;
  history.forEach((m, i) => {
    if (m.role === 'user') out.push('', '**User**', '', quoted(m.text));
    if (m.role === 'assistant') {
      query++;
      out.push('', `## Query ${query}`, '', query === 1 ? 'Sent: the request above.' : `Sent: everything above (${i} messages).`, '');
      out.push(m.calls.length ? '**LLM response**' : '**Final result**');
      if (m.text) out.push('', quoted(m.text));
      for (const c of m.calls) {
        out.push('', `**Tool call:** ${c.name} (id ${c.id})`, '', c.argsError ? `The arguments were not valid JSON: ${c.argsError}` : json(c.args));
      }
    }
    if (m.role === 'tool') for (const r of m.results) out.push('', `**Tool result:** ${r.name} (id ${r.id})`, '', json(r.content));
  });
  return `${out.join('\n')}\n`;
}
