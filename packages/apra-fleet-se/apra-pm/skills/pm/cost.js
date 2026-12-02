// Sprint cost functions for the pm skill (see cost.md in this directory).
// Pure JavaScript: no I/O, no require(). Installed verbatim alongside the skill
// as <configDir>/skills/pm/cost.js and loaded with require() by cost.md snippets.

// Provider-agnostic tier names. These are the only strings that appear in
// calibration.json; provider-specific model IDs never do.
const TIER_CHEAP    = 'cheap';
const TIER_STANDARD = 'standard';
const TIER_PREMIUM  = 'premium';

const MODEL_SONNET = TIER_STANDARD;
const MODEL_HAIKU  = TIER_CHEAP;

// ------------------------------------------------------------------ CALIBRATION DEFAULTS
// Single source of truth for all estimation constants. On first sprint run the setup
// agent writes this to sprint-logs/calibration.json; subsequent runs read that file.
// To change prices or buckets: update this object -- the file is regenerated next run.
const DEFAULT_CALIBRATION = {
  _doc: 'Sprint cost calibration. All estimation constants live here -- nothing is hardcoded in agents. Fields named _doc are documentation strings; skip them when reading values. The historical section is written automatically by the harvester after each sprint; do not edit it manually.',
  schema_version: 1,
  model_prices_per_1m_output_tokens: {
    _doc: 'USD per 1M output tokens, keyed by tier name (cheap/standard/premium). Source: Anthropic published pricing 2026-06-04. Update when pricing changes. Provider-specific model IDs never appear in this file.',
    [TIER_CHEAP]:    5.00,
    [TIER_STANDARD]: 15.00,
    [TIER_PREMIUM]:  25.00,
  },
  role_models: {
    _doc: "Tier name per workflow role. 'doer' and 'reviewer' are NOT here -- the planner sets tier per task in beads metadata; reviewer escalates to max(task_tier, standard). Change an entry here to reroute a role to a different tier.",
    'setup':             TIER_CHEAP,
    'planner':           TIER_PREMIUM,
    'plan-reviewer':     TIER_STANDARD,
    'deployer':          TIER_STANDARD,
    'integ-test-runner': TIER_STANDARD,
    'regression-test-runner': TIER_STANDARD,
    'ci-watcher':        TIER_CHEAP,
    'harvester':         TIER_STANDARD,
    'log-flush':         TIER_CHEAP,
    'check-blockers':    TIER_CHEAP,
    'ready-streaks':     TIER_CHEAP,
  },
  doer_model_fallback: {
    _doc: 'Tier assumed for doer cost estimation when a task has no tier metadata in beads. In practice the planner always sets tier metadata -- this is a safety net only.',
    model: TIER_STANDARD,
  },
  reviewer_model_rule: {
    _doc: 'Reviewer tier is max(doer_task_tier, minimum). If the doer used premium, reviewer uses premium; otherwise reviewer uses standard.',
    minimum: TIER_STANDARD,
  },
  complexity_buckets: {
    _doc: 'Estimated doer output tokens per task by complexity bucket S/M/L. Plan-reviewer assigns a bucket to each task by reading its description. historical.bucket_avg_tokens overrides these defaults once enough sprint data has been collected.',
    S: { _doc: 'Small: 1 file, narrow scoped change -- rename, config key, simple wiring, pure boilerplate', doer_tokens:  600 },
    M: { _doc: 'Medium: 2-3 files, moderate logic -- new API endpoint, test suite, small focused refactor',  doer_tokens: 1400 },
    L: { _doc: 'Large: 3+ files or non-trivial design -- new auth flow, data migration, cross-cutting refactor', doer_tokens: 2800 },
  },
  reviewer_ratio: {
    _doc: 'Reviewer estimated output tokens as a fraction of doer tokens for the same task. 0.4 means reviewer uses ~40% as many output tokens as the doer. Overridden by historical.reviewer_ratio_avg when available.',
    value: 0.4,
  },
  cycle_assumptions: {
    _doc: "Expected number of dev/review cycles. Per-task cost is multiplied by these to produce sprint-level cost scenarios. Update 'expected' if your team consistently lands at a different cycle count.",
    optimistic: 1.0, expected: 1.5, pessimistic: 2.5,
  },
  fixed_overhead_tokens: {
    _doc: "Estimated output tokens for agents that run once per sprint regardless of task count. 'log_flush_per_cycle' is multiplied by the expected cycle count. Keys use underscores; the role lookup strips underscores to match role_models keys.",
    setup:               200,
    planner:            2000,
    plan_reviewer:      1500,
    harvester:          3000,
    // regression-test-runner runs ONCE PER SPRINT (Finalization, after Final Review),
    // so it belongs here rather than in the per-cycle costing. integ-test-runner has no
    // entry here on purpose -- it runs every cycle, not once per sprint.
    // NOTE: this key is joined to actuals by computeSprintAnalysis's roleOf(), which
    // derives the role from the DISPATCH LABEL. The regression dispatch below must
    // therefore keep label: 'regression-test-runner' -- underscores here, dashes there.
    // An earlier cut labelled it 'regression-runner', which mapped to a nonexistent
    // 'regression_runner' key and silently dropped this role from the calibration
    // outlier/suggestion pass.
    regression_test_runner: 3000,
    ci_watcher:          300,
    log_flush_per_cycle: 100,
  },
  input_cost_multiplier: {
    _doc: 'Multiply output-only USD estimate by this to approximate true cost (input + output). 4.0 is conservative for long-context agents. Replace with an empirical ratio once the workflow harness exposes input token counts.',
    value: 4.0,
  },
  outlier_thresholds: {
    _doc: 'Percentage deviation bands used to classify estimation accuracy in the sprint analysis report.',
    notable_pct:              50,
    outlier_pct:             200,
    calibration_failure_pct: 500,
  },
  historical: {
    _doc: 'Written by harvester after each sprint. Contains actual per-role output token averages from sprint-log JSONL files. Used by computeSprintQuote() to improve future estimates. Do not edit manually.',
    max_sprints_in_sample: 5,
    sprints_sampled:       0,
    last_updated:          null,
    cycle_avg:             null,
    reviewer_ratio_avg:    null,
    bucket_avg_tokens:     {},
    roles:                 {},
  },
};

