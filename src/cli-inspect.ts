// Read-only introspection and diagnostic handlers extracted from `src/cli.ts` (RFC decompose-cli-dispatcher P3).
// Sits strictly below `src/cli.ts`; exact internal imports: config-report, enabled, layout, loop, notebook, place, project, status, status-facts.
// Deliberately imports no `cli-session`, `cli-args`, `usage`, `place-ops`, or `layout-io`.

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';

import {
  configSource,
  effectiveConfig,
  environmentRows,
  messagesReport,
  renderConfig,
  unknownEnvVars,
  type ConfigSource,
  type ConfigStatus,
} from './config-report.js';
import { resolveEnabled, stateWord } from './enabled.js';
import { layoutJson, layoutLine, type LayoutRead } from './layout.js';
import { extraPromptStatus, messageProjectName, projectOfCall } from './loop.js';
import { escapeDiskName, NbError } from './notebook.js';
import { isWindowsDeviceName, type Place } from './place.js';
import { resolveProject } from './project.js';
import { decideStatus, renderStatus, statusJson, type StatusLayout } from './status.js';
import { gatherFacts } from './status-facts.js';

export interface InspectCall {
  sharedDir: string;
  place: Place;
  args: string[];
  json: boolean;
  cwd: string | null;
  layout: LayoutRead;
  programFile: string;
  getVersion: () => string;
}

function statusLayout(r: LayoutRead): StatusLayout | null {
  const j = layoutJson(r);
  const line = layoutLine(r);
  return j === null || line === null ? null : { line, ...j };
}

export function handleConfig(call: InspectCall): void {
  const { sharedDir, place, args, json, cwd, layout: layoutRead } = call;
  const extraOperand = args.slice(1)[0];
  if (extraOperand !== undefined) {
    throw new NbError('bad_args', `unexpected extra argument "${escapeDiskName(extraOperand)}" for \`nb config\``);
  }
  // Read-only introspection (issue #188): print every effective, post-clamp
  // tunable as `name=value`, each read from the SAME live getter the hot
  // path uses, so an operator never has to re-derive a value by hand from
  // the env var + its default + its clamp. Then a string env section (issue
  // #312) surfaces the three behavior-critical NB_* vars — NB_DIR,
  // NB_SESSION, NB_ASCII — that the numeric table structurally can't hold
  // but that most often explain a misbehaving deployment. Scoped to
  // CONFIGURATION (the knobs), deliberately distinct from `nb stats`
  // (usage/anomalies/engagement). The shared `finally` appends its one usage
  // row; the shelf column stays `-` because the command reads global config,
  // not a shelf.
  const rows = effectiveConfig();
  const envRows = environmentRows();
  const unknown = unknownEnvVars();
  // Per-repository on/off state (issue #514), resolved for the working directory.
  const enabledState = resolveEnabled();
  // The user's message files (issue #539): described only when `messages/` exists or the
  // home folder is not absolute; the project name is asked only then.
  const messages = messagesReport({
    home: homedir(),
    nbDir: sharedDir,
    project: () => {
      const st = place.project ?? projectOfCall(process.env, cwd, resolveProject);
      return { ...messageProjectName(st, isWindowsDeviceName), fills: st.name };
    },
    extra: () => {
      const x = extraPromptStatus(process.env);
      let real: string | null = null;
      if (x.set) {
        try {
          real = realpathSync(x.path);
        } catch {
          // unreadable: nothing to compare
        }
      }
      return { ...x, real };
    },
  });
  if (json) {
    // One object keyed by tunable name; each carries the effective value,
    // its source (env/default/derived), and the env var that overrides it,
    // so a supervisor can branch on the live value without regex-parsing
    // the human lines. The value is always the post-clamp effective value.
    // Issue #336 adds two ADDITIVE fields: `status` (honored/clamped/
    // ignored/how the env value was resolved — `null` when the var is unset)
    // and `rawValue` (the raw env string, `null` when unset), so a consumer
    // can tell an in-force override from one that was rewritten or dropped.
    const obj: Record<string, { value: number; source: ConfigSource; env: string | null; status: ConfigStatus | null; rawValue: string | null }> = {};
    for (const r of rows) {
      obj[r.name] = { value: r.value, source: r.source ?? configSource(r.env), env: r.env, status: r.status, rawValue: r.rawValue };
    }
    // The string env vars live under a dedicated `environment` key, keyed by
    // the var name, so the 14 numeric rows keep their exact shape and keys —
    // the --json contract stays backward-compatible (a NEW section, not a
    // changed type on an existing row; issue #312). Issue #336 adds a second
    // new top-level `unrecognized` array (informational only) alongside it.
    const environment: Record<string, { value: string; source: ConfigSource }> = {};
    for (const r of envRows) environment[r.name] = { value: r.value, source: configSource(r.name) };
    const unrecognized = unknown.map((u) => ({ name: u.name, suggestion: u.suggestion ?? null }));
    // Issue #514 adds a third top-level key, `enabled`, with the on/off state
    // for this directory and the input that decided it.
    const enabled = {
      value: stateWord(enabledState),
      source: enabledState.source,
      origin: enabledState.origin,
      warning: enabledState.warning,
    };
    const layout = layoutJson(layoutRead);
    process.stdout.write(JSON.stringify({ ...obj, environment, enabled, unrecognized, ...(messages ? { messages: messages.json } : {}), ...(layout ? { layout } : {}) }) + '\n');
  } else {
    const { out } = renderConfig(rows, envRows, unknown, enabledState, messages, layoutLine(layoutRead));
    process.stdout.write(out);
  }
}

export function handleStatus(call: InspectCall): { code: number; ok: boolean } {
  const { sharedDir, place, args, json, cwd, layout: layoutRead, programFile, getVersion } = call;
  // Is the notebook running here (issue #558, FR-STATUS-001..003). Read-only: no
  // lock, no folder created, no usage row (see the `finally`); runs when the place
  // is `unknown`. Exit 0 only for `running`; callers branch on `verdict`.
  const extraOperand = args.slice(1)[0];
  if (extraOperand !== undefined) throw new NbError('bad_args', `unexpected extra argument "${escapeDiskName(extraOperand)}" for \`nb status\``);
  const st = place.project ?? projectOfCall(process.env, cwd, resolveProject);
  const now = Date.now();
  const facts = gatherFacts({
    now,
    env: process.env,
    cwd,
    place: { kind: place.kind, dir: place.dir, shared: sharedDir, reason: place.reason },
    layout: statusLayout(layoutRead),
    project: st,
    messageProject: messageProjectName(st, isWindowsDeviceName).name,
    programFile,
    argv1: process.argv[1],
    version: getVersion(),
  });
  const decision = decideStatus(facts, now);
  process.stdout.write(json ? JSON.stringify(statusJson(facts, decision, now)) + '\n' : renderStatus(facts, decision, now));
  return { code: decision.verdict === 'running' ? 0 : 1, ok: true };
}
