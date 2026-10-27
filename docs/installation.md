---
title: "Installation"
description: "Install Stagehand and confirm the runtime requirements for the live terminal UI."
---

## Install

```bash
npm install @michaelrwalker/stagehand
```

## Requirements

- **Node >= 20.** The package is published as ESM (`"type": "module"`), and the
  runtime uses modern `AbortController`/`AbortSignal` behavior throughout for
  timeouts, cancellation, and signal handling.

- **Zero runtime dependencies.** `@standard-schema/spec` is the only external dependency in the code. 
  It allows the library to accept any [Standard Schema](https://standardschema.dev)-compliant validator (Zod, Valibot, ArkType, Effect Schema)
  Without depending on them directly.


## Importing the parts

```ts
import {
  Script,
  script,
  stepFor,
  routineFor,
  fileStore,
  memoryStore,
  SchemaValidationError,
  StepFailedError,
  isAbort,
} from "@michaelrwalker/stagehand";
```

## TypeScript configuration

Stagehand's type inference relies on ordinary structural inference. `strict: true` is recommended, 
as it is what the library itself is built under, and it is what makes the compile errors
described throughout these docs surface.

## Verifying the terminal UI

The live frame only activates on an interactive TTY with color support. To see
it, run a script directly in a terminal:

```bash
node --experimental-strip-types your-script.ts
```

Piping the same command to a file, running it in CI, or setting `NO_COLOR=1`
switches automatically to the plain, line-per-event renderer. Nothing about the
script itself needs to change. See
[Terminal Rendering](guides/terminal-rendering) for the detection rules and how
to force one renderer or the other with the `plain` option.
