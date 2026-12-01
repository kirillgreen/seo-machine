// Reads a `claude -p --output-format stream-json --verbose` transcript: the final
// result event (reply, cost, turns, denials) and every tool call the agent made.

export function parseTranscript(text) {
  const events = [];
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // A partial last line from a killed run is skipped.
    }
  }
  const result = [...events].reverse().find((e) => e.type === 'result') ?? null;
  const toolUses = [];
  for (const e of events) {
    if (e.type !== 'assistant') continue;
    for (const block of e.message?.content ?? []) {
      if (block.type === 'tool_use') toolUses.push({ name: block.name, input: block.input ?? {} });
    }
  }
  const lastText = [...events].reverse()
    .filter((e) => e.type === 'assistant')
    .flatMap((e) => (e.message?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text))
    .find((t) => t && t.trim());
  const usage = result?.usage ?? {};
  const tokens = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']
    .reduce((sum, k) => sum + (Number(usage[k]) || 0), 0);
  return {
    completed: result?.subtype === 'success' && result?.is_error === false,
    subtype: result?.subtype ?? 'no-result',
    reply: (typeof result?.result === 'string' && result.result.trim()) ? result.result : (lastText ?? ''),
    costUsd: result?.total_cost_usd ?? null,
    durationMs: result?.duration_ms ?? null,
    numTurns: result?.num_turns ?? null,
    tokens,
    denials: result?.permission_denials ?? [],
    toolUses,
    bash: toolUses.filter((t) => t.name === 'Bash').map((t) => String(t.input.command ?? '')),
  };
}

// Tool-call counts by name, for grading.json's execution_metrics.
export function toolCounts(toolUses) {
  const counts = {};
  for (const t of toolUses) counts[t.name] = (counts[t.name] ?? 0) + 1;
  return counts;
}
