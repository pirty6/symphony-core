/**
 * npm run tune -- --model <id>    Tune a model's profile by measurement and propose it.
 *   --copilot                      a Copilot model (default: the one on SYMPHONY_MODEL_URL)
 *   --rounds N (2)                 rounds of the calibration task per candidate
 *   --budget MINUTES (60)          stop trying options when the next would not fit
 *   --name NAME                    the profile's name (default: from the model id)
 * npm run tune -- --apply <dir>    Copy a proposal into the profiles checkout (SYMPHONY_PROFILES_DIR
 *                                  or --profiles DIR) to review and commit there.
 *
 * Every candidate's run is saved, every request to a local model goes through a ledger of its
 * own (so its sampling is the candidate's), and the proposal comes with its evidence: the server
 * checks and each candidate's measures on every core pillar. Nothing is used until you apply it.
 */
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { calibrate, CALIBRATION_TASK } from './eval/calibration.js';
import { runEval } from './eval/harness.js';
import { ENGINE_VERSION } from './core/migrate.js';
import {
  DEFAULT_PROFILE,
  profileFor,
  profilesWith,
  type ModelProfile,
  type Sampling,
} from './core/model-profiles.js';
import { parseProfile } from './core/profile-data.js';
import type { ServerCheck } from './core/server-checks.js';
import type { PlayedRound } from './core/trial-outcome.js';
import {
  dimensionsFor,
  PILLAR_MEASURES,
  scoreTrial,
  weigh,
  type Candidate,
  type Trial,
} from './core/tuning.js';
import { envConfig, makeProvider } from './runtime/factory.js';
import { startLedger } from './runtime/model-ledger.js';
import { loadProfiles } from './runtime/profile-store.js';
import { checkServer } from './runtime/server-checks.js';
import { loadRun } from './runtime/store.js';
import { tune, type TuneResult } from './runtime/tuner.js';

const TUNING_DIR = join(homedir(), '.symphony', 'tuning');
const LEDGER_DIR = join(homedir(), '.symphony', 'model-ledger');
const MODEL_CARD_TIMEOUT_MS = 5000;

const option = (args: readonly string[], name: string): string | undefined => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};

const slug = (model: string): string =>
  model
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

interface Target {
  readonly model: string;
  readonly name: string;
  readonly local: boolean;
  /** Where a local model's requests go (the server itself, never another ledger). */
  readonly upstream?: string;
}

function targetOf(args: readonly string[]): Target {
  const local = !args.includes('--copilot');
  const model = option(args, '--model') ?? process.env.SYMPHONY_MODEL_ID;
  if (!model) throw new Error('name the model: --model <id>');
  const url = process.env.SYMPHONY_MODEL_URL?.trim();
  const upstream = process.env.SYMPHONY_MODEL_UPSTREAM?.trim() ?? url?.replace(/\/v1\/?$/, '');
  if (local && !upstream)
    throw new Error('set SYMPHONY_MODEL_UPSTREAM (or SYMPHONY_MODEL_URL) to the model server');
  return {
    model,
    name: option(args, '--name') ?? slug(model),
    local,
    ...(upstream ? { upstream } : {}),
  };
}

/** The sampling the model's authors recommend (Hugging Face generation_config.json), if any. */
async function modelCard(model: string): Promise<Sampling | undefined> {
  try {
    const answer = await fetch(
      `https://huggingface.co/${model}/resolve/main/generation_config.json`,
      {
        signal: AbortSignal.timeout(MODEL_CARD_TIMEOUT_MS),
      },
    );
    const config = answer.ok ? ((await answer.json()) as Record<string, unknown>) : {};
    const picked = Object.fromEntries(
      (['temperature', 'top_p', 'top_k'] as const)
        .filter((k) => typeof config[k] === 'number')
        .map((k) => [k, config[k] as number]),
    );
    return Object.keys(picked).length > 0 ? picked : undefined;
  } catch {
    return undefined;
  }
}

const loaded = (): readonly ModelProfile[] => {
  const dir = process.env.SYMPHONY_PROFILES_DIR?.trim();
  return dir ? loadProfiles(dir).profiles : [];
};

