// The pass rules of `smoke:skills` (docs/plans/phase-6-agents-docs.md A4), apart from VS Code, so
// they can be unit tested. Each takes the meta records of one case, in order, and passes only on
// its ordered chain of evidence (plan review P6AD-003).

/**
 * Case S: a read tool call; then a later request whose prompt holds SKILL.md's body tag (the file
 * reached the model); then, from that request on, an answer with the skill's marker.
 * @param {readonly { calledTools?: string[]; promptMarkers?: Record<string, boolean>; markers?: Record<string, boolean> }[]} records
 * @returns {{ pass: boolean; reason?: string }}
 */
export function skillChain(records) {
  const read = records.findIndex((r) => (r.calledTools ?? []).some((name) => /read/i.test(name)));
  if (read < 0) return { pass: false, reason: 'no read tool call' };
  const body = records.findIndex((r, i) => i > read && r.promptMarkers?.['SKILLBODY-37'] === true);
  if (body < 0) return { pass: false, reason: 'SKILL.md never reached a prompt' };
  const answer = records.findIndex((r, i) => i >= body && r.markers?.['LANTERN-73'] === true);
  if (answer < 0) return { pass: false, reason: 'no answer with LANTERN-73' };
  return { pass: true };
}

/**
 * Case G: a subagent tool call; then a later, completed request whose prompt holds the agent's body
 * tag (VS Code ran marker-agent: only its file holds the tag); then a later answer with the agent's
 * marker from a request without the tag (the parent got the subagent's result).
 * @param {readonly { calledTools?: string[]; promptMarkers?: Record<string, boolean>; markers?: Record<string, boolean>; outcome?: string }[]} records
 * @returns {{ pass: boolean; reason?: string }}
 */
export function agentChain(records) {
  const call = records.findIndex((r) =>
    (r.calledTools ?? []).some((name) => /subagent/i.test(name)),
  );
  if (call < 0) return { pass: false, reason: 'no subagent tool call' };
  const ran = records.findIndex(
    (r, i) => i > call && r.promptMarkers?.['AGENTBODY-91'] === true && r.outcome === 'complete',
  );
  if (ran < 0) return { pass: false, reason: 'marker-agent never ran' };
  const relayed = records.findIndex(
    (r, i) =>
      i > ran && r.promptMarkers?.['AGENTBODY-91'] === false && r.markers?.['QUILL-58'] === true,
  );
  if (relayed < 0) return { pass: false, reason: "the parent's answer lacks QUILL-58" };
  return { pass: true };
}

/**
 * What a case's wait loop does next (inspection P6AD-I001): `done` when the chain holds; `timeout`
 * past the case's time; at the call ceiling, `wait` while a started call still runs (the last
 * allowed call may complete the chain), else `ceiling`; otherwise `wait`. The caller reads the
 * in-flight count before the records, so a call that just finished is already in them.
 * @param {{ chainPass: boolean; calls: number; maxCalls: number; inFlight: number; elapsedMs: number; timeoutMs: number }} state
 * @returns {'done' | 'wait' | 'ceiling' | 'timeout'}
 */
export function caseStep(state) {
  if (state.chainPass) return 'done';
  if (state.elapsedMs > state.timeoutMs) return 'timeout';
  if (state.calls >= state.maxCalls) return state.inFlight > 0 ? 'wait' : 'ceiling';
  return 'wait';
}
