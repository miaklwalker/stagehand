import type { StandardSchemaV1 } from "@standard-schema/spec";
import {
  createCacheHandle,
  cacheKey,
  normalizeCache,
  phaseSlot,
  readCache,
  type SlotBinding,
  stepSlot,
  writeCache,
} from "./cache.js";
import { type ContextDeps, createRollbackContext, createStepContext } from "./context.js";
import {
  DuplicateNameError,
  ScriptAbortedError,
  SchemaValidationError,
  StepDefinitionError,
  StepTimeoutError,
  isAbort,
} from "./errors.js";
import { type FlagDef, kebabCase, parseFlags } from "./flags.js";
import { errorMessage, type PhaseState, type RunState, type StepState } from "./state.js";
import type {
  Awaitable,
  BranchDef,
  StepContext,
  BooleanFlagOptions,
  CacheMode,
  CacheOptions,
  CacheSource,
  CleanField,
  Cleaned,
  Merge,
  PhaseOptions,
  Prettify,
  RetryPolicy,
  RollbackReport,
  RunResult,
  ScriptOptions,
  SlotValue,
  StepDef,
  StringFlagOptions,
  UnknownFlags,
  UnknownSlots,
  StepReport,
  InheritedKeyStepDef,
  SuccessContext,
  SuccessReport,
} from "./types.js";
import { createRenderer, type Renderer } from "./ui/renderer.js";

/* -------------------------------------------------------------------------- */
/* Internal definition storage                                                */
/* -------------------------------------------------------------------------- */

interface AnyStepDef {
  name: string;
  description?: string;
  handler: (context: unknown) => unknown;
  rollbackKeys?: readonly string[];
  rollback?: (context: unknown) => unknown;
  clean?: readonly string[];
  when?: (context: { input: unknown; ctx: unknown; flags: unknown }) => unknown;
  cache?: CacheSource;
  retry?: RetryPolicy;
  timeoutMs?: number;
}

interface PhaseDefinition {
  name: string;
  options: PhaseOptions<unknown, unknown>;
  steps: AnyStepDef[];
  /**
   * Set when the phase arrived through `use()` with its own input. Every phase
   * of one mount shares the binding, so the input resolves once per run and
   * the whole fragment sees the same value.
   */
  mount?: MountBinding;
}

interface RuntimeStep {
  def: AnyStepDef;
  state: StepState;
  phaseName: string;
}

/**
 * Keys for the phantom markers on {@link Script} and {@link Routine}. Exported
 * only because declaration emit has to name them; there is no runtime value
 * behind either and nothing should import them.
 */
export declare const REQUIRES: unique symbol;
export declare const PRODUCES: unique symbol;

/**
 * Phases and steps recorded away from any particular script, ready to be
 * spliced into one with {@link Script.use}.
 *
 * All four parameters are inferred — `In` and `Ctx` from the `routineFor<In,
 * Ctx>()` call that declared the routine, `Out` and `Reserved` from the steps
 * it went on to add.
 */
export interface Routine<
  In,
  Ctx extends object,
  Out extends object,
  Reserved extends PropertyKey,
  // Unchecked rather than `{}`: writing `Routine<In, Ctx, Out, never>` by hand
  // — which is what an annotated export across a module boundary looks like —
  // would otherwise collapse the host's slots to `never` and silently disable
  // `context.cache` for every step after the mount.
  Slots = UnknownSlots,
> {
  /**
   * Phantom. `In` and `Ctx` sit in contravariant position here, which is what
   * makes a mount site prove it already offers at least this much input and
   * context. Erased at compile time.
   */
  readonly [REQUIRES]: (context: { input: In; ctx: Ctx }) => void;
  /** Phantom. Carries what the routine contributes so `use` can infer it. */
  readonly [PRODUCES]: [Out, Slots];
  readonly name: string;
}

/**
 * A mounted fragment's slots, as the host addresses them. `as` renames the
 * phases, so it has to rename their slots too — otherwise every
 * `cache.clear("Fetch")` written against an unprefixed mount would keep
 * compiling while silently addressing nothing.
 */
export type Mounted<As extends string | undefined, Slots> = [As] extends [string]
  ? { [K in keyof Slots as `${As} / ${K & string}`]: Slots[K] }
  : Slots;

/** Recorded definition behind a {@link Routine}, kept off the public type. */
interface RoutineBody {
  name: string;
  phases: PhaseDefinition[];
  reserved: Set<string>;
}

/**
 * What `use()` reads. Holds live references, and every `Script` registers
 * itself on construction, so a script and a routine mount through one path.
 */
const bodies = new WeakMap<object, RoutineBody>();

export interface MountOptions {
  /**
   * Prefix for the routine's phase names — `"Amazon"` turns `Fetch` into
   * `Amazon / Fetch`. Required whenever the same routine is mounted twice,
   * since phase names have to stay unique.
   */
  as?: string;
}

/**
 * What a mount feeds its fragment instead of the host's own input — either a
 * fixed value or a function of the host's input, context, and flags, resolved
 * once when the mount is reached. This is the native way to project a flag
 * onto a routine's input: `use(routine, { input: ({ flags }) => ({ env: flags.environment }) })`.
 */
export type MountInput<In, Ctx, SubIn, Flags = UnknownFlags> =
  | SubIn
  | ((context: { input: In; ctx: Ctx; flags: Flags }) => Awaitable<SubIn>);

/** Per-run resolution state for one mount. Identity is the map key. */
interface MountBinding {
  source: unknown;
}

/**
 * The phase currently being built, carried so its slot can be committed once
 * the phase closes — which is the first moment its delta is fully known.
 *
 * `name` is `never` for a phase that declared no cache, so committing it adds
 * nothing — see {@link Commit}. That is also the starting state, which is why
 * no separate "is anything open" flag is needed.
 */
export interface OpenPhase {
  /** The phase's cache slot, or `never` when the phase declared no cache. */
  name: string | never;
  /**
   * The phase's name, cached or not — a step's slot is `phase::step`, so a
   * cached step inside an uncached phase still needs it.
   */
  phase: string;
  /** The `schema`'s output type, or `unknown` when none was declared. */
  schema: unknown;
  /** What this phase's steps have contributed so far. */
  delta: object;
}

/** No phase open yet: steps land in the implicit "Main" phase. */
export type ClosedPhase = { name: never; phase: "Main"; schema: unknown; delta: {} };


/**
 * Fold the open phase's slot into the map. A no-op for uncached phases.
 *
 * The `never` case is written out rather than left to `Record<never, V>`
 * resolving to `{}`: `Record` is a mapped type, and — for the reason
 * {@link Merge} explains at length — a mapped type in an accumulated
 * intersection is a chain link the compiler has to walk on every later call,
 * while a plain intersection of leaves is free. Uncached phases are the
 * common case, and this keeps them from spending a script's depth budget.
 */
