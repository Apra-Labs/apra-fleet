import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadCostJs } from './helpers/load-cost-js.mjs';

const { buildExecutionSummary, buildSprintSummary } = loadCostJs();

// -- shared sample logEntries --------------------------------------------------

const SAMPLE_LOG = [
  { cycle: 1, phase: 'Plan',    label: 'plan-commit-c1',   outTokens:  900, costUsd: 0.013, ts: '2026-06-26T09:00:00Z' },
  { cycle: 1, phase: 'Develop', label: 'iter-c1-i0',       outTokens: 2800, costUsd: 0.042, ts: '2026-06-26T09:05:00Z' },
  { cycle: 1, phase: 'Develop', label: 'iter-c1-i1',       outTokens: 2200, costUsd: 0.033, ts: '2026-06-26T09:18:00Z' },
  { cycle: 1, phase: 'Test',    label: 'CHANGES NEEDED',   outTokens:  700, costUsd: 0.010, ts: '2026-06-26T09:25:00Z' },
  { cycle: 1, phase: 'Harvest', label: 'harvester',        outTokens:  600, costUsd: 0.009, ts: '2026-06-26T09:35:00Z' },
];

test('buildExecutionSummary: per-phase cost totals appear in output', () => {
  // Plan costUsd = 0.013 -> $0.0130
  const { summaryText } = buildExecutionSummary(SAMPLE_LOG, {
    cycleCount: 1, goalMet: true, goal: 'g', tasksOpen: 0, openIssueIds: [],
  });
  assert.ok(summaryText.includes('$0.0130'), 'Plan phase cost $0.0130 must appear');
});

// -- Assertions unique to this file (the rest were duplicates of sprint-cost.test.mjs)

test('buildExecutionSummary: reviewer feedback round noted when CHANGES NEEDED label present', () => {
  const { summaryText } = buildExecutionSummary(SAMPLE_LOG, {
    cycleCount: 1, goalMet: true, goal: 'g', tasksOpen: 0, openIssueIds: [],
  });
  assert.match(summaryText, /reviewer CHANGES-NEEDED|CHANGES-NEEDED.*round/,
    'must note reviewer CHANGES NEEDED / feedback round');
});


test('buildExecutionSummary: goalMet=false risks section is non-empty', () => {
  const { summaryText } = buildExecutionSummary(SAMPLE_LOG, {
    cycleCount: 1, goalMet: false, goal: 'ship module', tasksOpen: 1,
    openIssueIds: ['BD-3'],
  });
  const risksIdx = summaryText.indexOf('Risks remaining');
  assert.ok(risksIdx >= 0, 'Risks remaining section must be present');
  const risksRegion = summaryText.slice(risksIdx);
  assert.doesNotMatch(risksRegion, /None -- goal met/,
    'risks section must NOT say "None -- goal met" when goalMet=false');
  assert.ok(risksRegion.includes('BD-3'), 'risks section must list open issue BD-3');
});

test('buildExecutionSummary: goalMet=true risks section shows none', () => {
  const { summaryText } = buildExecutionSummary(SAMPLE_LOG, {
    cycleCount: 1, goalMet: true, goal: 'ship it', tasksOpen: 0, openIssueIds: [],
  });
  assert.ok(summaryText.includes('_None -- goal met._'),
    'risks section must show "None -- goal met." when goal is met');
});


test('buildExecutionSummary: null logEntries handled gracefully', () => {
  assert.doesNotThrow(() => {
    const { summaryText } = buildExecutionSummary(null, {
      cycleCount: 0, goalMet: false, goal: '', tasksOpen: 0, openIssueIds: [],
    });
    assert.ok(typeof summaryText === 'string', 'must return string even with null logEntries');
  });
});