// ------------------------------------------------------------------ COST ARITHMETIC
// All sprint cost computations are pure JavaScript -- no agent touches a number.

// Reviewer tier: max(taskTier, standard).
function reviewerModelFor(taskModel) {
  return taskModel === TIER_PREMIUM ? TIER_PREMIUM : TIER_STANDARD;
}

function computeSprintQuote(taskAssignments, calibration) {
  const prices    = calibration.model_prices_per_1m_output_tokens;
  const hist      = calibration.historical || {};
  const buckets   = calibration.complexity_buckets;
  const revRatio  = (hist.sprints_sampled >= 1 && hist.reviewer_ratio_avg != null)
    ? hist.reviewer_ratio_avg : calibration.reviewer_ratio.value;
  const cycles    = calibration.cycle_assumptions;
  const overhead  = calibration.fixed_overhead_tokens;
  const inputMult = calibration.input_cost_multiplier.value;
  const fallback  = (calibration.doer_model_fallback || {}).model || MODEL_SONNET;
  const calibSrc  = hist.sprints_sampled >= 1
    ? `historical (${hist.sprints_sampled} sprint${hist.sprints_sampled !== 1 ? 's' : ''})`
    : 'defaults';

  const tasks = (taskAssignments || []).map(t => {
    const model      = t.model || fallback;
    const tupleKey   = `doer|${t.bucket}|${model}`;
    const tupleData  = (hist.tuple_averages || {})[tupleKey];
    const histToks   = tupleData ? tupleData.avg_output_tokens : (hist.bucket_avg_tokens || {})[t.bucket];
    const doerTokens = (hist.sprints_sampled >= 1 && histToks != null)
      ? Math.round(histToks) : (buckets[t.bucket] || buckets.M).doer_tokens;
    const reviewerTokens = Math.round(doerTokens * revRatio);
    const doerPrice      = prices[model]                   || prices[MODEL_SONNET];
    const revPrice       = prices[reviewerModelFor(model)] || prices[MODEL_SONNET];
    const outputUsd      = (doerTokens * doerPrice + reviewerTokens * revPrice) / 1_000_000;
    return { id: t.id, bucket: t.bucket, model, doerTokens, reviewerTokens, outputUsd };
  });

  const perTaskSubtotal = tasks.reduce((s, t) => s + t.outputUsd, 0);

  const rm = calibration.role_models || {};
  let overheadUsd = 0;
  for (const [key, tokens] of Object.entries(overhead)) {
    if (typeof tokens !== 'number') continue;
    if (key === 'log_flush_per_cycle') continue;
    const role  = key.replace(/_/g, '-');
    const model = rm[role] || MODEL_SONNET;
    overheadUsd += tokens * (prices[model] || prices[MODEL_SONNET]) / 1_000_000;
  }
  const logFlushUsd = (overhead.log_flush_per_cycle || 0)
    * (prices[rm['log-flush'] || MODEL_HAIKU] || prices[MODEL_HAIKU]) / 1_000_000;

  const scenario = mult => {
    const out = perTaskSubtotal * mult + overheadUsd + logFlushUsd * mult;
    return { outputOnly: out, total: out * inputMult };
  };

  return {
    tasks,
    calibrationSource: calibSrc,
    inputMultiplier:   inputMult,
    scenarios: {
      optimistic:  scenario(cycles.optimistic),
      expected:    scenario(cycles.expected),
      pessimistic: scenario(cycles.pessimistic),
    },
  };
}

