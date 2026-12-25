import { describe, expect, it } from 'vitest';
import { parseAgentSettings } from './agent-settings.ts';

describe('parseAgentSettings', () => {
  it('reads settings with only a model', () => {
    expect(parseAgentSettings({ model: 'm' })).toEqual({ valid: true, settings: { model: 'm' } });
  });

  it('reads settings with an effort and a turn limit', () => {
    expect(parseAgentSettings({ model: 'm', effort: 'xhigh', maxTurns: 40 })).toEqual({
      valid: true,
      settings: { model: 'm', effort: 'xhigh', maxTurns: 40 },
    });
  });

  it('keeps only the settings, whatever else sits beside them', () => {
    expect(parseAgentSettings({ prompt: 'x.md', model: 'm' })).toEqual({
      valid: true,
      settings: { model: 'm' },
    });
  });

  it.each([
    ['no model', {}],
    ['an empty model', { model: '' }],
    ['a blank model', { model: '  ' }],
    ['a model that is not text', { model: 7 }],
  ])('refuses %s', (_, raw) => {
    expect(parseAgentSettings(raw)).toEqual({
      valid: false,
      problem: 'model must be a non-empty string',
    });
  });

  it('refuses an effort outside the list', () => {
    expect(parseAgentSettings({ model: 'm', effort: 'huge' })).toEqual({
      valid: false,
      problem: 'effort must be one of low, medium, high, xhigh, max',
    });
  });

  it.each([
    ['zero', 0],
    ['a negative number', -3],
    ['a fraction', 1.5],
    ['text', '40'],
  ])('refuses a turn limit that is %s', (_, maxTurns) => {
    expect(parseAgentSettings({ model: 'm', maxTurns })).toEqual({
      valid: false,
      problem: 'maxTurns must be a positive integer',
    });
  });
});
