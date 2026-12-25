import { describe, expect, it } from 'vitest';
import { readProposal, triageOutput } from './triage-output.ts';

describe('the triage output (jhancarlosmj/conductor#57)', () => {
  const proposal = { issue: 12, label: 'spec', reason: 'Describe una pieza entera.' };

  it('gives back from its schema the output as the model wrote it, which the triage accepts', async () => {
    const checked = await triageOutput(12, 'ready-for-agent').schema['~standard'].validate(
      proposal,
    );

    expect(checked).toEqual({ value: proposal });
    expect('value' in checked && readProposal(checked.value, 12, 'ready-for-agent')).toEqual({
      valid: true,
      value: { label: 'spec', reason: 'Describe una pieza entera.' },
    });
  });

  it('takes a label the model wrote in other case, and gives back its own name (jhancarlosmj/conductor#65)', () => {
    expect(readProposal({ ...proposal, label: 'Ready-For-Human' }, 12, 'listo')).toEqual({
      valid: true,
      value: { label: 'ready-for-human', reason: 'Describe una pieza entera.' },
    });
    expect(readProposal({ ...proposal, label: 'LISTO' }, 12, 'listo')).toEqual({
      valid: true,
      value: { label: 'ready-for-agent', reason: 'Describe una pieza entera.' },
    });
  });

  it("takes the project's ready label for an agent ticket, and refuses the default one", () => {
    const agent = { issue: 12, label: 'listo', reason: 'Un agente puede.' };

    expect(readProposal(agent, 12, 'listo')).toEqual({
      valid: true,
      value: { label: 'ready-for-agent', reason: 'Un agente puede.' },
    });
    expect(readProposal({ ...agent, label: 'ready-for-agent' }, 12, 'listo')).toEqual({
      valid: false,
      problem: '`label` is not one of spec, ready-for-human, listo, needs-info',
    });
  });

  it('refuses through its schema what readProposal refuses', async () => {
    const checked = await triageOutput(12, 'ready-for-agent').schema['~standard'].validate({
      ...proposal,
      issue: 13,
    });

    expect(checked).toEqual({
      issues: [{ message: 'the proposal is about issue #13, not #12' }],
    });
  });
});