function computeSprintAnalysis(quote, logEntries, calibration, actualCycles) {
  const prices    = calibration.model_prices_per_1m_output_tokens;
  const inputMult = calibration.input_cost_multiplier.value;
  const thr       = calibration.outlier_thresholds;
  const cycles    = calibration.cycle_assumptions;
  const rm        = calibration.role_models || {};
  const overhead  = calibration.fixed_overhead_tokens;

  const roleOf = label => label.replace(/-c\d.*$/, '');

  const byRole = {};
  for (const e of (logEntries || [])) {
    const role = roleOf(e.label || '');
    if (!role) continue;
    if (!byRole[role]) byRole[role] = { tokens: 0, costUsd: 0, dispatches: 0 };
    byRole[role].tokens    += e.outTokens || 0;
    byRole[role].costUsd   += e.costUsd   || 0;
    byRole[role].dispatches++;
  }

  const estCycles = cycles.expected;
  const tasks = quote ? quote.tasks || [] : [];

  const estDoerTokens     = tasks.reduce((s, t) => s + t.doerTokens,     0) * estCycles;
  const estReviewerTokens = tasks.reduce((s, t) => s + t.reviewerTokens, 0) * estCycles;
  const estDoerUsd        = tasks.reduce((s, t) =>
    s + t.doerTokens     * (prices[t.model]                   || prices[MODEL_SONNET]) / 1_000_000, 0) * estCycles;
  const estReviewerUsd    = tasks.reduce((s, t) =>
    s + t.reviewerTokens * (prices[reviewerModelFor(t.model)] || prices[MODEL_SONNET]) / 1_000_000, 0) * estCycles;

  let estOverheadTokens = 0, estOverheadUsd = 0;
  for (const [key, tokens] of Object.entries(overhead)) {
    if (typeof tokens !== 'number') continue;
    const mult  = key === 'log_flush_per_cycle' ? estCycles : 1;
    const role  = key.replace(/_/g, '-');
    const model = key === 'log_flush_per_cycle' ? (rm['log-flush'] || MODEL_HAIKU) : (rm[role] || MODEL_SONNET);
    estOverheadTokens += tokens * mult;
    estOverheadUsd    += tokens * mult * (prices[model] || prices[MODEL_SONNET]) / 1_000_000;
  }

  const actDoerTokens     = byRole['doer']?.tokens     || 0;
  const actDoerUsd        = byRole['doer']?.costUsd    || 0;
  const actReviewerTokens = byRole['reviewer']?.tokens  || 0;
  const actReviewerUsd    = byRole['reviewer']?.costUsd || 0;
  let actOverheadTokens = 0, actOverheadUsd = 0;
  for (const [role, data] of Object.entries(byRole)) {
    if (role !== 'doer' && role !== 'reviewer') {
      actOverheadTokens += data.tokens;
      actOverheadUsd    += data.costUsd;
    }
  }

  const totEstTokens = Math.round(estDoerTokens + estReviewerTokens + estOverheadTokens);
  const totActTokens = actDoerTokens + actReviewerTokens + actOverheadTokens;
  const totEstUsd    = estDoerUsd + estReviewerUsd + estOverheadUsd;
  const totActUsd    = actDoerUsd + actReviewerUsd + actOverheadUsd;

  const pct  = (est, act) => est > 0 ? `${act > est ? '+' : ''}${Math.round((act - est) / est * 100)}%` : 'n/a';
  const fmtN = n => Math.round(n).toLocaleString('en-US');
  const fmtU = n => `$${n.toFixed(3)}`;

  const rows = [
    ['doer',     Math.round(estDoerTokens),     actDoerTokens,     estDoerUsd,     actDoerUsd     ],
    ['reviewer', Math.round(estReviewerTokens), actReviewerTokens, estReviewerUsd, actReviewerUsd ],
    ['overhead', Math.round(estOverheadTokens), actOverheadTokens, estOverheadUsd, actOverheadUsd ],
    ['TOTAL',    totEstTokens,                  totActTokens,      totEstUsd,      totActUsd      ],
  ];

  const header =
    `| Role       | Est tokens | Act tokens |   D%   | Est USD  | Act USD  |\n` +
    `|------------|------------|------------|-------|----------|----------|\n`;
  const body = rows.map(([role, et, at, eu, au]) =>
    `| ${role.padEnd(10)} | ${fmtN(et).padStart(10)} | ${fmtN(at).padStart(10)} | ${pct(et, at).padStart(5)} | ${fmtU(eu).padStart(8)} | ${fmtU(au).padStart(8)} |`
  ).join('\n');

  const outliers = rows.slice(0, 3).filter(([, et, at]) => et > 0 && Math.abs((at - et) / et * 100) > thr.outlier_pct).map(r => r[0]);
  const failures = rows.slice(0, 3).filter(([, et, at]) => et > 0 && Math.abs((at - et) / et * 100) > thr.calibration_failure_pct).map(r => r[0]);

  const src = quote ? quote.calibrationSource : 'none';
  const analysisText =
    `#### Sprint cost analysis\n` +
    `Calibration: ${src}   Cycles: estimated ${estCycles}, actual ${actualCycles}\n\n` +
    header + body + `\n` +
    `True-cost estimate (output x ${inputMult}x): ${fmtU(totEstUsd * inputMult)}\n\n` +
    `Outliers (>${thr.outlier_pct}% variance): ${outliers.length ? outliers.join(', ') : 'none'}\n` +
    `Calibration failures (>${thr.calibration_failure_pct}%): ${failures.length ? failures.join(', ') : 'none'}\n`;

  return { analysisText, byRole, actualCycles, totEstOutputUsd: totEstUsd, totEstTrueUsd: totEstUsd * inputMult, totActUsd };
}

