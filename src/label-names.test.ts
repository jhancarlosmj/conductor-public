import { describe, expect, it } from 'vitest';
import { hasLabel, inNamespace, labelKey, sameLabel } from './label-names.ts';

describe('label names, as GitHub compares them (jhancarlosmj/conductor#65)', () => {
  it('take two names that differ only in case for one label', () => {
    expect(sameLabel('Ready-For-Agent', 'ready-for-agent')).toBe(true);
    expect(sameLabel('AGENT:REVIEW', 'agent:review')).toBe(true);
    expect(labelKey('Conductor:Paused')).toBe(labelKey('conductor:paused'));
  });

  it('tell apart two names that differ in anything else', () => {
    expect(sameLabel('ready-for-agent', 'ready-for-agents')).toBe(false);
    expect(sameLabel('ready-for-agent', 'ready for agent')).toBe(false);
  });

  it('put a name in a namespace whatever its case, and only by its prefix and colon', () => {
    expect(inNamespace('agent:new', 'agent')).toBe(true);
    expect(inNamespace('Agent:New', 'agent')).toBe(true);
    expect(inNamespace('CONDUCTOR:x', 'conductor')).toBe(true);
    expect(inNamespace('agents:new', 'agent')).toBe(false);
    expect(inNamespace('agent', 'agent')).toBe(false);
    expect(inNamespace('my-agent:new', 'agent')).toBe(false);
  });

  it('find a label in a list whatever its case there', () => {
    expect(hasLabel(['bug', 'Ready-For-Agent'], 'ready-for-agent')).toBe(true);
    expect(hasLabel(['bug'], 'ready-for-agent')).toBe(false);
  });
});
