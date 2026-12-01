import assert from "node:assert/strict";
import test from "node:test";

import { Script, setColorEnabled } from "../dist/index.js";
import { PlainRenderer } from "../dist/ui/renderer.js";
import type { PhaseState, RunState, StepState } from "../dist/state.js";

/** Collect everything written to stdout while `fn` runs, colour off. */
async function capture(fn: () => Promise<unknown> | unknown): Promise<string> {
  const original = process.stdout.write.bind(process.stdout);
  let out = "";
  process.stdout.write = ((chunk: unknown) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  setColorEnabled(false);
  try {
    await fn();
  } finally {
    process.stdout.write = original;
    setColorEnabled(true);
  }
  return out;
}

function stepState(name: string): StepState {
  return {
    name,
    phaseIndex: 0,
    status: "success",
    attempts: 1,
    tasks: [],
    logs: [],
    hasRollback: false,
    startedAt: 0,
    endedAt: 10,
  };
}

function drive(renderer: PlainRenderer, logFrom?: string): void {
  const steps = [stepState("fetch"), stepState("parse")];
  const phase: PhaseState = { name: "Main", steps };
  const state: RunState = {
    name: "t",
    phases: [phase],
    status: "running",
    startedAt: 0,
    rollbackCount: 0,
    rollbackFailures: 0,
    logTail: [],
  };
  renderer.start(state);
  renderer.onPhaseStart(phase);
  for (const step of steps) {
    renderer.onStepStart(step);
    if (step.name === logFrom) renderer.log({ level: "info", message: "halfway" });
    renderer.onStepEnd(step);
  }
}

const count = (text: string, needle: string): number => text.split(needle).length - 1;

/* -------------------------------------------------------------------------- */
/* Plain renderer: one line per step off a TTY                                */
/* -------------------------------------------------------------------------- */

test("off a TTY, each step prints once: no pending line before the result", async () => {
  const out = await capture(() => drive(new PlainRenderer(false)));
  assert.equal(count(out, "fetch"), 1);
  assert.equal(count(out, "parse"), 1);
  assert.doesNotMatch(out, /○|^\s+- /m);
  assert.match(out, /✔ fetch|\+ fetch/);
});

test("off a TTY, a step that logs still gets a heading above its lines", async () => {
  const out = await capture(() => drive(new PlainRenderer(false), "parse"));
  const lines = out.split("\n");
  const log = lines.findIndex((line) => line.includes("halfway"));
  assert.ok(log > 0);
  assert.match(lines[log - 1] ?? "", /parse$/);
  // the step that logged nothing is still a single line
  assert.equal(count(out, "fetch"), 1);
});

test("on a TTY, the plain renderer keeps the pending line", async () => {
  const out = await capture(() => drive(new PlainRenderer(true)));
  assert.equal(count(out, "fetch"), 2);
});

/* -------------------------------------------------------------------------- */
/* onSuccess                                                                  */
/* -------------------------------------------------------------------------- */

test("onSuccess lines print in the summary, built from the final ctx", async () => {
  let result: Awaited<ReturnType<Script["run"]>> | undefined;
  const out = await capture(async () => {
    result = await new Script({ name: "history", plain: true, handleSignals: false })
      .addStep({ name: "load", handler: () => ({ books: 26, years: 3 }) })
      .onSuccess(({ ctx }) => [`${ctx.books} books, ${ctx.years} years`, false, "saved to out.csv"])
      .run();
  });

  assert.equal(result?.ok, true);
  const summary = out.slice(out.indexOf("completed in"));
  assert.match(summary, /26 books, 3 years/);
  assert.match(summary, /saved to out\.csv/);
  assert.doesNotMatch(summary, /false/);
});

test("onSuccess is not called when a step fails", async () => {
  let called = false;
  const out = await capture(() =>
    new Script({ name: "t", plain: true, handleSignals: false })
      .addStep({
        name: "boom",
        handler: () => {
          throw new Error("nope");
        },
      })
      .onSuccess(() => {
        called = true;
        return "should not print";
      })
      .run(),
  );

  assert.equal(called, false);
  assert.doesNotMatch(out, /should not print/);
});

test("a throwing onSuccess logs a warning and leaves the run successful", async () => {
  let ok: boolean | undefined;
  const out = await capture(async () => {
    const result = await new Script({ name: "t", plain: true, handleSignals: false })
      .addStep({ name: "a", handler: () => ({ n: 1 }) })
      .onSuccess(() => {
        throw new Error("bad report");
      })
      .run();
    ok = result.ok;
  });

  assert.equal(ok, true);
  assert.match(out, /onSuccess failed: bad report/);
});

test("onSuccess receives the input and flags", async () => {
  let seen: unknown;
  await capture(() =>
    new Script<{ who: string }>({ name: "t", silent: true, handleSignals: false })
      .defineFlag({ name: "force", boolean: true })
      .addStep({ name: "a", handler: () => ({ n: 1 }) })
      .onSuccess(({ input, flags, ctx }) => {
        seen = { who: input.who, force: flags.force, n: ctx.n };
      })
      .run({ who: "me" }, { argv: ["--force"] }),
  );
  assert.deepEqual(seen, { who: "me", force: true, n: 1 });
});