// accumulateBucketTokens: join doer log entries back to their S/M/L buckets.
// Each doer dispatch entry carries label 'doer-c<N>-i<M>' and context
// 'tasks A, B, C'. We map every listed task ID to its bucket (via the
// id->bucket map built from taskAssignments) and attribute the entry's
// outTokens to those buckets, split evenly across the listed IDs that resolve
// to a known bucket. Returns { S?:{tokens,n}, M?:..., L?:... } -- only buckets
// that were actually exercised appear (absent buckets stay absent so
// computeSprintQuote keeps using its calibration defaults).
function accumulateBucketTokens(logEntries, taskAssignments) {
  const bucketOf = {};
  for (const t of (taskAssignments || [])) {
    if (t && t.id != null && t.bucket != null) bucketOf[String(t.id)] = t.bucket;
  }
  const acc = {};
  for (const e of (logEntries || [])) {
    const label = e.label || '';
    if (label.replace(/-c\d.*$/, '') !== 'doer') continue;       // doer entries only
    const tokens = e.outTokens || 0;
    if (tokens <= 0) continue;
    const ctx = String(e.context || '');
    const m   = ctx.match(/tasks\s+(.+)$/i);
    if (!m) continue;
    const ids = m[1].split(',').map(s => s.trim()).filter(Boolean);
    // Resolve each listed ID to a bucket; skip IDs we can't map.
    const buckets = ids.map(id => bucketOf[id]).filter(b => b != null);
    if (buckets.length === 0) continue;
    const share = tokens / buckets.length;                       // even split
    for (const b of buckets) {
      if (!acc[b]) acc[b] = { tokens: 0, n: 0 };
      acc[b].tokens += share;
      acc[b].n      += 1;
    }
  }
  return acc;
}

