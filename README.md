# stagehand

A fully typesafe, saga-style script framework for TypeScript, with a live terminal UI.

- **Scripts** are a collection of **phases**.
- **Phases** are a collection of **steps**.
- **Steps** have a `handler` and an optional `rollback` that fires when a *later* step fails.
- Whatever a handler returns is merged into a **typed context** that every later step can read.
- A step can `clean` keys it is done with, and a `rollback` declares the keys it needs.
- Zero runtime dependencies. Live rendering on a TTY, plain line output in CI.

```ts
const result = await new Script<{ service: string }>({ name: "deploy" })
  .addPhase("Validation")
  .addStep({
    name: "resolve commit",
    handler: async ({ input, status }) => {
      status("querying git");
      return { sha: await git.head(input.service) };
    },
  })
  .addPhase("Release")
  .addStep({
    name: "upload artifact",
    handler: async ({ ctx, progress }) => {
        //          ^ ctx.sha is typed here
      const bar = progress({ total: 100, label: "uploading" });

      return { uploadId: await upload(ctx.sha, bar) };
    },
    rollbackKeys: ["sha"],
    rollback: async ({ ctx, output }) => cdn.delete(output.uploadId, ctx.sha),
    //                  ^ { sha: string }   ^ typed as { uploadId: string }
  })
  .run({ service: "api" });

if (result.ok) result.ctx.uploadId; // string
```

## The terminal

```
  ▌ deploy
  ▌ Build, upload and release a service

  ✔ Validation                                                             739ms
     ✔ resolve commit                                                      222ms
     ✔ check permissions                                                   517ms

  ⠸ Build                                                                   17.7s
     ✔ install dependencies (428 packages)                                  14.4s
     ⠸ compile bundle  › transform                                           3.3s
       ▕██████████████░░░░░░░░░░▏  58%  412/710  src/router.ts
       ✔ typecheck
       ⠸ transform
       ○ minify
       ○ write manifest

  ○ Release
     ○ upload artifact
     ○ shift traffic
```

On failure:

```
  ─────────────────────────────────────────────────────────────────────────────
  ✖ Failed at Release › shift traffic after 21.4s
    health check failed: 3/5 pods unhealthy
  ↺ Rolled back 2 steps
```

Run `npm run example` and `npm run example:fail` to see both live.

## Type flow

The context type parameter is inferred and never written by hand. Each `addStep`
whose handler returns an object widens it:

```ts
new Script<{ id: string }>()      // Ctx = {}
  .addStep({ handler: () => ({ token: "x" }) })      // Ctx = { token: string }
  .addStep({ handler: ({ ctx }) => ({ n: ctx.token.length }) })
                                  // Ctx = { token: string; n: number }
```

Reaching for a key a previous step did not produce is a compile error, as is
reading the wrong shape in a `rollback`. A handler that returns nothing leaves
the context unchanged.

## Cleaning the context

If a step produces — or receives — data that later steps do not need, listing
those keys in `clean` deletes them from the context at runtime **and** removes
them from the type that flows on:

```ts
new Script<{ password: string; email: string }>({ name: "signup" })
  .addStep({
    name: "read input",
    handler: ({ input }) => ({ ...input }),
  })
  .addStep({
    name: "hash",
    handler: async ({ ctx }) => ({ hash: await hashIt(ctx.password) }),
    clean: ["password"],   // not needed past this point
  })
  .addStep({
    name: "persist",
    handler: ({ ctx }) => {
      ctx.hash;      // string
      ctx.email;     // string
      ctx.password;  // compile error — cleaned away
    },
  });
```

Rules:

- Keys are checked against the context as it stands *entering* that step — an
  unknown key is a compile error, and the editor autocompletes the valid ones.
  A step cannot clean a key it produces itself; that key does not exist yet
  when `clean` is read.
- A key reserved by any step's `rollbackKeys` can never be cleaned, by that
  step or any later one. Trying to throws `StepDefinitionError` from `addStep`,
  while the script is being built, before anything runs.
- `clean` is part of the declared shape, not of the work, so it applies even
  when the step is skipped by `when` — runtime and types never disagree.