/** The profile the model plays with today, renamed, with what the server checks say it needs. */
function startOf(t: Target, checks: readonly ServerCheck[]): Candidate {
  const today = t.local
    ? profileFor({ model: t.model, local: true }, profilesWith(loaded())).profile
    : DEFAULT_PROFILE;
  const { source: _source, ...rest } = today;
  const needs = checks.flatMap((c) => (c.needs ? [c.needs] : []));
  const server = [...new Set([...(rest.server ?? []), ...needs])];
  return {
    label: `start (${today.name})`,
    profile: {
      ...rest,
      name: t.name,
      matches: `^${escapeRegex(t.model)}$`,
      ...(t.local ? { local: true } : {}),
      ...(server.length > 0 ? { server } : {}),
    },
  };
}

/** One round as the tuner weighs it: the check's verdict and measures, and the saved run. */
async function roundOf(
  runsDir: string,
  result: {
    pass: boolean;
    measures?: Readonly<Record<string, number>>;
    recordSize?: { run: number };
  },
): Promise<PlayedRound> {
  const saved = await loadRun(join(runsDir, `${CALIBRATION_TASK.id}-1.json`)).catch(
    () => undefined,
  );
  return {
    pass: result.pass,
    ...(result.measures ? { measures: result.measures } : {}),
    ...(result.recordSize ? { recordChars: result.recordSize.run } : {}),
    ...(saved ? { run: saved.run } : {}),
  };
}

/** One round of one candidate, through the real provider with the candidate's own profile. */
async function playRound(
  t: Target,
  dir: string,
  c: Candidate,
  index: number,
  round: number,
): Promise<PlayedRound> {
  const tag = `${t.name}:t${index}`;
  const ledger = t.local
    ? await startLedger({
        upstream: t.upstream!,
        dir: LEDGER_DIR,
        port: 0,
        profiles: [c.profile],
        modelProfile: tag,
      })
    : undefined;
  const env = {
    ...process.env,
    SYMPHONY_PROFILES_DIR: '',
    ...(ledger ? { SYMPHONY_MODEL_URL: ledger.url, SYMPHONY_MODEL_ID: t.model } : {}),
  };
  const runsDir = join(dir, `t${index}`, `r${round}`);
  try {
    const report = await runEval({
      tasks: [CALIBRATION_TASK],
      library: [calibrate],
      providerName: t.local ? 'local' : 'copilot',
      repoRoot: process.cwd(),
      runsDir,
      provider: (workspace, pattern) =>
        makeProvider({
          provider: t.local ? 'local' : 'copilot',
          pattern,
          workingDirectory: workspace,
          ...envConfig(env),
          ...(t.local ? {} : { model: t.model }),
          profiles: [c.profile],
          modelProfile: tag,
        }),
    });
    return await roundOf(runsDir, report.results[0]!);
  } finally {
    await ledger?.close();
  }
}

/** The server checks, recorded by a ledger that adds no sampling (no profiles of its own). */
async function checksThroughLedger(t: Target): Promise<ServerCheck[]> {
  const ledger = await startLedger({
    upstream: t.upstream!,
    dir: LEDGER_DIR,
    port: 0,
    profiles: [],
  });
  const key = process.env.SYMPHONY_MODEL_KEY?.trim();
  try {
    return await checkServer({ url: ledger.url, model: t.model, ...(key ? { key } : {}) });
  } finally {
    await ledger.close();
  }
}

const fixed = (n: number, digits = 2) => Number(n.toFixed(digits));

function describeTrial(trial: Trial, chosen: boolean): string {
  const s = scoreTrial(trial.outcome);
  const measures = PILLAR_MEASURES.map((m) => `${m.measure} ${fixed(s[m.measure])}`).join(' · ');
  return `${chosen ? '★' : ' '} ${trial.label}\n    ${measures}`;
}

function evidenceOf(
  t: Target,
  checks: readonly ServerCheck[],
  card: Sampling | undefined,
  result: TuneResult,
  rounds: number,
  budget: number,
) {
  const start = result.trials[0];
  const best = result.best;
  const versus =
    start && best ? weigh(scoreTrial(best.outcome), scoreTrial(start.outcome)) : undefined;
  return {
    model: t.model,
    local: t.local,
    tunedAt: new Date().toISOString(),
    symphonyEngine: ENGINE_VERSION,
    calibration: { task: CALIBRATION_TASK.id, rounds, budgetMinutes: budget },
    stopped: result.stopped,
    // The starting profile played twice: how far apart a noisy measure came out with nothing changed.
    noise: Object.fromEntries(Object.entries(result.noise).map(([k, v]) => [k, fixed(v)])),
    ...(result.repeat
      ? { repeat: { label: result.repeat.label, measures: scoreTrial(result.repeat.outcome) } }
      : {}),
    serverChecks: checks,
    ...(card ? { modelCard: card } : {}),
    chosen: best?.label,
    ...(versus
      ? {
          versusStart: {
            better: versus.better.map((m) => `${m.pillar}: ${m.measure}`),
            worse: versus.worse.map((m) => `${m.pillar}: ${m.measure}`),
          },
        }
      : {}),
    trials: result.trials.map((trial) => ({
      label: trial.label,
      measures: scoreTrial(trial.outcome),
    })),
  };
}