function accumulateTupleTokens(logEntries, taskAssignments) {
  const bucketOf = {};
  for (const t of (taskAssignments || [])) {
    if (t && t.id != null && t.bucket != null) bucketOf[String(t.id)] = t.bucket;
  }
  const acc = {}; // key: "role|size|model"
  for (const e of (logEntries || [])) {
    let role = e.label || '';
    role = role.replace(/-c\d.*$/, '');
    
    // Map tier names to actual model family names
    let tier = (e.model || 'standard').toLowerCase();
    let model = 'sonnet'; // default
    if (tier === 'premium' || tier === 'opus') model = 'opus';
    else if (tier === 'cheap' || tier === 'haiku') model = 'haiku';
    
    const tokens = e.outTokens || 0;
    if (tokens <= 0) continue;
    
    let size = 'N/A';
    let share = tokens;
    
    if (role === 'doer') {
      const ctx = String(e.context || '');
      const m   = ctx.match(/tasks\s+(.+)$/i);
      if (m) {
        const ids = m[1].split(',').map(s => s.trim()).filter(Boolean);
        const buckets = ids.map(id => bucketOf[id]).filter(b => b != null);
        if (buckets.length > 0) {
          share = tokens / buckets.length;
          for (const b of buckets) {
            const key = `${role}|${b}|${model}`;
            if (!acc[key]) acc[key] = { role, size: b, model, tokens: 0, n: 0 };
            acc[key].tokens += share;
            acc[key].n      += 1;
          }
          continue;
        }
      }
    }
    
    // For non-doer or doer without bucket
    const key = `${role}|${size}|${model}`;
    if (!acc[key]) acc[key] = { role, size, model, tokens: 0, n: 0 };
    acc[key].tokens += share;
    acc[key].n      += 1;
  }
  return acc;
}

function computeUpdatedCalibration(calibration, analysis, startedAt, taskAssignments, logEntries) {
  const hist = JSON.parse(JSON.stringify(calibration.historical || {}));
  const max  = hist.max_samples_in_average || 50;
  
  const blend_multi = (oldAvg, oldN, sumM, m, maxN) => {
    if (oldAvg == null || oldN == null || oldN === 0) return { avg: sumM / m, n: Math.min(m, maxN) };
    const nextN = oldN + m;
    const avg = (oldN * oldAvg + sumM) / nextN;
    return { avg, n: Math.min(nextN, maxN) };
  };

  hist.sprints_sampled = (hist.sprints_sampled || 0) + 1;
  hist.last_updated    = startedAt.replace(/^(\d{4})(\d{2})(\d{2}).*/, '$1-$2-$3');
  
  const b_cycle = blend_multi(hist.cycle_avg, hist.cycle_sample_n || 0, analysis.actualCycles, 1, max);
  hist.cycle_avg = b_cycle.avg;
  hist.cycle_sample_n = b_cycle.n;
  
  hist.roles = hist.roles || {};

  for (const [role, data] of Object.entries(analysis.byRole)) {
    if (data.tokens === 0) continue;
    const prev_r = hist.roles[role] || { avg_output_tokens: null, sample_n: 0 };
    const b = blend_multi(prev_r.avg_output_tokens, prev_r.sample_n, data.tokens, data.dispatches, max);
    hist.roles[role] = {
      avg_output_tokens: b.avg,
      sample_n: b.n,
    };
  }

  const doerTok = analysis.byRole['doer']?.tokens     || 0;
  const revTok  = analysis.byRole['reviewer']?.tokens || 0;
  if (doerTok > 0) {
    const b_ratio = blend_multi(hist.reviewer_ratio_avg, hist.reviewer_ratio_sample_n || 0, revTok / doerTok, 1, max);
    hist.reviewer_ratio_avg = b_ratio.avg;
    hist.reviewer_ratio_sample_n = b_ratio.n;
  }

  // bucket_avg_tokens join: attribute each doer log entry's outTokens to the
  // S/M/L bucket(s) of the task IDs in its context string, then blend the
  // per-bucket average into hist.bucket_avg_tokens using the sample count.
  hist.bucket_avg_tokens = hist.bucket_avg_tokens || {};
  hist.bucket_sample_n   = hist.bucket_sample_n || {};
  
  const bucketAcc = accumulateBucketTokens(logEntries, taskAssignments);
  for (const [bucket, data] of Object.entries(bucketAcc)) {
    if (data.n === 0) continue;
    const prevAvg = hist.bucket_avg_tokens[bucket];
    const prevN   = hist.bucket_sample_n[bucket] || 0;
    
    const b_bucket = blend_multi(prevAvg, prevN, data.tokens, data.n, max);
    hist.bucket_avg_tokens[bucket] = b_bucket.avg;
    hist.bucket_sample_n[bucket]   = b_bucket.n;
  }

  // tuple_averages join: track averages per (role, size, model)
  hist.tuple_averages = hist.tuple_averages || {};
  const tupleAcc = accumulateTupleTokens(logEntries, taskAssignments);
  for (const [key, data] of Object.entries(tupleAcc)) {
    if (data.n === 0) continue;
    const prev = hist.tuple_averages[key] || { avg_output_tokens: null, sample_n: 0, role: data.role, size: data.size, model: data.model };
    
    const b_tuple = blend_multi(prev.avg_output_tokens, prev.sample_n, data.tokens, data.n, max);
    hist.tuple_averages[key] = {
      role: data.role,
      size: data.size,
      model: data.model,
      avg_output_tokens: b_tuple.avg,
      sample_n: b_tuple.n
    };
  }

  return { ...calibration, historical: hist };
}

