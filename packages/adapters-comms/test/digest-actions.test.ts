/**
 * Digest buttons say what they do. Slack's Approve and Defer record a
 * decision (Build release ships); there's no Rollback, since a digest only
 * lists changes that haven't shipped. The email links to the change's card.
 */
import { describe, expect, it } from 'vitest';
import { buildDigestBlocks } from '../src/digest-blocks.js';
import { buildDigestEmail } from '../src/digest-email.js';

const cs = {
  id: 'cs-1',
  title: 'Add dark mode',
  whyParagraph: null,
  status: 'dev_deployed',
  riskChip: 'low',
  prNumber: 4,
  prUrl: 'https://github.com/acme/web/pull/4',
};
const project = { slug: 'web', name: 'Web' };
const eod = new Date('2026-01-02T18:00:00Z');

describe('digest buttons', () => {
  it('Slack offers Approve and Defer, which record a decision', () => {
    const { blocks } = buildDigestBlocks({ project, changesets: [cs], eod });
    const actions = blocks.find((b) => b.type === 'actions');
    expect(actions.elements.map((e: any) => [e.text.text, e.value])).toEqual([
      ['Approve', 'digest:promote:cs-1'],
      ['Defer', 'digest:defer:cs-1'],
    ]);
    const context = JSON.stringify(blocks.find((b) => b.type === 'context'));
    expect(context).toMatch(/record your decision/);
    expect(context).toMatch(/Build release/);
  });

  it('email links each change to its card on the Digests page', () => {
    const { html } = buildDigestEmail({
      orgSlug: 'acme',
      orgName: 'Acme',
      project,
      changesets: [cs],
      eod,
      webBaseUrl: 'https://app.example.test',
    });
    expect(html).toContain(
      'href="https://app.example.test/orgs/acme/projects/web/digest/2026-01-02#changeset-cs-1"',
    );
    expect(html).toContain('Review in Mergecrew');
    expect(html).not.toMatch(/action=(promote|rollback|defer)/);
  });
});