export type Commit<Slots, Open extends OpenPhase> = [Open["name"]] extends [never]
  ? Slots
  : Slots & Record<Open["name"], SlotValue<Open["schema"], Open["delta"]>>;

/** Phase options with `cache` required, so the cached overload is unambiguous. */
export type CachedPhaseOptions<In, Ctx, Value, Flags = UnknownFlags> = Omit<
  PhaseOptions<In, Ctx, Flags>,
  "cache"
> & {
  cache: CacheSource<In, Ctx, Value, Flags>;
};

export interface RunOptions {
  /** Cancel the run from the outside. */
  signal?: AbortSignal;
  /**
   * What this run may do with the caches the script declares. Default `"on"`.
   * Wire it to a flag — `cache: argv.includes("--no-cache") ? "off" : "on"` —
   * to control caching without touching the script.
   */
  cache?: CacheMode;
  /**
   * Argv to parse `defineFlag`'s flags out of. Default `process.argv.slice(2)`
   * — override it in a test, or when this script is one subcommand of a
   * larger CLI that has already sliced its own argv apart.
   */
  argv?: readonly string[];
}

/* -------------------------------------------------------------------------- */
/* Builder                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * A saga-style script: phases of steps, each step optionally compensating when
 * a later step fails.
 *
 * The second type parameter is inferred, never written by hand — every
 * `addStep` whose handler returns an object widens it, so later handlers see
 * everything earlier ones produced.
 *
 * ```ts
 * const result = await new Script<{ userId: string }>("provision")
 *   .addPhase("Validation")
 *   .addStep({
 *     name: "load user",
 *     handler: async ({ input }) => ({ user: await db.user(input.userId) }),
 *   })
 *   .addPhase("Provision")
 *   .addStep({
 *     name: "create tenant",
 *     handler: async ({ ctx }) => ({ tenantId: await api.create(ctx.user.org) }),
 *     rollback: async ({ output }) => api.destroy(output.tenantId),
 *   })
 *   .run({ userId: "u_1" });
 * ```
 *
 * The third parameter is inferred too: it collects the keys steps reserved
 * through `rollbackKeys`, which is how `clean` knows what it may not remove.
 */
export class Script<
  In = void,
  Ctx extends object = {},
  Reserved extends PropertyKey = never,
  Slots = {},
  Open extends OpenPhase = ClosedPhase,
  Flags extends object = {},