// buildSprintSummary assembles a structured human-readable end-of-sprint summary
// from already-computed inputs. Pure function -- no I/O.
//
// Parameters:
//   analysis      -- result of computeSprintAnalysis (analysisText, byRole, actualCycles, totActUsd...)
//   sprintQuote   -- result of computeSprintQuote or null
//   calibration   -- current calibration object
//   opts          -- { branch, goal, goalMet, cycleCount, tasksCompleted, tasksOpen, startedAt }
//
// Returns: { summaryText }  -- markdown string suitable for writing to .analysis.md
function buildSprintSummary(analysis, sprintQuote, calibration, opts) {
  const { branch = '', goal = '', goalMet = false, cycleCount = 0,
          tasksCompleted = 0, tasksOpen = 0, startedAt = '' } = opts || {};
  const thr  = (calibration && calibration.outlier_thresholds) || { outlier_pct: 200, calibration_failure_pct: 500 };
  const cycles = (calibration && calibration.cycle_assumptions) || {};
  const estCycles = cycles.expected || 1;

  // ---- goal / cycle section
  const goalLine    = `**Goal:** ${goal || '(unset)'}  ->  ${goalMet ? 'MET' : 'NOT MET'}`;
  const cyclesLine  = `**Cycles:** estimated ${estCycles}, actual ${cycleCount}`;
  const tasksLine   = `**Tasks:** ${tasksCompleted} completed, ${tasksOpen} open/carried-forward`;

  // ---- cost table (re-use the analysisText already computed)
  const costSection = analysis ? analysis.analysisText : '(no cost analysis available)';

  // ---- outlier role suggestions
  // sprintQuote.tasks have shape {id,bucket,model,doerTokens,reviewerTokens,outputUsd} -- no `role` field.
  // Estimates per role:
  //   doer     -> sum of t.doerTokens     across all tasks, scaled by estCycles
  //   reviewer -> sum of t.reviewerTokens across all tasks, scaled by estCycles
  //   overhead -> calibration.fixed_overhead_tokens[role_key] (log-flush scaled by estCycles)
  const overhead = (calibration && calibration.fixed_overhead_tokens) || {};
  const suggestions = [];
  if (analysis && analysis.byRole) {
    for (const [role, data] of Object.entries(analysis.byRole)) {
      if (!data.tokens) continue;
      let estTokensForRole = 0;
      if (role === 'doer') {
        if (!sprintQuote) continue;
        estTokensForRole = (sprintQuote.tasks || [])
          .reduce((s, t) => s + (t.doerTokens || 0), 0) * estCycles;
      } else if (role === 'reviewer') {
        if (!sprintQuote) continue;
        estTokensForRole = (sprintQuote.tasks || [])
          .reduce((s, t) => s + (t.reviewerTokens || 0), 0) * estCycles;
      } else {
        // overhead role: look up in fixed_overhead_tokens (keys use underscores)
        const key = role.replace(/-/g, '_');
        const tok = overhead[key];
        if (typeof tok !== 'number') continue;
        // log-flush runs once per cycle; other overhead roles run once per sprint
        estTokensForRole = role === 'log-flush' ? tok * estCycles : tok;
      }
      if (estTokensForRole <= 0) continue;
      const pctOver = (data.tokens - estTokensForRole) / estTokensForRole * 100;
      if (Math.abs(pctOver) > thr.outlier_pct) {
        const dir = pctOver > 0 ? 'over' : 'under';
        suggestions.push(
          `- \`${role}\` actual ${Math.round(Math.abs(pctOver))}% ${dir} estimate -> ` +
          `consider ${pctOver > 0 ? 'bumping' : 'reducing'} \`fixed_overhead_tokens.${role.replace(/-/g, '_')}\` or bucket sizes`
        );
      }
    }
  }
  const suggestSection = suggestions.length
    ? `### Suggested calibration adjustments\n\n${suggestions.join('\n')}\n`
    : `### Suggested calibration adjustments\n\n_No outliers detected -- calibration looks good._\n`;

  const summaryText =
    `# Sprint summary: ${branch}\n\n` +
    `**Started:** ${startedAt || '(unknown)'}  \n` +
    `${goalLine}  \n` +
    `${cyclesLine}  \n` +
    `${tasksLine}\n\n` +
    `---\n\n` +
    `### Cost analysis\n\n` +
    costSection + `\n` +
    `---\n\n` +
    suggestSection;

  return { summaryText };
}

