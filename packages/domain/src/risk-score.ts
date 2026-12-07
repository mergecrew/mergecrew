import picomatch from 'picomatch';

/**
 * Risk score for a changeset (#286). A simple weighted sum:
 *
 *   score = filesChanged + codeLines * 0.1 + testAndDocLines * 0.025
 *           + sensitivePathHits * 10
 *
 * Picked to be inspectable rather than clever: the breakdown is the
 * point. Operators reading the inbox card need to be able to nod and
 * say "yes, that should need my eyes" without reverse-engineering a
 * neural net.
 *
 *   - filesChanged contributes 1 per file → 25 files = 25 points
 *   - code lines contribute 0.1 per edited line → 500 LOC = 50 points
 *     (big diffs without sensitive paths still cross the default
 *     threshold of 50)
 *   - test and doc lines count a quarter as much (0.025): a change that
 *     comes with thorough tests or docs shouldn't need a person for
 *     that reason alone
 *   - sensitivePathHits multiplied by 10 so a single touch to a
 *     flagged path nudges a small diff toward review
 *
 * The threshold lives on the project (`autoMergeThreshold`). A score
 * STRICTLY GREATER than the threshold trips the gate; setting threshold
 * to Infinity is the cheap way to disable.
 */
export interface RiskScoreInput {
  files: { path: string; additions: number; deletions: number }[];
}

export interface RiskScoreSensitiveHit {
  path: string;
  glob: string;
}

export interface RiskScoreBreakdown {
  filesChanged: number;
  linesChanged: number;
  /** Of `linesChanged`, the lines in test and doc files (weighted lower). */
  testAndDocLines?: number;
  sensitiveHits: RiskScoreSensitiveHit[];
  score: number;
}

/** Weight per edited line of code, and per line of tests or docs. */
export const RISK_CODE_LINE_WEIGHT = 0.1;
export const RISK_TEST_DOC_LINE_WEIGHT = 0.025;

const TEST_OR_DOC_PATH = [
  /(^|\/)(test|tests|__tests__|spec|specs|e2e)\//,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /_test\.(go|py)$/,
  /(^|\/)test_[^/]+\.py$/,
  /(^|\/)docs?\//,
  /\.(md|mdx|markdown|rst|txt)$/i,
];

/** Is this path a test or a doc (weighted lower in the risk score)? */
export function isTestOrDocPath(path: string): boolean {
  return TEST_OR_DOC_PATH.some((re) => re.test(path));
}

export function computeRiskScore(
  input: RiskScoreInput,
  sensitivePaths: string[],
): RiskScoreBreakdown {
  const filesChanged = input.files.length;
  const linesChanged = input.files.reduce((sum, f) => sum + f.additions + f.deletions, 0);

  const sensitiveHits: RiskScoreSensitiveHit[] = [];
  if (sensitivePaths.length > 0) {
    const matchers = sensitivePaths.map((glob) => ({
      glob,
      match: picomatch(glob, { dot: true }),
    }));
    for (const f of input.files) {
      for (const m of matchers) {
        if (m.match(f.path)) {
          sensitiveHits.push({ path: f.path, glob: m.glob });
          break; // one hit per file
        }
      }
    }
  }

  const testAndDocLines = input.files
    .filter((f) => isTestOrDocPath(f.path))
    .reduce((sum, f) => sum + f.additions + f.deletions, 0);
  const codeLines = linesChanged - testAndDocLines;
  const score =
    filesChanged +
    codeLines * RISK_CODE_LINE_WEIGHT +
    testAndDocLines * RISK_TEST_DOC_LINE_WEIGHT +
    sensitiveHits.length * 10;
  return { filesChanged, linesChanged, testAndDocLines, sensitiveHits, score };
}
