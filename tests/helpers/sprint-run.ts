/** A made-up fleet-sprint run in the shape of the engine's run state (never a copy of a real one). */
type Obj = Record<string, any>;

export const START = '2026-03-02T08:00:00.000Z';
export const at = (minutes: number): string => new Date(Date.parse(START) + minutes * 60_000).toISOString();
/** Texts that must never leave the device; every place of the run that holds free text carries one. */
export const PRIVATE = 'PRIVATE-TEXT-7731';

export const bead = (id: string, over: Obj = {}): Obj => ({
  id, title: `Title of ${id}`, description: `${PRIVATE} description`, status: 'open', priority: 1, issue_type: 'task', placement: 'sprint', ready: true,
  parent: 'shop-1', created_at: at(-60), updated_at: at(-30), dependencies: [{ issue_id: id, depends_on_id: 'shop-1', type: 'parent-child' }], ...over,
});

export const agent = (id: string, startMin: number, over: Obj = {}): Obj => ({
  type: 'activity', id,
  data: {
    id, type: 'agent', label: `${PRIVATE} first line of the prompt`, member: 'oak', model: 'standard', startTime: Date.parse(at(startMin)), repairAttempt: 0, isRunning: false,
    duration: 60_000, success: true, cost: 0.5, usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 },
    summary: `${PRIVATE} reply`, outputByteLength: 77, outputTruncated: true, ...over,
  },
});
export const working = (id: string, startMin: number, over: Obj = {}): Obj => {
  const a = agent(id, startMin, over);
  for (const k of ['duration', 'success', 'cost', 'usage', 'summary', 'outputByteLength', 'outputTruncated']) delete a.data[k];
  a.data.isRunning = true;
  return a;
};
export const phase = (title: string, from: number, to: number | null, events: Obj[] = []): Obj => ({ title, phaseStartedAt: at(from), phaseEndedAt: to === null ? null : at(to), events });

/** A running sprint: plan approved, the first streak built and one item of it sent back, the second streak being built. */
export function sampleRun(): Obj {
  return {
    status: 'running', runId: 'shop-1-abc123', startedAt: START, updatedAt: at(30), endedAt: null, terminalReason: null, args: { note: PRIVATE },
    pause: { status: 'none', reason: null, since: null, phase: null, group: null, resumeAt: null },
    stats: { totalCost: 2.5, totalTokens: 100, unknownCostCount: 1 },
    tree: [{ title: 'Cycle 1', phases: [
      phase('Initialization', 0, 0),
      phase('Ensure Sprint Branch', 0, 1, [
        { type: 'log', msg: `${PRIVATE} log` },
        { type: 'activity', id: 'c1', data: { id: 'c1', type: 'command', command: `git push ${PRIVATE}`, label: `${PRIVATE} label`, member: 'oak', startTime: Date.parse(at(0)), duration: 5, success: false, error: PRIVATE } },
        { type: 'activity', id: 'c2', data: { id: 'c2', type: 'command', command: 'x', member: 'oak', startTime: Date.parse(at(0)), duration: 5, success: false, failSoft: true } },
      ]),
      phase('Plan C1 R1', 1, 5, [agent('p1', 1), agent('p2', 3, { member: 'elm' })]),
      phase('Develop C1 R1', 5, 10, [
        agent('d1', 5, { label: 'Streak [shop-a1, shop-a2]', success: false, summary: PRIVATE, cost: 0.1 }),
        agent('d1b', 6, { label: 'Streak [shop-a1, shop-a2] (resume, max_turns=30)' }),
      ]),
      phase('Review C1 R1', 10, 15, [agent('r1', 10, { member: 'elm' })]),
      phase('Develop C1 R2', 15, null, [working('d2', 15, { label: 'Streak [shop-b1, shop-b2]' })]),
    ] }],
    extensions: {
      'sprint-args': { branch: 'feat/shop', baseBranch: 'main', goal: 'P1/P2', maxCycles: 3, requirementsFile: `/home/someone/${PRIVATE}` },
      beadsIdentity: { expected: { prefix: 'shop', syncRemote: 'git+https://git.example/acme/shop-beads.git', repoRemote: 'https://git.example/acme/shop.git', dir: `/home/someone/${PRIVATE}` }, warnings: [PRIVATE] },
      beads: {
        goalMax: 2, decomposedParentIds: ['shop-1'], fetchedAt: at(15),
        sprintTasks: [
          bead('shop-1', { issue_type: 'epic', parent: undefined }),
          bead('shop-a1', { status: 'closed', closed_at: at(9), metadata: { streak: 'list', streakOrder: 1, model: 'standard' } }),
          bead('shop-a2', { metadata: { streak: 'list', streakOrder: 2, model: 'standard' } }),
          // The backlog tells which one is worked on: in_progress, not ready, changed last.
          bead('shop-b1', { status: 'in_progress', ready: false, updated_at: at(16), metadata: { streak: 'basket', streakOrder: 1, model: 'premium' } }),
          bead('shop-b2', { metadata: { streak: 'basket', streakOrder: 2, model: 'premium' }, dependencies: [{ issue_id: 'shop-b2', depends_on_id: 'shop-b1', type: 'blocks' }] }),
          bead('shop-c1', { status: 'in_progress', ready: false, updated_at: at(17) }),
        ],
        backlogTasks: [bead('shop-z1', { priority: 4, placement: 'backlog' })],
      },
      decisions: { state: 'running', waitingSince: at(12), setAside: [], pending: [{ decisionId: 'dec-1', beadId: 'shop-a2', question: 'Which colour? ask jo@example.com', options: [{ id: 'a', text: 'red' }, { id: 'b', text: 'blue' }], recommendation: 'red', raisedAt: at(12), recordedAnswer: null }] },
      memberInit: { members: [{ member: 'oak', provider: 'claude', problems: [{ step: 'server', reason: 'member-offline', fix: 'bring the member back online', detail: PRIVATE }], warnings: [PRIVATE] }] },
      'dispatch-tool-calls': { dispatches: [{ member: 'oak', role: 'doer', kb: 2, code: 'unknown', reason: PRIVATE }, { member: 'oak', role: 'doer', kb: 1, code: 3 }] },
      'sprint-analysis': { text: PRIVATE },
    },
  };
}

/** The replies of sampleRun by activity id, as the sprint's own process serves them. */
export const REPLIES: Record<string, string> = {
  p1: JSON.stringify({ status: 'OK', notes: PRIVATE, taskIds: ['shop-a1'] }),
  p2: JSON.stringify({ verdict: 'APPROVED', notes: PRIVATE, findings: [{ id: 'shop-a2', kind: 'missing_test_task', detail: PRIVATE }], taskAssignments: [] }),
  d1b: JSON.stringify({ status: 'VERIFY', closedIds: ['shop-a1'], notes: PRIVATE }),
  r1: JSON.stringify({ verdict: 'CHANGES_NEEDED', notes: PRIVATE, reopenIds: ['shop-a2'], newTasks: [{ title: PRIVATE, description: PRIVATE, priority: 'P1' }] }),
};

export const listRow = (over: Obj = {}): Obj => ({
  sprintId: 'shop-1-abc123', name: 'A small shop', live: true, status: 'running', phase: 'Develop C1 R2', startedAt: START, cost: 2.5, tokens: 100, maxCycles: 3,
  pause: { status: 'none' }, prSourceBranch: 'feat/shop', prTargetBranch: 'main', members: ['oak'], issueRoots: ['shop-1'], port: 45001, ...over,
});