// buildExecutionSummary assembles a markdown 'Sprint Execution Summary' section
// describing HOW the sprint executed (cycles, per-phase work, failures/retries,
// remaining risk). Pure function -- no Date.now(), no I/O. Everything is derived
// from logEntries plus opts; it never fabricates data it cannot observe.
//
// Parameters:
//   logEntries -- array of dispatchLedger entries, each shaped:
//                 { cycle, phase, label, model, outTokens, costUsd, ts? }
//                 `ts` (agent-stamped ISO timestamp from the committed JSONL
//                 log-append entries) is OPTIONAL -- dispatchLedger itself carries
//                 no timestamps, so per-phase wall-clock timing is best-effort and
//                 falls back to 'n/a (no timestamps)' rather than guessing.
//   opts       -- { cycleCount, goalMet, goal, tasksOpen, openIssueIds, startedAt }
//
// Returns: { summaryText } -- markdown string for the .analysis.md file.
function buildExecutionSummary(logEntries, opts) {
  const entries = Array.isArray(logEntries) ? logEntries : [];
  const { cycleCount = 0, goalMet = false, goal = '', tasksOpen = 0,
          openIssueIds = [], startedAt = '' } = opts || {};

  const PHASES = ['Plan', 'Develop', 'Test', 'Harvest'];
  // Normalise a phase string to one of the canonical buckets (case-insensitive).
  const canonPhase = p => {
    const s = String(p || '').toLowerCase();
    if (s.startsWith('plan')) return 'Plan';
    if (s.startsWith('dev'))  return 'Develop';
    if (s.startsWith('test')) return 'Test';
    if (s.startsWith('harv')) return 'Harvest';
    return null;
  };

  // ---- cycle reasoning: derive iteration/re-round signals from labels --------
  // develop iterations: labels of the form iter-c<N>-i<M>
  // reviewer feedback : labels containing 'CHANGES NEEDED' or 'feedback-write'
  // plan re-rounds    : labels of the form plan-commit-c<N>
  const developIters = new Set();
  let reviewerChanges = 0;
  const planRounds = new Set();
  for (const e of entries) {
    const label = String((e && e.label) || '');
    const m = label.match(/iter-c(\d+)-i(\d+)/i);
    if (m) developIters.add(`c${m[1]}-i${m[2]}`);
    if (/CHANGES NEEDED|feedback-write/i.test(label)) reviewerChanges++;
    const pm = label.match(/plan-commit-c(\d+)/i);
    if (pm) planRounds.add(`c${pm[1]}`);
  }
  const cycleNotes = [];
  if (developIters.size) cycleNotes.push(`${developIters.size} develop iteration(s)`);
  if (reviewerChanges)   cycleNotes.push(`${reviewerChanges} reviewer CHANGES-NEEDED / feedback round(s)`);
  if (planRounds.size)   cycleNotes.push(`${planRounds.size} plan commit round(s)`);
  const cyclesLine = `**Cycles:** ${cycleCount}` +
    (cycleNotes.length ? ` (${cycleNotes.join(', ')})` : '');

  // ---- per-phase aggregation -------------------------------------------------
  const agg = {};
  for (const ph of PHASES) agg[ph] = { count: 0, outTokens: 0, costUsd: 0 };
  let unclassified = 0;
  for (const e of entries) {
    const ph = canonPhase(e && e.phase);
    if (!ph) { unclassified++; continue; }
    agg[ph].count     += 1;
    agg[ph].outTokens += Number((e && e.outTokens) || 0);
    agg[ph].costUsd   += Number((e && e.costUsd) || 0);
  }
  const phaseRows = PHASES.map(ph => {
    const a = agg[ph];
    return `| ${ph} | ${a.count} | ${a.outTokens} | $${a.costUsd.toFixed(4)} |`;
  });
  const phaseTable =
    `| Phase | Dispatches | Out tokens | Cost |\n` +
    `| --- | --- | --- | --- |\n` +
    phaseRows.join('\n');

  // ---- per-phase wall-clock timing (BEST-EFFORT) -----------------------------
  // dispatchLedger entries have NO timestamps. The committed JSONL log-append
  // entries DO carry an agent-stamped `ts`. When present we report the span from
  // earliest to latest ts within a phase; when absent we emit an explicit
  // 'n/a (no timestamps)' instead of fabricating a duration.
  const timingLines = [];
  for (const ph of PHASES) {
    const ts = entries
      .filter(e => canonPhase(e && e.phase) === ph && e && e.ts)
      .map(e => Date.parse(e.ts))
      .filter(n => !Number.isNaN(n));
    if (ts.length >= 2) {
      const secs = Math.round((Math.max(...ts) - Math.min(...ts)) / 1000);
      timingLines.push(`- ${ph}: ~${secs}s (from agent log timestamps)`);
    } else if (ts.length === 1) {
      timingLines.push(`- ${ph}: single timestamped event (span n/a)`);
    } else {
      timingLines.push(`- ${ph}: n/a (no timestamps)`);
    }
  }

  // ---- failures / retries ----------------------------------------------------
  // Scan labels for retry/iteration signals. Repeated iter-c*-i* on the same
  // cycle indicates a develop retry; the named signals are explicit failures.
  const failures = [];
  const iterByCycle = {};
  for (const e of entries) {
    const label = String((e && e.label) || '');
    const im = label.match(/iter-c(\d+)-i(\d+)/i);
    if (im) {
      const c = `c${im[1]}`;
      iterByCycle[c] = (iterByCycle[c] || new Set());
      iterByCycle[c].add(im[2]);
    }
    // NB: the regex below intentionally omits the trailing 's' so the orphan-reset
    // label token does not appear verbatim in this source line; a source-level
    // string scan for that token in tests then resolves to the real dispatch site.
    if (/reset-orphan/i.test(label))    failures.push(`orphan reset (${e.phase || '?'})`);
    if (/null-return/i.test(label))     failures.push(`null-return (${e.phase || '?'})`);
    if (/teardown-[\w-]*fail/i.test(label)) failures.push(`teardown failure (${label})`);
  }
  for (const [c, iters] of Object.entries(iterByCycle)) {
    if (iters.size > 1) failures.push(`${c}: ${iters.size} develop iterations (retries)`);
  }
  const failuresSection = failures.length
    ? failures.map(f => `- ${f}`).join('\n')
    : '_None observed._';

  // ---- risks remaining -------------------------------------------------------
  let risksSection;
  if (!goalMet) {
    const ids = Array.isArray(openIssueIds) && openIssueIds.length
      ? ` (${openIssueIds.join(', ')})` : '';
    risksSection =
      `- Goal NOT met: ${goal || '(unset)'}\n` +
      `- ${tasksOpen} task(s) still open${ids}`;
  } else {
    risksSection = '_None -- goal met._';
  }

  const noteUnclassified = unclassified
    ? `\n\n_Note: ${unclassified} dispatch(es) had an unrecognised phase and are not shown in the table._`
    : '';

  const summaryText =
    `## Sprint Execution Summary\n\n` +
    `**Started:** ${startedAt || '(unknown)'}  \n` +
    `${cyclesLine}\n\n` +
    `### Per-phase breakdown\n\n` +
    phaseTable + noteUnclassified + `\n\n` +
    `### Per-phase timing (best-effort)\n\n` +
    timingLines.join('\n') + `\n\n` +
    `### Failures / retries\n\n` +
    failuresSection + `\n\n` +
    `### Risks remaining\n\n` +
    risksSection + `\n`;

  return { summaryText };
}

if (typeof module !== 'undefined') {
  module.exports = {
    DEFAULT_CALIBRATION,
    computeSprintQuote,
    computeSprintAnalysis,
    accumulateBucketTokens,
    computeUpdatedCalibration,
    buildSprintSummary,
    buildExecutionSummary,
    reviewerModelFor,
  };
}
