jest.mock('@mergecrew/adapters-vcs', () => ({ getGitHubAppCredentials: jest.fn(() => null) }));

import { MAX_RUNS_PER_START, RUN_INSTRUCTION_MAX, RUN_USD_CAP_MAX, ValidationError } from '@mergecrew/domain';
import { parseRunNowRequest, planningAgentKind, profileRunCaps } from './run-now-options';

const A = '00000000-0000-4000-8000-0000000000a1';
const B = '00000000-0000-4000-8000-0000000000b2';

describe('parseRunNowRequest', () => {
  it('treats an empty body and the older { intentId } body as a plain run', () => {
    expect(parseRunNowRequest(undefined)).toEqual({ withOptions: false });
    expect(parseRunNowRequest({})).toEqual({ withOptions: false });
    expect(parseRunNowRequest({ intentId: A })).toEqual({ intentIds: [A], withOptions: false });
    expect(parseRunNowRequest({ intentId: '' })).toEqual({ withOptions: false });
  });

  it('reads every option', () => {
    expect(
      parseRunNowRequest({
        intentIds: [A, B, A],
        instruction: '  Keep it under 50 lines.  ',
        budgetProfile: 'research',
        usdCap: 1.234,
        planOnly: true,
      }),
    ).toEqual({
      intentIds: [A, B],
      instruction: 'Keep it under 50 lines.',
      budgetProfile: 'research',
      usdCap: 1.23,
      planOnly: true,
      withOptions: true,
    });
    expect(parseRunNowRequest({ next: 3, planOnly: false })).toEqual({ next: 3, withOptions: true });
    expect(parseRunNowRequest({ next: 1, instruction: '   ' })).toEqual({ next: 1, withOptions: true });
  });

  it.each([
    [{ intentIds: [A], next: 1 }, 'not both'],
    [{ intentId: A, intentIds: [B] }, 'not both'],
    [{ intentIds: [] }, 'at least one'],
    [{ intentIds: ['nope'] }, 'task id'],
    [{ intentIds: Array.from({ length: MAX_RUNS_PER_START + 1 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`) }, `at most ${MAX_RUNS_PER_START}`],
    [{ next: 0 }, 'from 1 to'],
    [{ next: MAX_RUNS_PER_START + 1 }, 'from 1 to'],
    [{ next: 1.5 }, 'from 1 to'],
    [{ next: '2' }, 'from 1 to'],
    [{ instruction: 42 }, 'must be text'],
    [{ instruction: 'x'.repeat(RUN_INSTRUCTION_MAX + 1) }, 'under'],
    [{ budgetProfile: 'Not A Name' }, 'budget profile'],
    [{ usdCap: 0 }, 'positive'],
    [{ usdCap: -1 }, 'positive'],
    [{ usdCap: '5' }, 'positive'],
    [{ usdCap: Number.POSITIVE_INFINITY }, 'positive'],
    [{ usdCap: RUN_USD_CAP_MAX + 1 }, 'at most'],
    [{ usdCap: 0.001 }, 'at least $0.01'],
    [{ planOnly: 'yes' }, 'true or false'],
    ['text', 'must be an object'],
  ])('rejects %j', (body, message) => {
    expect(() => parseRunNowRequest(body)).toThrow(ValidationError);
    expect(() => parseRunNowRequest(body)).toThrow(message);
  });
});

describe('planningAgentKind', () => {
  const workflows = (agents: string[]) => ({ lifecycle: { workflows: [{ id: 'wf', agents, out: [], transitions: [] }] } });

  it('finds the planner of a careful or roster graph', () => {
    expect(planningAgentKind({ graphProfile: 'careful', graphYaml: null }, {})).toBe('Planner');
    expect(planningAgentKind({ graphProfile: 'roster', graphYaml: null }, {})).toBe('PM');
  });

  it('reads workflow agents for the workflow profile, built-in refs included', () => {
    expect(planningAgentKind({ graphProfile: 'fast', graphYaml: null }, workflows(['discovery', 'pm']) as any)).toBe('PM');
    expect(
      planningAgentKind({ graphProfile: 'fast', graphYaml: null }, {
        ...workflows(['builder']),
        agents: { builder: { kind: 'Coder' } },
      } as any),
    ).toBeNull();
  });

  it('treats a custom graph that fails validation as no graph', () => {
    expect(planningAgentKind({ graphProfile: 'custom', graphYaml: 'nonsense: [' }, workflows(['planner']) as any)).toBe(
      'Planner',
    );
  });
});

describe('profileRunCaps', () => {
  it('lists profiles with their whole-run caps', () => {
    expect(
      profileRunCaps({ budgetProfiles: { research: { run: { usd: 4 }, agents: {} }, default: { agents: {} } } } as any),
    ).toEqual([
      { name: 'default', runUsd: null, runTokens: null },
      { name: 'research', runUsd: 4, runTokens: null },
    ]);
    expect(profileRunCaps(null)).toEqual([]);
  });
});