> {
  /**
   * Phantom, erased at compile time. `run` is a *method*, so its parameter
   * compares bivariantly and `In` would otherwise carry no safety across two
   * `Script` types — a script needing `{ a, b }` would mount into a host
   * offering only `{ a }`. A property-position function makes `In`
   * contravariant, which is what `use()` relies on.
   */
  declare readonly [REQUIRES]: (input: In) => void;

  private readonly options: ScriptOptions;
  private readonly definition: PhaseDefinition[] = [];
  private readonly reserved = new Set<string>();
  private readonly phaseNames = new Set<string>();
  /** False right after `use()`, so a bare `addStep` cannot land in a fragment. */
  private openPhase = false;
  private _schema: StandardSchemaV1 | undefined;
  private readonly flagDefs: FlagDef[] = [];
  private readonly flagNames = new Set<string>();
  private readonly flagLongs = new Set<string>();
  private readonly flagShorts = new Set<string>();
  private successReport:
    | ((context: SuccessContext<In, Prettify<Ctx>, Flags>) => Awaitable<SuccessReport>)
    | undefined;

  constructor(options: ScriptOptions | string = {}) {
    this.options = typeof options === "string" ? { name: options } : options;
    bodies.set(this, {
      name: this.options.name ?? "script",
      phases: this.definition,
      reserved: this.reserved,
    });
  }

  /**
   * Provide a [Standard Schema](https://standardschema.dev) describing the run
   * input instead of writing `In` by hand — any compliant library works (Zod,
   * Valibot, ArkType, Effect Schema, ...). `In` is inferred from the schema's
   * output type, and the value passed to `run()` is validated against it
   * before any phase executes, throwing {@link SchemaValidationError} on
   * failure.
   *
   * Call this first, right after construction — every `addStep`/`addPhase`
   * called before it still sees the old `In`.
   *
   * ```ts
   * const deploy = new Script({ name: "deploy" })
   *   .defineInput(z.object({ service: z.string() }))
   *   .addStep({
   *     name: "resolve commit",
   *     handler: async ({ input }) => ({ sha: await git.head(input.service) }),
   *   });
   * ```
   */
  defineInput<TSchema>(
    schema: StandardSchemaV1<unknown, TSchema>,
  ): Script<TSchema, Ctx, Reserved, {}, ClosedPhase, Flags> {
    this._schema = schema as StandardSchemaV1;
    return this as unknown as Script<TSchema, Ctx, Reserved, {}, ClosedPhase, Flags>;
  }

  /** Validate `input` against the schema from `defineInput`, if any. */
  private async validateInput(input: In): Promise<In> {
    if (!this._schema) return input;
    const result = await this._schema["~standard"].validate(input);
    if (result.issues) throw new SchemaValidationError(result.issues);
    return result.value as In;
  }

  /**
   * Declare a flag this script reads off the command line. `name` is both the
   * property `context.flags` exposes it under and — kebab-cased — the default
   * long `--` form; `short` adds a single-letter `-` alias, and `long`
   * overrides the derived one when it should read differently from `name`.
   *
   * A `boolean: true` flag is present or absent (`myScript --force`) and
   * always resolves to a `boolean`, defaulting to `false` unless
   * `default: true`. Anything else is a string: `myScript --env prod` or
   * `myScript -e prod`, resolving to `string` when a `default` is given, or
   * `string | undefined` otherwise. Values are parsed from `process.argv`
   * (or `run(input, { argv })`) once, before any phase executes.
   *
   * ```ts
   * new Script({ name: "deploy" })
   *   .defineFlag({ name: "environment", long: "env", short: "e", default: "staging" })
   *   .defineFlag({ name: "force", short: "f", boolean: true })
   *   .addStep({
   *     name: "deploy",
   *     // flags.environment: string, flags.force: boolean
   *     handler: async ({ flags }) => { ... },
   *   });
   * ```
   *
   * @throws {DuplicateNameError} if `name`, the resolved long flag, or `short`
   * is already used by another flag on this script.
   */
  defineFlag<const Name extends string>(
    options: BooleanFlagOptions<Name>,
  ): Script<In, Ctx, Reserved, Slots, Open, Flags & Record<Name, boolean>>;
  defineFlag<const Name extends string, const Default extends string | undefined = undefined>(
    options: StringFlagOptions<Name, Default>,
  ): Script<
    In,
    Ctx,
    Reserved,
    Slots,
    Open,
    Flags & Record<Name, Default extends string ? string : string | undefined>
  >;
  defineFlag(options: BooleanFlagOptions | StringFlagOptions): unknown {
    const long = options.long ?? kebabCase(options.name);
    this.claimFlagIdentity(options.name, long, options.short);

    const boolean = options.boolean === true;
    const hasDefault = "default" in options && options.default !== undefined;
    this.flagDefs.push({
      name: options.name,
      long,
      ...(options.short !== undefined ? { short: options.short } : {}),
      ...(options.description !== undefined ? { description: options.description } : {}),
      boolean,
      hasDefault,
      default: options.default,
    });
    return this;
  }

  /**
   * Flag identities have to be unique the same way phase and step names do —
   * `name` is the property key on `context.flags`, and the long/short forms
   * are what argv is matched against.
   */
  private claimFlagIdentity(name: string, long: string, short: string | undefined): void {
    if (this.flagNames.has(name)) {
      throw new DuplicateNameError("flag", name, `Flag "${name}" is already defined on this script.`);
    }
    if (this.flagLongs.has(long)) {
      throw new DuplicateNameError("flag", long, `Flag "--${long}" is already defined on this script.`);
    }
    if (short !== undefined && this.flagShorts.has(short)) {
      throw new DuplicateNameError("flag", short, `Flag "-${short}" is already defined on this script.`);
    }
    this.flagNames.add(name);
    this.flagLongs.add(long);
    if (short !== undefined) this.flagShorts.add(short);
  }

  /** Parse `argv` against this script's declared flags — `{}` when none are. */
  private resolveFlags(argv: readonly string[] | undefined): Record<string, unknown> {
    if (this.flagDefs.length === 0) return {};
    return parseFlags(argv ?? process.argv.slice(2), this.flagDefs);
  }

  /**
   * Open a cached phase. Its name becomes a slot addressable through
   * `context.cache` in every step declared after it — typed as the phase's own
   * delta, or as the `schema`'s output when one is given.
   */
  addPhase<const Name extends string, Value = unknown>(
    name: Name,
    options: CachedPhaseOptions<In, Ctx, Value, Flags>,
  ): Script<
    In,
    Ctx,
    Reserved,
    Commit<Slots, Open>,
    { name: Name; phase: Name; schema: Value; delta: {} },
    Flags
  >;
  /** Open a new phase. Subsequent `addStep` calls land in it. */
  addPhase<const Name extends string>(
    name: Name,
    options?: PhaseOptions<In, Ctx, Flags>,
  ): Script<
    In,
    Ctx,
    Reserved,
    Commit<Slots, Open>,
    // Not a slot itself, but its steps' slots are named after it.
    { name: never; phase: Name; schema: unknown; delta: {} },
    Flags
  >;
  /** Open a phase and populate it inside a callback, keeping the type flow. */
  addPhase<
    Next extends object,
    NextReserved extends PropertyKey,
    NextSlots,
    NextOpen extends OpenPhase,
    NextFlags extends object,
  >(
    name: string,
    build: (
      script: Script<In, Ctx, Reserved, Commit<Slots, Open>, ClosedPhase, Flags>,
    ) => Script<In, Next, NextReserved, NextSlots, NextOpen, NextFlags>,
  ): Script<In, Next, NextReserved, NextSlots, NextOpen, NextFlags>;
  addPhase<
    Next extends object,
    NextReserved extends PropertyKey,
    NextSlots,
    NextOpen extends OpenPhase,
    NextFlags extends object,
  >(
    name: string,
    options: PhaseOptions<In, Ctx, Flags>,
    build: (
      script: Script<In, Ctx, Reserved, Commit<Slots, Open>, ClosedPhase, Flags>,
    ) => Script<In, Next, NextReserved, NextSlots, NextOpen, NextFlags>,
  ): Script<In, Next, NextReserved, NextSlots, NextOpen, NextFlags>;
  addPhase(
    name: string,
    optionsOrBuild?: PhaseOptions<In, Ctx, Flags> | ((script: never) => unknown),
    maybeBuild?: (script: never) => unknown,
  ): unknown {
    const build =
      typeof optionsOrBuild === "function" ? optionsOrBuild : maybeBuild;
    const options =
      typeof optionsOrBuild === "function" ? {} : (optionsOrBuild ?? {});

    this.claimPhaseName(name);
    this.openPhase = true;
    this.definition.push({
      name,
      options: options as PhaseOptions<unknown, unknown>,
      steps: [],
    });

    if (build) return build(this as never);
    return this;
  }

  /**
   * Append a step to the current phase. Whatever the handler resolves to is
   * merged into the context and becomes visible to every later step; whatever
   * it lists in `clean` is dropped from both.
   *
   * There are four signatures, along two independent splits.
   *
   * A step that caches contributes its own slot, `phase::step`, holding
   * exactly what the handler returns — addressable through `context.cache` in
   * every step declared after it. That is split from the plain form rather
   * than inferred from the presence of `cache`: an optional property cannot be
   * told apart from its own default, so a single signature always resolved to
   * "no cache" and quietly dropped the slot.
   *
   * Crossed with that, each form is tried first as an
   * {@link InheritedKeyStepDef} — `rollbackKeys` naming only keys the context
   * already has — which is what keeps the handler as the sole inference site
   * for `Out`. A step naming one of its own output keys fails that signature's
   * `RollbackKeys` constraint in inference's first pass and falls through to
   * the general {@link StepDef} form below.
   *
   * @throws {StepDefinitionError} if `clean` names a key reserved by some
   * step's `rollbackKeys`.
   */
  /** Cached, `rollbackKeys` inherited. See {@link InheritedKeyStepDef}. */
  addStep<
    Out extends object | void = void,
    const Name extends string = string,
    const RollbackKeys extends readonly (keyof Ctx)[] = readonly [],
    const CleanKeys extends readonly PropertyKey[] = readonly [],
  >(
    def: Omit<InheritedKeyStepDef<In, Ctx, Out, RollbackKeys, Slots, Flags>, "name"> &
      CleanField<Ctx, Reserved, CleanKeys> & { name: Name; cache: CacheSource<In, Ctx, unknown, Flags> },
  ): Script<
    In,
    Cleaned<Merge<Ctx, Out>, CleanKeys[number]>,
    Reserved | RollbackKeys[number],
    Slots & Record<`${Open["phase"]}::${Name}`, Out>,
    {
      name: Open["name"];
      phase: Open["phase"];
      schema: Open["schema"];
      delta: Cleaned<Merge<Open["delta"], Out>, CleanKeys[number]>;
    },
    Flags
  >;
  /** Plain, `rollbackKeys` inherited. See {@link InheritedKeyStepDef}. */
  addStep<
    Out extends object | void = void,
    const RollbackKeys extends readonly (keyof Ctx)[] = readonly [],
    const CleanKeys extends readonly PropertyKey[] = readonly [],
  >(
    def: InheritedKeyStepDef<In, Ctx, Out, RollbackKeys, Slots, Flags> &
      CleanField<Ctx, Reserved, CleanKeys>,
  ): Script<
    In,
    Cleaned<Merge<Ctx, Out>, CleanKeys[number]>,
    Reserved | RollbackKeys[number],
    Slots,
    {
      name: Open["name"];
      phase: Open["phase"];
      schema: Open["schema"];
      delta: Cleaned<Merge<Open["delta"], Out>, CleanKeys[number]>;
    },
    Flags
  >;
  /** Cached, general form. See {@link StepDef}. */
  addStep<
    Out extends object | void,
    const Name extends string,
    const RollbackKeys extends readonly PropertyKey[] = readonly [],
    const CleanKeys extends readonly PropertyKey[] = readonly [],
  >(
    def: Omit<StepDef<In, Ctx, Out, RollbackKeys, Slots, Flags>, "name"> &
      CleanField<Ctx, Reserved, CleanKeys> & { name: Name; cache: CacheSource<In, Ctx, unknown, Flags> },
  ): Script<
    In,
    Cleaned<Merge<Ctx, Out>, CleanKeys[number]>,
    Reserved | RollbackKeys[number],
    Slots & Record<`${Open["phase"]}::${Name}`, Out>,
    {
      name: Open["name"];
      phase: Open["phase"];
      schema: Open["schema"];
      delta: Cleaned<Merge<Open["delta"], Out>, CleanKeys[number]>;
    },
    Flags
  >;
  /** Plain, general form. See {@link StepDef}. */
  addStep<
    Out extends object | void,
    const RollbackKeys extends readonly PropertyKey[] = readonly [],
    const CleanKeys extends readonly PropertyKey[] = readonly [],
  >(
    def: StepDef<In, Ctx, Out, RollbackKeys, Slots, Flags> & CleanField<Ctx, Reserved, CleanKeys>,
  ): Script<
    In,
    Cleaned<Merge<Ctx, Out>, CleanKeys[number]>,
    Reserved | RollbackKeys[number],
    Slots,
    // The delta takes the same transform as the context, which is what makes
    // a phase's slot type match what it actually stores.
    {
      name: Open["name"];
      phase: Open["phase"];
      schema: Open["schema"];
      delta: Cleaned<Merge<Open["delta"], Out>, CleanKeys[number]>;
    },
    Flags
  >;
  addStep(def: object): unknown {
    const step = def as unknown as AnyStepDef;
    const rollbackKeys = step.rollbackKeys ?? [];

    // A reserved key has to survive until a rollback might read it, so no step
    // — this one included — is allowed to clean it away.
    const conflicts = (step.clean ?? []).filter(
      (key) => this.reserved.has(key) || rollbackKeys.includes(key),
    );
    if (conflicts.length > 0) {
      throw new StepDefinitionError(
        step.name,
        `Step "${step.name}" cannot clean ${conflicts.map((key) => `"${key}"`).join(", ")}: ` +
          `reserved by rollbackKeys`,
      );
    }
    for (const key of rollbackKeys) this.reserved.add(key);

    const phase = this.currentPhase();
    // Same reasoning as phase names: a step's cache slot is its phase and its
    // own name, and the frame has no other way to tell two of them apart.
    if (phase.steps.some((existing) => existing.name === step.name)) {
      throw new DuplicateNameError(
        "step",
        step.name,
        `Step "${step.name}" is already defined in phase "${phase.name}".`,
      );
    }
    phase.steps.push(step);
    return this;
  }

  /**
   * Append a step that runs `onTrue` or `onFalse` depending on `condition`.
   * Both arms return the same shape, so the context is typed identically for
   * every later step whichever one ran — the way to model an override flag.
   *
   * ```ts
   * .addBranch({
   *   name: "resolve commit",
   *   condition: ({ flags }) => Boolean(flags.sha),
   *   onTrue: ({ flags }) => ({ sha: flags.sha as string }),
   *   onFalse: async ({ input }) => ({ sha: await git.head(input.service) }),
   * })
   * ```
   *
   * It is an ordinary step once added: a failing `condition` or arm fails the
   * step, and `retry` / `timeoutMs` cover the whole thing. There is no
   * `rollback`, `cache` or `clean` — cache the enclosing phase instead.
   */
  addBranch<Out extends object | void, const Name extends string = string>(
    def: Omit<BranchDef<In, Ctx, Out, Slots, Flags>, "name"> & { name: Name },
  ): Script<
    In,
    Merge<Ctx, Out>,
    Reserved,
    Slots,
    {
      name: Open["name"];
      phase: Open["phase"];
      schema: Open["schema"];
      delta: Merge<Open["delta"], Out>;
    },
    Flags
  > {
    const { condition, onTrue, onFalse, ...rest } = def;
    return this.addStep({
      ...rest,
      handler: async (context: StepContext<In, Ctx, Slots, Flags>) =>
        (await condition(context)) ? onTrue(context) : onFalse(context),
    } as never) as never;
  }

  /**
   * Splice a reusable fragment into this script. Its phases land here in
   * order, and everything it produced is merged into the context — so the
   * steps that follow see it, typed, exactly as if they had been written
   * inline.
   *
   * The fragment states what it needs and TypeScript checks it at the mount
   * site: a routine declared `routineFor<{ name: string }, { hash: string }>()`
   * refuses to mount into a script whose input lacks `name`, or which has not
   * produced `hash` yet.
   *
   * ```ts
   * new Script<Input>({ name: "monthly report" })
   *   .use(fetchChannel)
   *   .addPhase("Report")
   *   .addStep({ name: "aggregate", handler: ({ ctx }) => summarise(ctx.orders) });
   * ```
   *
   * A plain {@link Script} mounts too, which is what keeps a reusable pipeline
   * runnable on its own. Its own {@link ScriptOptions} — rollback mode,
   * `logPlacement`, `silent` — are ignored in favour of the host's; only its
   * phases and steps come across.
   *
   * @throws {DuplicateNameError} if a phase it brings is already defined here.
   * Mount the same routine twice by naming each mount with `as`.
   */
  use<
    SubIn,
    Out extends object,
    R extends PropertyKey,
    RS,
    const As extends string | undefined = undefined,
  >(
    routine: Routine<SubIn, Ctx, Out, R, RS>,
    options: { as?: As; input: MountInput<In, Ctx, SubIn, Flags> },
  ): Script<In, Merge<Ctx, Out>, Reserved | R, Commit<Slots, Open> & Mounted<As, RS>, ClosedPhase, Flags>;
  use<
    SubIn,
    Out extends object,
    R extends PropertyKey,
    SS,
    SO extends OpenPhase,
    // The mounted script's own Flags, if it declared any — dropped rather
    // than merged in. Flags model process-level CLI input for the top-level
    // entry script, not something a reusable fragment composes.
    MF extends object,
    const As extends string | undefined = undefined,
  >(
    script: Script<SubIn, Out, R, SS, SO, MF>,
    options: { as?: As; input: MountInput<In, Ctx, SubIn, Flags> },
  ): Script<
    In,
    Merge<Ctx, Out>,
    Reserved | R,
    Commit<Slots, Open> & Mounted<As, Commit<SS, SO>>,
    ClosedPhase,
    Flags
  >;
  // Script before Routine: on a failed call TypeScript reports the *last*
  // overload's error, and "not assignable to Routine<...>" names the missing
  // input or context key, where the Script variant would just list class
  // members the caller never meant to supply.
  use<
    Out extends object,
    R extends PropertyKey,
    SS,
    SO extends OpenPhase,
    MF extends object,
    const As extends string | undefined = undefined,
  >(
    script: Script<In, Out, R, SS, SO, MF>,
    options?: { as?: As },
  ): Script<
    In,
    Merge<Ctx, Out>,
    Reserved | R,
    Commit<Slots, Open> & Mounted<As, Commit<SS, SO>>,
    ClosedPhase,
    Flags
  >;
  use<
    Out extends object,
    R extends PropertyKey,
    RS,
    const As extends string | undefined = undefined,
  >(
    routine: Routine<In, Ctx, Out, R, RS>,
    options?: { as?: As },
  ): Script<In, Merge<Ctx, Out>, Reserved | R, Commit<Slots, Open> & Mounted<As, RS>, ClosedPhase, Flags>;
  use(source: object, options: MountOptions & { input?: unknown } = {}): unknown {
    const body = bodies.get(source);
    if (!body) {
      throw new StepDefinitionError(
        "use",
        "use() expects a routine from routineFor() or a Script; got something else",
      );
    }

    // One binding for the whole mount, so two mounts of the same routine stay
    // independent while the phases within one mount share an input.
    const mount: MountBinding | undefined =
      "input" in options ? { source: options.input } : undefined;

    for (const phase of body.phases) {
      const name = options.as ? `${options.as} / ${phase.name}` : phase.name;
      this.claimPhaseName(name, body.name);
      // Copied, so prefixing one mount cannot rename the routine itself and
      // the host can never mutate a fragment other scripts are sharing.
      this.definition.push({
        name,
        options: phase.options,
        steps: [...phase.steps],
        ...(mount ? { mount } : {}),
      });
    }

    // The keys its rollbacks depend on stay reserved here too, or a later
    // `clean` in the host could delete something a spliced rollback needs.
    for (const key of body.reserved) this.reserved.add(key);

    // The last phase spliced in belongs to the fragment; a bare addStep after
    // this would quietly append to it.
    this.openPhase = false;
    return this;
  }

  /**
   * Add lines to the closing summary, printed only when every step passed.
   * The callback sees the final `ctx`, so the report can read what the steps
   * produced. It is called after the last step and before the summary is
   * drawn; nothing is called on a failed or aborted run.
   *
   * ```ts
   * .onSuccess(({ ctx }) => [
   *   `${ctx.books.length} books across ${ctx.years.size} years`,
   *   `saved to ${ctx.outFile}`,
   * ])
   * ```
   *
   * A callback that throws does not fail the run (every step already
   * succeeded and nothing is rolled back); its error is logged as a warning.
   * Calling this again replaces the earlier callback. A script mounted with
   * `use()` keeps its callback to itself: only the script you `run()` reports.
   */
  onSuccess(
    report: (context: SuccessContext<In, Prettify<Ctx>, Flags>) => Awaitable<SuccessReport>,
  ): this {
    this.successReport = report;
    return this;
  }

  /** Every step name, in execution order — handy for tests and docs. */
  outline(): Array<{ phase: string; steps: string[] }> {
    return this.definition.map((phase) => ({
      phase: phase.name,
      steps: phase.steps.map((step) => step.name),
    }));
  }

  private currentPhase(): PhaseDefinition {
    const last = this.definition.at(-1);
    if (last && this.openPhase) return last;
    if (last && !this.openPhase) {
      throw new StepDefinitionError(
        "addStep",
        `Cannot add a step after use(): "${last.name}" belongs to a mounted fragment. ` +
          `Open a phase of your own with addPhase() first.`,
      );
    }
    const implicit: PhaseDefinition = { name: "Main", options: {}, steps: [] };
    this.definition.push(implicit);
    this.phaseNames.add("Main");
    this.openPhase = true;
    return implicit;
  }

  /**
   * Phase names have to be unique: they are what the frame labels, what
   * `outline()` reports, and — since the cache landed — what identifies a
   * phase's stored entry. Two phases sharing a name share a cache slot, which
   * reads as wrong data rather than as an error.
   */
  private claimPhaseName(name: string, from?: string): void {
    if (!this.phaseNames.has(name)) {
      this.phaseNames.add(name);
      return;
    }
    throw new DuplicateNameError(
      "phase",
      name,
      from
        ? `Phase "${name}" from "${from}" is already defined in this script. ` +
            `Name the mount with use(routine, { as: "..." }) to keep them apart.`
        : `Phase "${name}" is already defined in this script.`,
    );
  }

  /* ------------------------------------------------------------------------ */
  /* Runner                                                                    */
  /* ------------------------------------------------------------------------ */

  async run(input: In, runOptions: RunOptions = {}): Promise<RunResult<Ctx>> {
    input = await this.validateInput(input);
    const flags = this.resolveFlags(runOptions.argv);

    const runtime: RuntimeStep[] = [];
    const phases: PhaseState[] = this.definition.map((phase, phaseIndex) => {
      const steps: StepState[] = phase.steps.map((def) => {
        const state: StepState = {
          name: def.name,
          phaseIndex,
          status: "pending",
          attempts: 0,
          tasks: [],
          logs: [],
          hasRollback: typeof def.rollback === "function",
        };
        if (def.description !== undefined) state.description = def.description;
        runtime.push({ def, state, phaseName: phase.name });
        return state;
      });

      const phaseState: PhaseState = { name: phase.name, steps };
      if (phase.options.description !== undefined) {
        phaseState.description = phase.options.description;
      }
      return phaseState;
    });

    const state: RunState = {
      name: this.options.name ?? "script",
      phases,
      status: "running",
      startedAt: performance.now(),
      rollbackCount: 0,
      rollbackFailures: 0,
      logTail: [],
    };
    if (this.options.description !== undefined) state.description = this.options.description;

    // Every slot this script declares, for `context.cache`. Ordering is
    // enforced by the types; at runtime the whole table is available.
    const slots = new Map<string, SlotBinding>();
    for (const phase of this.definition) {
      const phaseCache = normalizeCache(phase.options.cache);
      if (phaseCache) {
        slots.set(phaseSlot(phase.name), {
          store: phaseCache.store,
          schema: Boolean(phaseCache.schema),
        });
      }
      for (const step of phase.steps) {
        const stepCache = normalizeCache(step.cache);
        if (stepCache) {
          slots.set(stepSlot(phase.name, step.name), {
            store: stepCache.store,
            schema: Boolean(stepCache.schema),
          });
        }
      }
    }
    const cache = createCacheHandle(slots);

    const renderer = createRenderer({
      ...(this.options.plain !== undefined ? { plain: this.options.plain } : {}),
      ...(this.options.silent !== undefined ? { silent: this.options.silent } : {}),
      ...(this.options.logPlacement !== undefined ? { logPlacement: this.options.logPlacement } : {}),
    });

    const runController = new AbortController();
    const rollbackController = new AbortController();
    const detach = this.attachCancellation(runController, rollbackController, runOptions.signal);

    const ctx = {} as Ctx & Record<string, unknown>;
    // A mounted fragment sees whatever its mount resolved to, not the host's
    // input — including in its rollbacks, which is why it travels with the
    // completed entry.
    const completed: Array<{ runtime: RuntimeStep; output: unknown; input: In }> = [];
    const mountInputs = new Map<MountBinding, In>();
    const rollbacks: RollbackReport[] = [];
    let failure: { phase: string; step: string; error: unknown } | null = null;

    renderer.start(state);

    try {
      let cursor = 0;
      const cacheMode: CacheMode = runOptions.cache ?? "on";

      phaseLoop: for (const [phaseIndex, phase] of this.definition.entries()) {
        const phaseState = phases[phaseIndex];
        const phaseSteps = runtime.slice(cursor, cursor + phase.steps.length);
        cursor += phase.steps.length;
        if (!phaseState) continue;

        renderer.onPhaseStart(phaseState);

        // Resolved before `when`, so a mounted phase's own condition is asked
        // about the input the fragment will actually run with.
        let phaseInput = input;
        if (phase.mount) {
          if (!mountInputs.has(phase.mount)) {
            const source = phase.mount.source;
            mountInputs.set(
              phase.mount,
              (typeof source === "function"
                ? await (
                    source as (context: { input: In; ctx: Ctx; flags: typeof flags }) => Awaitable<In>
                  )({ input, ctx, flags })
                : source) as In,
            );
          }
          phaseInput = mountInputs.get(phase.mount) as In;
        }

        if (phase.options.when && !(await phase.options.when({ input: phaseInput, ctx, flags }))) {
          for (const item of phaseSteps) {
            item.state.status = "skipped";
            drop(ctx, item.def.clean);
            renderer.onStepEnd(item.state);
          }
          renderer.refresh();
          continue;
        }

        const phaseCache = normalizeCache(phase.options.cache);
        const slot = phaseSlot(phase.name);
        // `null` when `key` threw: the phase runs uncached, reading nothing
        // and writing nothing, rather than storing an entry under no key.
        const phaseKey = phaseCache
          ? await keyFor(phaseCache, phaseInput, ctx, cacheMode, flags, `phase "${phase.name}"`, renderer)
          : null;

        if (phaseCache && phaseKey) {
          const hit = await safely(
            () => readCache(phaseCache, slot, phaseKey.key, phaseInput, ctx, cacheMode, flags),
            { hit: false } as const,
            `read for phase "${phase.name}"`,
            renderer,
          );
          if (!hit.hit && hit.reason) phaseState.cacheMiss = hit.reason;
          if (hit.hit) {
            // The delta was recorded *after* this phase's own cleans, so
            // applying it and then replaying those cleans reproduces exactly
            // the context the phase left behind the first time — including the
            // upstream keys its steps removed.
            merge(ctx, hit.value);
            phaseState.cacheAgeMs = hit.ageMs;
            for (const item of phaseSteps) {
              // Age lives on the phase line here; repeating it per step would
              // just be the same number N times.
              item.state.status = "cached";
              drop(ctx, item.def.clean);
              renderer.onStepEnd(item.state);
            }
            renderer.refresh();
            continue;
          }
        }

        // What this phase contributes to the context, tracked only when there
        // is somewhere to store it.
        const delta: Record<string, unknown> | null = phaseCache ? {} : null;

        for (const item of phaseSteps) {
          if (runController.signal.aborted) {
            failure = {
              phase: phase.name,
              step: item.state.name,
              error: runController.signal.reason ?? new ScriptAbortedError("cancelled"),
            };
            break phaseLoop;
          }

          if (item.def.when && !(await item.def.when({ input: phaseInput, ctx, flags }))) {
            item.state.status = "skipped";
            drop(ctx, item.def.clean);
            drop(delta, item.def.clean);
            renderer.onStepEnd(item.state);
            renderer.refresh();
            continue;
          }

          const stepCache = normalizeCache(item.def.cache);
          const stepKey = stepSlot(phase.name, item.state.name);
          const stepCacheKey = stepCache
            ? await keyFor(stepCache, phaseInput, ctx, cacheMode, flags, `step "${item.state.name}"`, renderer)
            : null;

          if (stepCache && stepCacheKey) {
            const hit = await safely(
              () => readCache(stepCache, stepKey, stepCacheKey.key, phaseInput, ctx, cacheMode, flags),
              { hit: false } as const,
              `read for step "${item.state.name}"`,
              renderer,
            );
            if (!hit.hit && hit.reason) item.state.cacheMiss = hit.reason;
            if (hit.hit) {
              // Never entered `completed`, so this step's rollback cannot fire
              // during a later unwind — the side effect belongs to the run that
              // wrote the entry, and was never undone.
              item.state.status = "cached";
              item.state.cacheAgeMs = hit.ageMs;
              merge(ctx, hit.value);
              merge(delta, hit.value);
              drop(ctx, item.def.clean);
              drop(delta, item.def.clean);
              renderer.onStepEnd(item.state);
              renderer.refresh();
              continue;
            }
          }

          item.state.status = "running";
          item.state.startedAt = performance.now();
          renderer.onStepStart(item.state);
          renderer.refresh();

          let output: unknown;
          try {
            output = await this.executeStep(
              item,
              phaseInput,
              ctx,
              runController.signal,
              renderer,
              cache,
              flags,
            );
            item.state.status = "success";
            item.state.endedAt = performance.now();
            delete item.state.statusText;
            merge(ctx, output);
            merge(delta, output);
            // The step said it is done with these; later steps neither see
            // them at runtime nor have them in their context type. `output`
            // keeps its own copy, so this step's rollback is unaffected.
            drop(ctx, item.def.clean);
            drop(delta, item.def.clean);
            completed.push({ runtime: item, output, input: phaseInput });
            renderer.onStepEnd(item.state);
            renderer.refresh();
          } catch (error) {
            item.state.status = "failed";
            item.state.endedAt = performance.now();
            item.state.error = error;
            delete item.state.statusText;
            failure = { phase: phase.name, step: item.state.name, error };
            renderer.onStepEnd(item.state);
            renderer.refresh();
            break phaseLoop;
          }

          // Only reached when the step succeeded — a `break phaseLoop` skips
          // it. Kept outside the try so a store that cannot write never gets
          // mistaken for a handler that threw.
          if (stepCache && stepCacheKey) {
            await safely(
              () => writeCache(stepCache, stepKey, output, stepCacheKey.key, cacheMode),
              undefined,
              `write for step "${item.state.name}"`,
              renderer,
            );
          }
        }

        // Every step settled without failing, so the delta is complete.
        if (phaseCache && phaseKey && delta) {
          await safely(
            () => writeCache(phaseCache, slot, delta, phaseKey.key, cacheMode),
            undefined,
            `write for phase "${phase.name}"`,
            renderer,
          );
        }
      }

      if (failure) {
        state.status = isAbort(failure.error) ? "aborted" : "failed";
        state.failure = failure;
        await this.unwind(
          completed,
          failure,
          ctx,
          cache,
          state,
          rollbacks,
          rollbackController.signal,
          renderer,
          flags,
        );
      } else {
        state.status = "success";
        if (this.successReport) {
          try {
            const report = await this.successReport({
              input,
              ctx: ctx as Prettify<Ctx>,
              flags: flags as Flags,
              durationMs: performance.now() - state.startedAt,
            });
            const lines = (typeof report === "string" ? [report] : (report ?? [])).filter(
              (line): line is string => typeof line === "string" && line !== "",
            );
            if (lines.length > 0) state.report = lines;
          } catch (error) {
            renderer.log({ level: "warn", message: `onSuccess failed: ${errorMessage(error)}` });
          }
        }
      }
    } finally {
      state.endedAt = performance.now();
      renderer.stop();
      detach();
    }

    const steps: StepReport[] = runtime.map((item) => {
      const report: StepReport = {
        phase: item.phaseName,
        name: item.state.name,
        status: item.state.status,
        durationMs:
          item.state.startedAt === undefined
            ? 0
            : (item.state.endedAt ?? performance.now()) - item.state.startedAt,
        attempts: item.state.attempts,
      };
      if (item.state.error !== undefined) report.error = item.state.error;
      // A step that reran because its phase's key changed reran for that reason.
      const cacheMiss = item.state.cacheMiss ?? phases[item.state.phaseIndex]?.cacheMiss;
      if (cacheMiss) report.cacheMiss = cacheMiss;
      return report;
    });

    const durationMs = (state.endedAt ?? performance.now()) - state.startedAt;

    if (failure) {
      if (this.options.throwOnError) throw failure.error;
      return {
        ok: false,
        status: state.status === "aborted" ? "aborted" : "failed",
        error: failure.error,
        failedAt: { phase: failure.phase, step: failure.step },
        ctx: ctx as Partial<Prettify<Ctx>>,
        durationMs,
        steps,
        rollbacks,
      };
    }

    return {
      ok: true,
      status: "success",
      ctx: ctx as Prettify<Ctx>,
      durationMs,
      steps,
    };
  }

  /** Retry + timeout wrapper around a single handler invocation. */
  private async executeStep(
    item: RuntimeStep,
    input: In,
    ctx: Ctx,
    runSignal: AbortSignal,
    renderer: Renderer,
    cache: ContextDeps["cache"],
    flags: ContextDeps["flags"],
  ): Promise<unknown> {
    const retry = item.def.retry;
    const maxAttempts = Math.max(1, retry?.attempts ?? 1);
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      item.state.attempts = attempt;
      item.state.status = "running";
      renderer.refresh();

      const controller = new AbortController();
      const forward = (): void => controller.abort(runSignal.reason);
      if (runSignal.aborted) controller.abort(runSignal.reason);
      else runSignal.addEventListener("abort", forward, { once: true });

      const timeoutMs = item.def.timeoutMs;
      const timer =
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => controller.abort(new StepTimeoutError(item.def.name, timeoutMs)), timeoutMs);

      const bail = abortRejection(controller.signal);

      try {
        const context = createStepContext(
          { renderer, step: item.state, phaseName: item.phaseName, cache, flags },
          input,
          ctx,
          controller.signal,
          attempt,
        );
        return await Promise.race([
          Promise.resolve(item.def.handler(context as never)),
          bail.promise,
        ]);
      } catch (error) {
        lastError = error;
        if (isAbort(error)) throw error;

        const allowed = retry?.retryIf?.(error, attempt) ?? true;
        if (attempt >= maxAttempts || !allowed) throw error;

        const delayMs = resolveDelay(retry, attempt);
        item.state.statusText = `attempt ${attempt} failed, retrying in ${delayMs}ms`;
        renderer.refresh();
        await sleep(delayMs, runSignal);
      } finally {
        if (timer) clearTimeout(timer);
        runSignal.removeEventListener("abort", forward);
        bail.dispose();
      }
    }

    throw lastError;
  }

  /** Compensate completed steps in reverse order. */
  private async unwind(
    completed: Array<{ runtime: RuntimeStep; output: unknown; input: In }>,
    failure: { phase: string; step: string; error: unknown },
    ctx: Ctx,
    cache: ContextDeps["cache"],
    state: RunState,
    rollbacks: RollbackReport[],
    signal: AbortSignal,
    renderer: Renderer,
    flags: ContextDeps["flags"],
  ): Promise<void> {
    const mode = this.options.rollback ?? "all";
    if (mode === "none") return;

    const targets = completed
      .filter((entry) => mode === "all" || entry.runtime.phaseName === failure.phase)
      .reverse();

    for (const entry of targets) {
      const rollback = entry.runtime.def.rollback;
      if (!rollback) continue;
      if (signal.aborted) break;

      entry.runtime.state.status = "rolling-back";
      renderer.refresh();

      try {
        const context = createRollbackContext(
          { renderer, step: entry.runtime.state, phaseName: entry.runtime.phaseName, cache, flags },
          // The input this step actually ran with — a mounted fragment's
          // rollback sees its mount's input, not the host's.
          entry.input,
          // Only what the step asked for — nothing by default. Reserved keys
          // can never be cleaned, so they are all still here.
          pick(ctx, entry.runtime.def.rollbackKeys),
          entry.output,
          failure.error,
          signal,
        );
        await rollback(context as never);
        entry.runtime.state.status = "rolled-back";
        delete entry.runtime.state.statusText;
        state.rollbackCount += 1;
        rollbacks.push({ phase: entry.runtime.phaseName, step: entry.runtime.state.name, ok: true });
      } catch (error) {
        entry.runtime.state.status = "rollback-failed";
        entry.runtime.state.error = error;
        state.rollbackFailures += 1;
        rollbacks.push({
          phase: entry.runtime.phaseName,
          step: entry.runtime.state.name,
          ok: false,
          error,
        });
      }
      renderer.refresh();
    }
  }

  /**
   * Wire up cancellation. The first interrupt stops the run and lets
   * compensation proceed; a second one abandons compensation too.
   */
  private attachCancellation(
    run: AbortController,
    rollback: AbortController,
    external?: AbortSignal,
  ): () => void {
    const disposers: Array<() => void> = [];

    if (external) {
      const forward = (): void => run.abort(external.reason);
      if (external.aborted) run.abort(external.reason);
      else external.addEventListener("abort", forward, { once: true });
      disposers.push(() => external.removeEventListener("abort", forward));
    }

    if (this.options.handleSignals !== false) {
      for (const signalName of ["SIGINT", "SIGTERM"] as const) {
        const handler = (): void => {
          if (run.signal.aborted) rollback.abort(new ScriptAbortedError(`${signalName} (forced)`));
          else run.abort(new ScriptAbortedError(signalName));
        };
        process.on(signalName, handler);
        disposers.push(() => {
          process.off(signalName, handler);
        });
      }
    }

    return () => {
      for (const dispose of disposers) dispose();
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

/** Delete a step's `clean` keys from the live context, in place. */
function drop(ctx: object | null, keys: readonly string[] | undefined): void {
  if (!ctx || !keys) return;
  for (const key of keys) delete (ctx as Record<string, unknown>)[key];
}

/** Fold a handler's return value — or a cache hit — into a target object. */
function merge(target: object | null, value: unknown): void {
  if (!target || value === null || typeof value !== "object") return;
  Object.assign(target, value);
}

/**
 * Run a cache operation without letting it decide the fate of the run.
 *
 * A store that cannot be read, a `stale` predicate that throws, a disk that is
 * full — none of those mean the work failed. Each is reported as a warning and
 * falls back to doing the work, which is always the safe direction.
 */
async function safely<T>(
  action: () => Promise<T>,
  fallback: T,
  what: string,
  renderer: Renderer,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    renderer.log({ level: "warn", message: `cache ${what} failed: ${errorMessage(error)}` });
    return fallback;
  }
}

/**
 * Evaluate a cache's `key` under the same rules as every other cache
 * operation. Boxed so that "no key declared" (`{ key: undefined }`) stays
 * distinct from "the key threw" (`null`), which must also skip the write.
 */
function keyFor(
  cache: CacheOptions,
  input: unknown,
  ctx: unknown,
  mode: CacheMode,
  flags: unknown,
  what: string,
  renderer: Renderer,
): Promise<{ key: string | undefined } | null> {
  return safely(
    async () => ({ key: await cacheKey(cache, input, ctx, mode, flags) }),
    null,
    `key for ${what}`,
    renderer,
  );
}

/** The `rollbackKeys` slice of the context — `{}` when none were declared. */
function pick(ctx: object, keys: readonly string[] | undefined): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  if (!keys) return picked;
  for (const key of keys) {
    if (key in ctx) picked[key] = (ctx as Record<string, unknown>)[key];
  }
  return picked;
}