- A step's own `output` is kept separately and is never cleaned, so its
  `rollback` still sees everything the handler returned.

## Input from a schema

`In` doesn't have to be written by hand either. `defineInput` takes any
[Standard Schema](https://standardschema.dev)-compliant validator — Zod,
Valibot, ArkType, Effect Schema, or a hand-rolled one — infers `In` from its
output type, and validates whatever is passed to `run()` before any phase
executes, throwing `SchemaValidationError` on failure:

```ts
const deploy = new Script({ name: "deploy" })
  .defineInput(z.object({ service: z.string() }))
  .addStep({
    name: "resolve commit",
    handler: async ({ input }) => ({ sha: await git.head(input.service) }),
    //                     ^ input.service: string
  });
```

Call it first, right after construction — any `addStep`/`addPhase` added
before it still sees the previous `In`.

## Rollback semantics

When a step fails, every step that already **succeeded** is compensated in
reverse order. The step that failed is not compensated — it never completed.

| `rollback` option | behaviour |
| --- | --- |
| `"all"` (default) | unwind every completed step in the script |
| `"phase"` | unwind only the phase that failed |
| `"none"` | leave state as-is |

A rollback that throws is recorded in `result.rollbacks` and surfaced in the
summary; it never masks the original error, and the remaining rollbacks still
run.

### What a rollback can see

A rollback always gets its own step's `output` in full. It gets **no context at
all** by default — it has to ask, via `rollbackKeys`. Asking does two things: it
narrows `ctx` inside the rollback to exactly those keys, and it reserves them,
so neither that step nor any later one can `clean` them away. Whatever the
rollback declared is therefore guaranteed to still be there if it ever runs.

```ts
new Script<{ accountId: string; amount: number }>({ name: "charge" })
  .addStep({ name: "read input", handler: ({ input }) => ({ ...input }) })
  .addStep({
    name: "reserve funds",
    handler: async ({ ctx }) => ({ reservationId: await reserve(ctx.accountId, ctx.amount) }),
    rollbackKeys: ["accountId", "reservationId"],
    rollback: async ({ ctx }) => {
      // ctx is { accountId: string; reservationId: string } — and nothing else
      await release(ctx.accountId, ctx.reservationId);
    },
  })
  .addStep({
    name: "charge card",
    handler: () => {
      throw new Error("payment gateway timeout");
    },
  });
```

`rollbackKeys` accepts the step's incoming context keys and its own output keys;
anything else is a compile error. Cleaning a reserved key is a compile error
too, and throws `StepDefinitionError` at build time:

```ts
script
  .addStep({ name: "one", handler: () => {}, rollbackKeys: ["a"], rollback: async () => {} })
  .addStep({ name: "two", handler: () => {}, clean: ["a"] });
  //                                          ^ StepDefinitionError: reserved by rollbackKeys
```

## The handler surface

Every handler receives one object:

| | |
| --- | --- |
| `input` | the value passed to `run()` |
| `ctx` | everything earlier steps produced, fully typed |
| `signal` | aborts on timeout, Ctrl-C, or an external signal |
| `attempt` | 1-based, useful with `retry` |
| `log` / `info` / `warn` / `error` / `success` | a line, placed per `logPlacement` (default: permanent, above the live frame) |
| `status(text)` | transient one-liner beside the step, cleared when it settles |
| `note(text)` | annotates the step title — `(400 rows found)` — and stays |
| `progress({ total, label })` | a progress bar → `update` / `increment` / `setTotal` / `done` |
| `task(label)` | one nested checklist item → `succeed` / `fail` / `skip` |
| `tasks([...] as const)` | a whole checklist, keyed for typed lookup |

`rollback` receives `input`, `signal`, `phase`, `step`, `log`, `status`, `note`
and `progress`, plus `output` (that step's own return value) and `error` (what
triggered the unwind). Its `ctx` holds only the keys named in `rollbackKeys`.

### Progress bars

`progress()` returns a handle that you drive from the handler. The bar is drawn
under the step while it runs, and it disappears once the step succeeds:

```ts
const bar = progress({ total: pages.length, label: "Reading pages" });
for (const p of pages) { await read(p); bar.increment(); }
bar.done();
```

| handle | |
| --- | --- |
| `increment(by = 1)` | advance the bar |
| `update(value, label?)` | set an absolute value, optionally relabelling it |
| `setTotal(total)` | change the total once you know more |
| `setLabel(label)` | change the text after the count |
| `done()` | fill the bar and stop showing it as in flight |
| `value` / `total` | read-only current numbers |

### `status` vs `note`

Both write next to the step name, and they differ in lifetime. `status` is
scratch space for a step in flight — it is wiped the moment the step settles.
`note` is part of the title: it is written once and stays on the finished line,
which is where a count, a size, or an id belongs.

```ts
.addStep({
  name: "query database",
  handler: async ({ status, note }) => {
    status("scanning");            // ⠸ query database  › scanning
    const rows = await db.all(sql);
    note(`${rows.length} rows found`);
    return { rows };
  },
})
// ✔ query database (400 rows found)                                    1.2s
```

Calling `note` again replaces the text; `note("")` removes it. Both renderers
show it — the live frame in the title, the CI renderer on the step's line.

## Log placement

By default, `log`/`info`/`warn`/`error`/`success` write a permanent line above
the whole frame — the complete record for the run, in order. `logPlacement`
moves them somewhere more local instead:

```ts
new Script({ name: "checkout", logPlacement: "step" })
```

| `logPlacement` | where it lands |
| --- | --- |
| `"scrollback"` (default) | a permanent line above the frame — the full run, in order |
| `"step"` | nested under the step that logged it, beside its tasks and progress bar |
| `"bottom"` | a rolling tail of the most recent lines, below the whole phase tree |

Relative to a running step and its progress bar: `"scrollback"` lines sit above
the whole frame, so above every step and bar. `"step"` lines sit directly under
the step that logged them, after its bar and checklist. `"bottom"` lines sit
below the last phase, after every step and bar.

```
  ✖ Main                                                                  320ms
     ✔ reserve inventory                                                  320ms
       • checked warehouse A          ← "step": nested where it happened
       • checked warehouse B
     ✖ boom                                                                 0ms
       boom
```

`"step"` and `"bottom"` both keep only the most recent few lines — they trade
completeness for locality, which is exactly what makes a rollback's `log()`
land next to the step it is undoing instead of scrolling past at the top.
Reach for `"scrollback"` when the log is the thing you need to still have once
the run is over. Only the live renderer honours this: the plain/CI renderer is
already sequential, so every placement just prints each line immediately, in
order, which is already both complete and in place.

Run `npm run example:log-placement` to see the same script three times, once
per placement.

## Step options

```ts
.addStep({
  name: "publish",
  description: "push the tag",
  when: ({ input, ctx }) => input.env === "production",
  retry: { attempts: 3, delayMs: (attempt) => attempt * 250, retryIf: isTransient },
  timeoutMs: 30_000,
  clean: ["draftId"],          // drop from the context once this step settles
  rollbackKeys: ["tagName"],   // the context keys `rollback` needs, and reserves
  handler,
  rollback,
})
```

`when` returning false marks the step **skipped** — its rollback never runs.
Phases accept `when` too, which skips all their steps.

### Branching: `addBranch`

`when` skips a step, which leaves later steps without what it would have
produced. `addBranch` chooses between two arms that return the same shape, so
`ctx` is typed correctly whichever one runs — the natural home for an override
flag:

```ts
.addBranch({
  name: "resolve commit",
  condition: ({ flags }) => Boolean(flags.sha),
  onTrue: ({ flags }) => ({ sha: flags.sha as string }),
  onFalse: async ({ input }) => ({ sha: await git.head(input.service) }),
})
```

`onTrue` fixes the output type and `onFalse` must match it. A branch takes
`description`, `retry` and `timeoutMs`, but no `rollback`, `cache` or `clean`:
cache the phase it lives in instead.

## Caching

A phase or a step can reuse what it produced on an earlier run. Point it at a
store and it stops repeating work:

```ts
import { Script, fileStore } from "@michaelrwalker/stagehand";

const cache = fileStore("./.stagehand-cache.json");

new Script<Input>({ name: "deploy" })
  .addPhase("Build", { cache })
  .addStep({ name: "install", handler: … })
  .addStep({ name: "compile", handler: … })

  .addPhase("Release")
  .addStep({ name: "warm CDN", cache, handler: … })
```

On a hit the work is skipped and the stored value is merged into the context —
downstream steps see the same keys, at the same types, either way.

**What gets stored.** A phase stores its **delta**: the keys its steps
contributed, minus anything they `clean`ed. Keys from earlier phases are never
part of it, so a hit can't overwrite a value this run just computed. A step
stores exactly what its handler returned.

**One entry per phase or step.** The store holds a single result for each.
Two options decide whether it can be reused: `key` says what it was computed
*for*, and `stale` says whether it is still fresh.

```ts
.addStep({
  name: "fetch pricing",
  cache: { store: cache, key: ({ input }) => input.sku },
  handler: async ({ input }) => ({ price: await price(input.sku) }),
})
```

`key` returns a string, stored alongside the entry and compared with `===` on
the next run:

| Stored entry | Key matches | Result |
|---|---|---|
| none | — | runs, stores the value and its key |
| yes | no | runs, overwrites both |
| yes | yes | hit |

There is still only one entry: going back to an earlier key is a miss too. It
answers "is this the same thing as last time?" — it is not memoization.

The string is deliberate. Only you know whether two inputs are the same, so
the function owns that decision. If order doesn't matter, sort. If the input
is an object, serialise it the way you mean it:

```ts
key: ({ ctx }) => [...ctx.skus].sort().join(","),        // same SKUs, any order
key: ({ input, flags }) => JSON.stringify([input.region, flags.env]),
```

`key` sees the context entering the phase or step — the same `{ input, ctx,
flags }` as `when` — and is evaluated once, so the entry is written under the
key it was read with, whatever the work does to the context afterwards. A
rerun forced by a new key says so: `key changed` beside the step in the
terminal, and `cacheMiss: "key changed"` on its `StepReport` (or on every step
of a cached phase). An entry written before `key` was declared has no key, so
it misses once and is rewritten.

Both together:

```ts
.addPhase("Build", {
  cache: {
    store: cache,
    key: ({ ctx }) => ctx.sha,                     // a new commit rebuilds
    stale: ({ ageMs }) => ageMs > 3_600_000,       // so does an hour passing
    schema: BuildSchema,   // optional; a value that no longer fits is a miss
  },
})
```

`stale` and `schema` both see the context as it stands when the phase is
reached, so `ctx` is typed with no annotation. `value` arrives as `unknown` —
annotate the parameter, or hand over a `schema` and let it narrow. A stored
value that fails its schema is treated as a **miss**, not an error, which is
what stops a cache written by an older version of the script from feeding the
wrong shape into the context.

**Rollback.** Cached work never ran, so its `rollback` can't fire during a
later unwind — the side effect belongs to the run that wrote the entry and was
never undone. For the same reason a failure downstream leaves entries alone.

**Per run**, without touching the script:

```ts
await deploy.run(input, { cache: argv.includes("--no-cache") ? "off" : "on" });
```

`"on"` (default) reads and writes · `"off"` ignores caching entirely ·
`"refresh"` runs everything and overwrites · `"read-only"` uses hits but never
writes.

### Reaching the cache from a step

Every handler and rollback gets a `cache` handle, typed to the cached phases
declared **before** it:

```ts
.addPhase("Fetch", { cache: { store } })
.addStep({ name: "pull orders", handler: … })       // → { orders }

.addPhase("Adjust")
.addStep({
  name: "restock",
  handler: async ({ ctx, cache }) => {
    await cache.clear("Fetch");                     // next run refetches
    await cache.write("Fetch", { orders: ctx.orders }, { keepAge: true });
    const age = await cache.ageOf("Fetch");
  },
})
```

Slot names are checked, not stringly-typed. An uncached phase isn't a slot at
all, and `as` renames a mounted routine's slots along with its phases — so the
moment you write `.use(pullChannel, { as: "Amazon" })`, every
`cache.clear("Fetch")` in the script goes red and offers `"Amazon / Fetch"`
instead. That's the failure a hand-written string can't catch: it would keep
compiling and silently address nothing.

Invalidation flows backwards only — a later step can drop an earlier phase's
entry, not the reverse.

`write` keeps the entry's `key` — a correction is still for the same input —
and restamps the entry as written *now* unless you pass `keepAge`. Reach
for it when you are correcting a value rather than refreshing it: restamping
silently buys another full TTL for data that is exactly as old as it was a
moment ago, which is the opposite of what you want when the cache is there to
keep you inside a rate limit.

**Values are typed too.** A slot with a `schema` reads back as the schema's
output, because that is the one thing actually *checked* against the stored
JSON. Without a schema the phase's own delta stands in, which is convenient and
true right up until an entry outlives the code that wrote it. For that case
`read` returns the value behind a guard:

```
CacheShapeError: Read "orders.0.date_fixed" from cache slot "Fetch", but the
stored value has no such property. The entry was probably written before this
script's shape changed — drop it with cache.clear("Fetch"), or declare a schema
on the slot to have mismatches rejected on read.
```

Only reads are trapped; assigning a new property is how you'd patch an entry.
Missing array indices, `JSON.stringify`, `await` and iteration all behave
normally. Pass `{ raw: true }` to opt out — do that before putting the value
into the context, or the guard travels with it into later steps.

**Stores** are three methods, so Redis or S3 is a dozen lines:

```ts
interface CacheStore {
  read(slot: string): Awaitable<CachedEntry | undefined>;
  write(slot: string, entry: CachedEntry): Awaitable<void>;
  clear(slot: string): Awaitable<void>;
}
// CachedEntry is { value: unknown; savedAt: number; key?: string }
```

`slot` is derived from the phase or step name so several phases can share one
store; scripts never write it. `fileStore(path)` keeps every slot in one JSON
file — a missing, unreadable or corrupt file all read as no cache at all, so
deleting it is always a valid reset. `memoryStore()` lasts for the process.

A store that throws — unreadable file, full disk, a `stale` predicate or a
`key` with a bug — logs a warning and does the work. Caching never decides
whether a run passes. A `key` that throws (or returns something other than a
string) also leaves the stored entry untouched, since there is no key to file
the new result under.

## Script options

```ts
new Script<Input>({
  name: "deploy",
  description: "Build, upload and release a service",
  rollback: "all",       // "all" | "phase" | "none"
  throwOnError: false,   // true to throw instead of returning ok: false
  plain: undefined,      // force the CI renderer; default auto-detects a TTY
  silent: false,
  handleSignals: true,   // Ctrl-C aborts and compensates; a second one gives up
  logPlacement: "scrollback", // "scrollback" | "step" | "bottom"
})
```

## Result

```ts
type RunResult<Ctx> =
  | { ok: true;  status: "success"; ctx: Ctx; durationMs: number; steps: StepReport[] }
  | { ok: false; status: "failed" | "aborted"; error: unknown;
      failedAt: { phase: string; step: string } | null;
      ctx: Partial<Ctx>;            // what did get produced
      durationMs: number; steps: StepReport[]; rollbacks: RollbackReport[] }
```

## A closing report: `onSuccess`

To end a run with a line or two of results, register `onSuccess` as the last
call before `run()`. Its lines print inside Stagehand's closing summary, and
they print only when every step passed, so a failed run never prints a report
for work that didn't finish:

```ts
await new Script({ name: "reading history" })
  .addStep({ name: "load books", handler: async () => ({ books: await loadBooks() }) })
  .addStep({ name: "write csv", handler: async ({ ctx }) => ({ file: await writeCsv(ctx.books) }) })
  .onSuccess(({ ctx }) => [
    `${ctx.books.length} books, ${countYears(ctx.books)} years`,
    `saved to ${ctx.file}`,
  ])
  .run();
```

```
  ✔ reading history completed in 1.2s
    2 steps • 1 phases

    26 books, 3 years
    saved to reading-history.csv
```

The callback gets `{ ctx, input, flags, durationMs }` and can return a string,
an array of strings (falsy entries are dropped, so `cond && "…"` works), or
nothing. It can be `async`. If it throws, the run still succeeds and the error
is logged as a warning. `ctx` is typed from the steps added before
`onSuccess`, which is why it goes last. A script mounted with `use()` keeps its
own `onSuccess` to itself: only the script you `run()` prints a report.

## Splitting steps across files

`stepFor` binds the input and context a step expects while keeping inference:

```ts
export const verifyId = stepFor<Input, { user: User }>()({
  name: "verify id",
  handler: async ({ ctx }) => ({ verified: ctx.user.id }),
  rollbackKeys: ["verified"],
  rollback: async ({ ctx }) => unverify(ctx.verified),
});
```

`rollbackKeys` narrows the rollback here exactly as it does inline, and the keys
stay reserved once the step is handed to `addStep`.

`addStep` is where the requirement is enforced: TypeScript checks that the
script has actually produced `Ctx` by that point. Dropping a step that needs
`{ user: User }` into a script that has not loaded a user yet is a compile
error, not a runtime `undefined`.

Writing the next step in a chain means restating what the previous one returns.
`WithStepFor<Step, Rest>` computes that instead — the step's output merged over
whatever else the context already holds — and nests for longer chains:

```ts
export const loadRules = stepFor<
  Input,
  WithStepFor<typeof logIntoDb, { conditions: Array<{ name: string }> }>
>()({
  name: "load rules",
  handler: ({ ctx }) => ({ rules: ctx.conn.query(ctx.conditions) }),
});

// longer chains nest, innermost first
WithStepFor<typeof second, WithStepFor<typeof first, { conditions: string[] }>>
```

## Reusable scripts

`routineFor` does for whole phases what `stepFor` does for one step. Declare a
fragment once, mount it wherever it fits:

```ts
// routines/channel.ts
export const pullChannel = routineFor<{ channel: string; since: string }>()(
  "pull channel",
  (script) =>
    script
      .addPhase("Fetch", { cache: { store: cache, stale: … } })
      .addStep({ name: "authenticate", handler: … })
      .addStep({ name: "pull orders", handler: … })
      .addPhase("Normalize")
      .addStep({ name: "dedupe and total", handler: … }),
);
```

```ts
new Script<Input>({ name: "channel sync" })
  .use(pullChannel)
  .addPhase("Validation")
  .addStep({ name: "check totals", handler: ({ ctx }) => … })   // ctx.orderCount, ctx.gross

// months later, a different job entirely
new Script<ReportInput>({ name: "monthly report" })
  .use(pullChannel)
  .addPhase("Report")
  .addStep({ name: "build summary", handler: ({ ctx }) => … })
```

The two parameters on `routineFor<In, Ctx>()` are the **minimum** the fragment
needs — the input it reads, and the context it expects to already exist. Both
are checked at the `use()` call:

```
Property 'hash' is missing in type '{}' but required in type '{ hash: string; }'.
```

A plain `Script` mounts too, which is what keeps a pipeline runnable on its
own — `pipeline.run(input)` today, `.use(pipeline)` tomorrow. Its own
`ScriptOptions` (rollback mode, `logPlacement`, `silent`) are ignored in favour
of the host's; only its phases and steps come across.

**Everything travels with the fragment.** Phase-level `when` and `cache`,
step-level `retry`, `clean`, `rollback` — a spliced rollback compensates during
the host's unwind, and keys it reserved through `rollbackKeys` stay reserved in
the host, so a later `clean` there still can't delete them.

That combines well with caching: mount a routine whose phase caches, and the
second script to mount it gets the data the first one pulled.

```
› Fetch
  ⊙ authenticate  cached
  ⊙ pull orders  cached
› Report
  ✔ build summary (avg 24.50)  263ms
```

### Giving a mount its own input

A mount can feed its fragment something other than the host's input — which is
what lets one routine serve two storefronts, each with its own credentials:

```ts
new Script<{ since: string; amazonKey: string; shopifyKey: string }>({ name: "all channels" })
  .use(pullChannel, {
    as: "Amazon",
    input: ({ input }) => ({ channel: "amazon", since: input.since, apiKey: input.amazonKey }),
  })
  .use(pullChannel, {
    as: "Shopify",
    input: ({ input }) => ({ channel: "shopify", since: input.since, apiKey: input.shopifyKey }),
  })
```

`input` takes a fixed value or a function of `{ input, ctx }`, and may be
async. It is resolved **once per mount**, when the mount is reached, and every
phase and step of that fragment sees the result — including its `when`, its
`cache`, and its rollbacks during an unwind.

With a mapper the host no longer has to match the routine's input shape at all;
it only has to produce it. TypeScript checks the return value:

```
Property 'apiKey' is missing in type '{ channel: string; }' but required in type 'ChannelInput'.
```

Without one, the host's own input must satisfy the routine, as `stepFor` steps
require.

**Mounting twice** needs `as`, because phase names have to stay unique:

```ts
.use(pullChannel, { as: "Amazon" })     // → "Amazon / Fetch", "Amazon / Normalize"
.use(pullChannel, { as: "Shopify" })
```

Without it you get a `DuplicateNameError` at build time. That rule is not
routine-specific — two phases anywhere in a script, or two steps within one
phase, are refused. Names label the frame, are what `outline()` reports, and
identify a cache entry; two units sharing a name share a slot, which surfaces
as wrong data rather than as a failure.

A routine owns whole phases, so `addStep` directly after `use()` is refused
too — open a phase of your own first, rather than quietly appending to a
fragment someone else's script also mounts.

## Examples

Twelve runnable scripts, each aimed at a different part of the API. Most take
a flag to switch between the happy path and the interesting one.

| | |
| --- | --- |
| [`kitchen-sink.ts`](examples/kitchen-sink.ts) | Every rendering feature in one run — retry backoff, a cached phase and a cached step, every task and log state, a step-level and a phase-level `when()` skip, and a full rollback. Long-running (~25–30s) on purpose, for watching the live frame or comparing terminal apps side by side. `-- --fail`, `-- --production`, `-- --fresh` |
| [`deploy.ts`](examples/deploy.ts) | The tour: phases, progress bars, checklists, retry, `note`, `clean`, rollback. `npm run example`, `npm run example:fail` |
| [`checkout.ts`](examples/checkout.ts) | Saga semantics end to end — three mutations, three compensations, a secret dropped with `clean`, and `logPlacement: "step"` nesting each rollback's log under the step it undoes. `-- --ok` for the happy path |
| [`resilience.ts`](examples/resilience.ts) | `retry` with backoff, `retryIf` refusing to retry a 401, `timeoutMs` on a hung step, and an external `AbortSignal`. `-- --timeout`, `-- --fatal`, `-- --cancel` |
| [`intake.ts`](examples/intake.ts) | `defineInput` with a hand-rolled Standard Schema, plus the full handler UI surface. `-- --bad` to watch validation reject the run, `-- --dirty` for a failing checklist item |
| [`modular.ts`](examples/modular.ts) | `stepFor` steps living in [`steps/tenancy.ts`](examples/steps/tenancy.ts), shared by two unrelated scripts — the imported rollback compensates in both. `-- --fail` |
| [`log-placement.ts`](examples/log-placement.ts) | The same script run three times, once per `logPlacement` value, so the difference is visible directly |
| [`cache.ts`](examples/cache.ts) | A cached `Build` phase and a cached step. Run it twice to watch the second run skip both. `-- --fresh` to rebuild and overwrite |
| [`invalidate.ts`](examples/invalidate.ts) | `context.cache` from inside a step: correct an entry without refetching, drop one that is beyond saving, and watch the shape guard catch an entry written before the code changed. `-- --patch`, `-- --drop`, `-- --drift` |
| [`routine.ts`](examples/routine.ts) | One reusable fragment in [`routines/channel.ts`](examples/routines/channel.ts), mounted by a sync script and, months later, a report that maps its own input onto the routine's — and gets the pull from cache. `-- --multi` mounts it twice, one storefront and API key per mount |
| [`branch.ts`](examples/branch.ts) | `addBranch` with an override flag: both arms hand later steps the same `sha`. `-- --sha abc1234` takes the override arm |
| [`validate.ts`](examples/validate.ts) | The smallest thing that runs: two steps, `rollback: "none"` |

```
npm run example:checkout -- --ok
npm run example:resilience -- --cancel
npm run example:intake -- --bad
npm run example:modular -- --fail
npm run example:invalidate -- --drift
npm run example:routine -- --multi
npm run example:log-placement
```

## npm scripts

```
npm run build       # emit dist/
npm test            # node:test suite
npm run typecheck   # library + examples + tests + scripts
npm run preflight   # the release gate (add -- --allow-dirty while working)
npm run example     # the happy path, live
npm run example:fail
npm run release     # release-it: version, tag, publish
```

If you use an AI agent, run `npx @tanstack/intent@latest install` to pull in
Stagehand's agent skills — task-focused guides covering rollbacks, caching,
context typing, and the rest of the API, generated from this repo's own docs
and source.

## Releasing

[`scripts/preflight.ts`](scripts/preflight.ts) is the gate, and it is written
with this library — so every release exercises phases, tasks, `note`, `clean`,
`when` and `retry` on real work:

```
› Quality
  ✔ typecheck  1.2s
  ✔ tests (120 passing in 9 files)  5.1s
› Package
  ✔ build  404ms
  ✔ entry point resolves  0ms
  ✔ tarball contents (47 files, 66kB)  180ms
› Registry
  ✔ version is unpublished  212ms
```

It checks the working tree is clean, typechecks all four projects separately so
a failure names the one that broke, runs the suite, then imports `dist/index.js`
the way a consumer would and asserts the public surface is actually there.
`npm pack --dry-run` has to contain the entry point, its declarations, LICENSE
and README — and must not leak `src/`, `test/`, `examples/` or `scripts/`.
Finally it asks npm whether the version is already published.

release-it runs it from `after:bump`, which is the first point at which
package.json holds the version being released. A failure aborts before anything
is committed, tagged or published.

## TypeScript layout

One config per directory, because editors resolve a file's config by finding
the nearest `tsconfig.json` — a non-standard filename like `tsconfig.foo.json`
is invisible to them, so the IDE and the CLI disagree.

| Config | Covers | Why it differs |
| --- | --- | --- |
| `tsconfig.json` | `src` | The library. `noEmit`, strict. |
| `tsconfig.build.json` | `src` | The only config that emits `dist/`. |
| `examples/tsconfig.json` | `examples` | Imports the built `dist/`; adds `allowImportingTsExtensions`. |
| `test/tsconfig.json` | `test` | Same, without the flag. |

Only `examples/` needs that flag, and only because `modular.ts` imports a
sibling: Node's type stripping does not rewrite import extensions, so the
import has to say `./steps/tenancy.ts` rather than `./steps/tenancy.js`. The
flag cannot go in the root config — `tsconfig.build.json` extends it and sets
`noEmit: false`, and TypeScript rejects `allowImportingTsExtensions` unless
`noEmit` or `emitDeclarationOnly` is set (TS5096).

## Rendering notes

The live renderer repaints an in-place region and writes logs permanently above
it. It falls back to line-per-event output when stdout is not a TTY, when
`NO_COLOR` is set, or when `TERM=dumb` — so CI logs stay greppable.

When stdout is not a TTY at all (a file, a pipe, CI, an agent's shell), the
plain renderer prints each step once, as its final `✔`/`✖` line, with no
pending `○` line first. A step that logs before it finishes still gets its `○`
heading, so its log lines stay under the right step.

**The frame is always made to fit the viewport**, and this is load-bearing
rather than cosmetic. Repainting works by moving the cursor up N lines, so a
frame taller than the terminal scrolls its own anchor off screen and each
repaint appends a copy instead of overwriting. `renderBody` applies four
progressively stronger reductions until the frame fits:

1. everything, in full;
2. finished phases collapse to a one-line summary;
3. only the running phase keeps its steps, and drops detail lines;
4. the running phase's steps are windowed around the one executing.

The executing step is never windowed out, and long lines are truncated rather
than wrapped. A terminal resize invalidates the recorded geometry, so the
renderer abandons the old region and redraws below it. The closing frame is
exempt — nothing repaints after it, so it keeps every step.
