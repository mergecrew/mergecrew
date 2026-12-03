import { describe, expect, it } from 'vitest';
import {
  BACKEND_ENGINEER_SYSTEM_PROMPT,
  CODER_SYSTEM_PROMPT,
  DOC_WRITER_SYSTEM_PROMPT,
  FOLLOW_UPS_AS_ISSUES,
  FRONTEND_ENGINEER_SYSTEM_PROMPT,
} from '../src/loop.js';

describe('follow-ups go to the tracker, not to backlog files', () => {
  it('is in the stock prompts of the agents that write', () => {
    for (const p of [
      CODER_SYSTEM_PROMPT,
      BACKEND_ENGINEER_SYSTEM_PROMPT,
      FRONTEND_ENGINEER_SYSTEM_PROMPT,
      DOC_WRITER_SYSTEM_PROMPT,
    ]) {
      expect(p).toContain(FOLLOW_UPS_AS_ISSUES);
    }
    expect(FOLLOW_UPS_AS_ISSUES).toMatch(/tracker\.create_issue/);
    expect(FOLLOW_UPS_AS_ISSUES).toMatch(/Never record follow-ups, TODO lists or backlogs in repository files/);
  });
});