function resolveDelay(retry: RetryPolicy | undefined, attempt: number): number {
  const delay = retry?.delayMs;
  if (typeof delay === "function") return Math.max(0, delay(attempt));
  return Math.max(0, delay ?? 0);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

function abortRejection(signal: AbortSignal): { promise: Promise<never>; dispose: () => void } {
  let listener: (() => void) | undefined;
  const promise = new Promise<never>((_resolve, reject) => {
    const fail = (): void =>
      reject(signal.reason ?? new ScriptAbortedError("aborted"));
    if (signal.aborted) {
      fail();
      return;
    }
    listener = fail;
    signal.addEventListener("abort", fail, { once: true });
  });
  return {
    promise,
    dispose: () => {
      if (listener) signal.removeEventListener("abort", listener);
    },
  };
}

/**
 * Define a step in its own module while keeping full inference. Bind the input
 * and the context the step expects, then pass the definition to `addStep`.
 *
 * ```ts
 * export const verifyId = stepFor<Input, { user: User }>()({
 *   name: "verify id",
 *   handler: async ({ ctx }) => ({ verified: ctx.user.id }),
 * });
 * ```
 *
 * `rollbackKeys` works the same here, and the keys it names stay reserved once
 * the step is handed to `addStep`.
 */
export function stepFor<
  In,
  Ctx extends object = {},
  Slots = UnknownSlots,
  Flags = UnknownFlags,
>() {
  /**
   * Split in two for the same reason `addStep` is: the first form keeps `Out`
   * off `rollbackKeys` so the handler is its only inference site. See
   * {@link InheritedKeyStepDef}.
   */
  function define<
    Out extends object | void = void,
    const RollbackKeys extends readonly (keyof Ctx)[] = readonly [],
  >(
    def: InheritedKeyStepDef<In, Ctx, Out, RollbackKeys, Slots, Flags>,
  ): StepDef<In, Ctx, Out, RollbackKeys, Slots, Flags>;
  function define<
    Out extends object | void,
    const RollbackKeys extends readonly PropertyKey[] = readonly [],
  >(
    def: StepDef<In, Ctx, Out, RollbackKeys, Slots, Flags>,
  ): StepDef<In, Ctx, Out, RollbackKeys, Slots, Flags>;
  function define(def: object): object {
    return def;
  }
  return define;
}

/**
 * Declare phases and steps away from any particular script, then mount them
 * with {@link Script.use}.
 *
 * The two parameters are the *minimum* the fragment needs — the input it
 * reads, and the context it expects to already exist — exactly as they are for
 * {@link stepFor}. Whatever it produces flows on into whichever script mounts
 * it, and any script that cannot satisfy the requirement is a compile error at
 * the `use()` call, not an `undefined` at run time.
 *
 * ```ts
 * export const fetchChannel = routineFor<{ channel: string }>()("fetch channel", (s) =>
 *   s
 *     .addPhase("Fetch")
 *     .addStep({ name: "authenticate", handler: … })
 *     .addStep({ name: "pull orders", handler: … })
 *     .addPhase("Normalize")
 *     .addStep({ name: "dedupe", handler: … }),
 * );
 * ```
 *
 * A routine owns whole phases, so phase-level options — `when`, `cache` —
 * travel with it.
 */
export function routineFor<In, Ctx extends object = {}>() {
  return <Out extends object, R extends PropertyKey, S, O extends OpenPhase>(
    name: string,
    // `UnknownFlags`, not the class's own `{}` default: a routine is written
    // away from any particular script, so it cannot know what flags the host
    // that eventually mounts it will have declared — same reasoning as
    // `stepFor`'s default. A mount does not merge flags in either way; see
    // `use()`. The actual values still reach a routine's steps at runtime,
    // since a mounted routine's steps run through the host's own `run()`.
    build: (script: Script<In, Ctx, never, {}, ClosedPhase, UnknownFlags>) => Script<In, Out, R, S, O>,
  ): Routine<In, Ctx, Out, R, Commit<S, O>> => {
    const built = build(new Script<In, Ctx, never, {}, ClosedPhase, UnknownFlags>(name));
    const body = bodies.get(built);
    if (!body) throw new StepDefinitionError(name, `routineFor("${name}") must return the script it was given`);

    const routine = { name } as unknown as Routine<In, Ctx, Out, R, Commit<S, O>>;
    bodies.set(routine, { ...body, name });
    return routine;
  };
}

/** Convenience factory so callers can skip `new`. */
export function script<In = void>(options?: ScriptOptions | string): Script<In, {}> {
  return new Script<In, {}>(options);
}
