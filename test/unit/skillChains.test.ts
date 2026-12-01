// phase-6-agents-docs.md A4 and plan review P6AD-003: smoke:skills passes a case only on its
// ordered chain of evidence, never on a marker or a tool name alone.
import { describe, expect, it } from 'vitest';
import { agentChain, caseStep, skillChain } from '../../scripts/lib/skillChains.mjs';

const read = { calledTools: ['read_file'], promptMarkers: { 'SKILLBODY-37': false } };
const skillRead = { promptMarkers: { 'SKILLBODY-37': true }, markers: { 'LANTERN-73': true } };

describe('skillChain (case S)', () => {
  it('passes on a read call, then the body in a prompt, then the marker', () => {
    expect(skillChain([read, skillRead])).toEqual({ pass: true });
    // The answer may come a request later.
    expect(
      skillChain([
        read,
        { promptMarkers: { 'SKILLBODY-37': true }, markers: { 'LANTERN-73': false } },
        { promptMarkers: { 'SKILLBODY-37': true }, markers: { 'LANTERN-73': true } },
      ]),
    ).toEqual({ pass: true });
  });

  it('fails without a read call, without the body, or without the marker', () => {
    expect(skillChain([skillRead])).toMatchObject({ pass: false, reason: 'no read tool call' });
    expect(skillChain([read, { markers: { 'LANTERN-73': true } }])).toMatchObject({
      pass: false,
      reason: 'SKILL.md never reached a prompt',
    });
    expect(skillChain([read, { promptMarkers: { 'SKILLBODY-37': true } }])).toMatchObject({
      pass: false,
      reason: 'no answer with LANTERN-73',
    });
    // The body must come after the read call, not before it.
    expect(skillChain([skillRead, read])).toMatchObject({ pass: false });
  });
});

describe('agentChain (case G)', () => {
  const call = { calledTools: ['runSubagent'], promptMarkers: { 'AGENTBODY-91': false } };
  const ran = { promptMarkers: { 'AGENTBODY-91': true }, outcome: 'complete' };
  const relayed = { promptMarkers: { 'AGENTBODY-91': false }, markers: { 'QUILL-58': true } };

  it('passes on the call, then the agent run, then the relayed answer', () => {
    expect(agentChain([call, ran, relayed])).toEqual({ pass: true });
  });

  it('fails when the parent only read the agent file or never called a subagent', () => {
    // A marker in an answer without a subagent call (the parent read the file itself).
    expect(agentChain([{ calledTools: ['read_file'] }, relayed])).toMatchObject({
      pass: false,
      reason: 'no subagent tool call',
    });
    // A subagent call that never ran marker-agent (a generic subagent, or an error).
    expect(
      agentChain([call, { ...ran, promptMarkers: { 'AGENTBODY-91': false } }, relayed]),
    ).toMatchObject({ pass: false, reason: 'marker-agent never ran' });
    expect(agentChain([call, { ...ran, outcome: 'error' }, relayed])).toMatchObject({
      pass: false,
      reason: 'marker-agent never ran',
    });
  });

  it("fails when the marker appears only in the subagent's own answer", () => {
    expect(
      agentChain([
        call,
        { ...ran, markers: { 'QUILL-58': true } },
        { markers: { 'QUILL-58': false } },
      ]),
    ).toMatchObject({ pass: false, reason: "the parent's answer lacks QUILL-58" });
  });
});

describe('caseStep (inspection P6AD-I001)', () => {
  const base = {
    chainPass: false,
    calls: 3,
    maxCalls: 8,
    inFlight: 0,
    elapsedMs: 1000,
    timeoutMs: 60_000,
  };

  it('is done when the chain holds, even at the ceiling', () => {
    expect(caseStep({ ...base, chainPass: true, calls: 8 })).toBe('done');
  });

  it('waits for the last allowed call to finish before giving up at the ceiling', () => {
    expect(caseStep({ ...base, calls: 8, inFlight: 1 })).toBe('wait');
    expect(caseStep({ ...base, calls: 8, inFlight: 0 })).toBe('ceiling');
  });

  it('ends at the timeout, and waits otherwise', () => {
    expect(caseStep({ ...base, calls: 8, inFlight: 1, elapsedMs: 60_001 })).toBe('timeout');
    expect(caseStep(base)).toBe('wait');
  });
});