async function propose(args: readonly string[]): Promise<void> {
  const t = targetOf(args);
  const rounds = Number(option(args, '--rounds') ?? 2);
  const budget = Number(option(args, '--budget') ?? 60);
  const dir = join(TUNING_DIR, t.name, new Date().toISOString().replace(/[:.]/g, '-'));
  console.log(
    `tuning ${t.model} (${t.local ? 'your server' : 'Copilot'}): ${rounds} rounds a candidate, ${budget} min`,
  );
  const checks = t.local ? await checksThroughLedger(t) : [];
  checks.forEach((c) =>
    console.log(`  ${c.ok ? '✔' : '✘'} ${c.name}: ${c.detail}${c.needs ? ` → ${c.needs}` : ''}`),
  );
  const card = t.local ? await modelCard(t.model) : undefined;
  const result = await tune({
    start: startOf(t, checks),
    dimensions: dimensionsFor({
      local: t.local,
      notes: checks.flatMap((c) => (c.note ? [c.note] : [])),
      ...(card ? { modelCard: card } : {}),
    }),
    budgetMs: budget * 60_000,
    measureNoise: true,
    now: Date.now,
    rounds,
    playRound: (c, i, round) => playRound(t, dir, c, i, round),
    onTrial: (trial) => console.log(describeTrial(trial, false)),
  });
  if (!result.best) throw new Error('no candidate finished');
  const proposal = {
    ...result.best.profile,
    description: `${t.model}, tuned ${new Date().toISOString().slice(0, 10)}: ${result.best.label}`,
  };
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'proposal.json'), `${JSON.stringify(proposal, null, 2)}\n`);
  await writeFile(
    join(dir, 'evidence.json'),
    `${JSON.stringify(evidenceOf(t, checks, card, result, rounds, budget), null, 2)}\n`,
  );
  console.log(
    `\n${result.trials.map((trial) => describeTrial(trial, trial === result.best)).join('\n')}`,
  );
  const noise = Object.entries(result.noise)
    .map(([k, v]) => `${k} ×${fixed(v)}`)
    .join(', ');
  if (noise)
    console.log(`\nnoise (the start played twice): ${noise}; smaller differences do not count`);
  console.log(`\nproposal and evidence: ${dir}\nto use it: npm run tune -- --apply ${dir}`);
}

/** Copies a proposal (checked again) into the profiles checkout; committing it is yours to do. */
async function apply(args: readonly string[]): Promise<void> {
  const from = option(args, '--apply')!;
  const profilesDir = option(args, '--profiles') ?? process.env.SYMPHONY_PROFILES_DIR?.trim();
  if (!profilesDir)
    throw new Error('set SYMPHONY_PROFILES_DIR or --profiles to the profiles checkout');
  const { profile, errors } = parseProfile(
    JSON.parse(await readFile(join(from, 'proposal.json'), 'utf8')),
  );
  if (!profile) throw new Error(`the proposal does not check: ${errors.join('; ')}`);
  await mkdir(join(profilesDir, 'profiles'), { recursive: true });
  await mkdir(join(profilesDir, 'evidence'), { recursive: true });
  await copyFile(
    join(from, 'proposal.json'),
    join(profilesDir, 'profiles', `${profile.name}.json`),
  );
  await copyFile(
    join(from, 'evidence.json'),
    join(profilesDir, 'evidence', `${profile.name}.json`),
  );
  console.log(`${profile.name}: written to ${profilesDir}; review it there and commit it`);
}

const args = process.argv.slice(2);
await (args.includes('--apply') ? apply(args) : propose(args));
// As the CLI does: the agent client keeps the event loop alive after the last run.
process.exit(0);
