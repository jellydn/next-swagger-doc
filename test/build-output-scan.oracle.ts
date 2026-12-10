/*
This oracle owns the promise of which folders the spec reads: the `apiFolder`
source, `public/*.swagger.yaml`, and compiled `.next/server` routes only when
the scan gate is open. It is checked on `extractApiInfo`, on
`createSwaggerSpec({ autoDoc: false })`, and on the boolean that
`shouldScanBuildDirectory` returns. It owns those two scans' folder logic:
`shouldScanBuildDirectory`, `discoverSpecLocations`, and `extractApiInfo`.

```ts
createSwaggerSpec({ apiFolder: 'app/api' }) // → JSDoc from app/api and public/*.swagger.yaml
createSwaggerSpec({ apiFolder: 'app/api' }) // → also .next/server/app/api when app/api is missing
extractApiInfo('app/api', cwd) // → no compiled routes while NEXT_PHASE is phase-production-build
extractApiInfo('app/api', cwd, { scanBuildOutput: true }) // → compiled routes during next build too
shouldScanBuildDirectory({ sourceDirectory, buildDirectory }) // → true or false: the gate
extractApiInfo('src/app/api', cwd) // → compiled routes from .next/server/app/api, never .next/server/src/app/api
```

Where does `next build` put the routes of `src/app/api/hello/route.ts`? In
`.next/server/app/api/hello/route.js`: the `src` folder does not exist in the
build. A scan that appends `apiFolder` to `.next/server` reads a folder that
`next build` never writes, so a `src/app` project without its source gets an
empty spec.

Three parts decide the answer. The gate: compiled output is read when it
exists and `scanBuildOutput` is `true`, or when `scanBuildOutput` is unset, no
build phase is running, and the source folder is missing. The build phases
are `phase-production-build`, `phase-production-compile`, and `phase-export`,
read from the `nextPhase` option of `extractApiInfo` or else from
`process.env.NEXT_PHASE`; `createSwaggerSpec` reads only the environment. The
compiled location: `.next/server/` followed by `apiFolder` without a leading
`src/`. The always-read folders: the source folder when it exists, and
`public/` for `*.swagger.yaml` fragments in `createSwaggerSpec`.

The laws. Scan gate: for every `apiFolder` that starts with `app` or `pages`,
every mix of source and compiled folders, every phase, and every
`scanBuildOutput`, `extractApiInfo` and `createSwaggerSpec` read the source
folder when it exists, `createSwaggerSpec` reads `public/*.swagger.yaml`, and
both read the compiled folder exactly when the gate is open, which is when
`shouldScanBuildDirectory` returns `true` (README "Vercel",
AGENTS.md "API notes"). When it breaks, a Vercel build can fail with a missing
`export-detail.json`, or a runtime without source gets an empty spec.
Compiled location: for every `apiFolder` `src/<folder>`, written as is, with
a leading `./`, or with a doubled or trailing `/`, the same holds with the
compiled folder `.next/server/<folder>`, and nothing under `.next/server/src`
is read (decision below).

How the oracle knows. The model reads only the plan: which folders exist, the
phase, how the phase is passed, and `scanBuildOutput`. It predicts a set of
tags. The histories write one route file in each folder that exists: the
source folder, the compiled folder, and, for a `src/` folder, a decoy at
`.next/server/src/<folder>`. Each file exports `GET` from a folder that names
its origin and holds a `@swagger` block with a path that names it too, and
`public/` holds one fragment. The driver records the last segment of each
`extractApiInfo` path, the `createSwaggerSpec` paths, and what
`shouldScanBuildDirectory` returns for the source and compiled folders. The gate check
judges folders without `src`, and the location check judges `src/` folders,
so each failure names one law.

Limits: the route files are written by hand. Real Next.js 16 output has no
ES exports and no JSDoc: Turbopack writes a loader stub, and `--webpack` a
minified CommonJS bundle whose handlers are getters (`GET:()=>d`). The scan
reads nothing from either; this oracle checks which folders are read, not what `next build`
writes. An `apiFolder` outside `app` or `pages` has no compiled output in
Next.js, so its compiled location is not promised. Schema folders and
absolute paths are not generated. Backslash separators are Windows path
separators: on POSIX a backslash is part of a folder name, so the orb cannot
build that tree, and they are not generated. The autoDoc merge inside
`createSwaggerSpec` belongs to the merge oracle. The default `cwd` is a
stubbed `process.cwd`, because worker threads forbid `process.chdir`.

Decision by Huynh Duc Dung (GitHub jellydn), 2026-12-10: compiled routes of a
`src/` `apiFolder` are read from `.next/server` without `src/`, and the
standalone docs promise only a spec written at build time (`specFile` or CLI
`outputFile`), not autoDoc over compiled routes. Decision by Huynh Duc Dung
(GitHub jellydn), 2026-12-10: every spelling of `apiFolder` that route-path
reads as the same folder maps to the same compiled folder.
*/ import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Observation,
  differs,
  oracleProperty,
  pass,
  type Verdict,
} from '@tanstack/oracles';
import fc from 'fast-check';
import {
  createSwaggerSpec,
  extractApiInfo,
  shouldScanBuildDirectory,
} from '../src/index';

const GATE_AUTHORITY =
  'README.md "Vercel" (line 184): .next is not globbed during next build, source and public/*.swagger.yaml are scanned, scanBuildOutput: true includes compiled files; AGENTS.md "API notes": scan compiled output only when the source folder is missing, or set scanBuildOutput: true; build phases listed in src/spec-source.ts NEXT_BUILD_PHASES doc comment';
const LOCATION_AUTHORITY =
  'Decision by Huynh Duc Dung (GitHub jellydn), 2026-12-10: compiled routes of a src/ apiFolder are read from .next/server without src/ (next build 16.4.5 writes src/app/api/hello/route.js to .next/server/app/api/hello/route.js); decision by Huynh Duc Dung (GitHub jellydn), 2026-12-10: every spelling of apiFolder that route-path reads as the same folder maps to the same compiled folder';
const LIMITS =
  'Hand-written compiled files, not Next.js 16 Turbopack or webpack output; apiFolder starts with app or pages, optionally under src; no schema folders, absolute paths, or backslash separators; autoDoc merge not checked.';

// The phases that rewrite .next (src/spec-source.ts doc comment), plus
// phases that do not, and no phase.
const PHASES = [
  undefined,
  'phase-production-build',
  'phase-production-compile',
  'phase-export',
  'phase-development-server',
  'phase-production-server',
] as const;
const BUILD_PHASES: ReadonlySet<string | undefined> = new Set([
  'phase-production-build',
  'phase-production-compile',
  'phase-export',
]);

// ---------- History grammar ----------

type Spelling = 'plain' | 'dot' | 'double' | 'trailing';
type History = {
  src: boolean;
  root: 'app' | 'pages';
  rest: string[];
  source: boolean;
  compiled: boolean;
  /** A decoy at .next/server/src/<folder>, only for a src/ apiFolder. */
  decoy: boolean;
  phase: (typeof PHASES)[number];
  /** How extractApiInfo gets the phase: the environment or its option. */
  phaseVia: 'env' | 'option';
  scan: boolean | undefined;
  /** How apiFolder is written: as is, with `./`, a doubled `/`, or a trailing `/`. */
  spelling: Spelling;
};

const historyArbitrary: fc.Arbitrary<History> = fc.record({
  src: fc.boolean(),
  root: fc.constantFrom('app' as const, 'pages' as const),
  // Inner `src` and `app` folders must stay in the compiled path.
  rest: fc.array(fc.constantFrom('api', 'v1', 'src', 'app'), { maxLength: 2 }),
  source: fc.boolean(),
  compiled: fc.boolean(),
  decoy: fc.boolean(),
  phase: fc.constantFrom(...PHASES),
  phaseVia: fc.constantFrom('env' as const, 'option' as const),
  scan: fc.constantFrom(undefined, true, false),
  spelling: fc.constantFrom(
    'plain' as const,
    'dot' as const,
    'double' as const,
    'trailing' as const
  ),
});

type Plan = {
  apiFolder: string;
  /** The folder under .next/server where next build writes the routes. */
  compiledFolder: string;
  src: boolean;
  source: boolean;
  compiled: boolean;
  decoy: boolean;
  phase: string | undefined;
  phaseVia: 'env' | 'option';
  scan: boolean | undefined;
};

/** Spellings that route-path already reads as the same folder. */
function spell(folder: string, spelling: Spelling): string {
  if (spelling === 'dot') {
    return `./${folder}`;
  }
  if (spelling === 'double') {
    return folder.includes('/') ? folder.replace('/', '//') : `${folder}//`;
  }
  return spelling === 'trailing' ? `${folder}/` : folder;
}

function resolve(history: History): Plan {
  const folder = [history.root, ...history.rest].join('/');
  return {
    apiFolder: spell(history.src ? `src/${folder}` : folder, history.spelling),
    compiledFolder: folder,
    src: history.src,
    source: history.source,
    compiled: history.compiled,
    // Without src/ the decoy folder would be the compiled folder itself.
    decoy: history.src && history.decoy,
    phase: history.phase,
    phaseVia: history.phaseVia,
    scan: history.scan,
  };
}

// ---------- Model ----------

type Expected = { gate: boolean; info: string[]; spec: string[] };

function model(plan: Plan): Expected {
  // The gate (README "Vercel"; AGENTS.md "API notes").
  const open = (phase: string | undefined) =>
    plan.compiled &&
    (plan.scan === true ||
      (plan.scan === undefined && !BUILD_PHASES.has(phase) && !plan.source));
  // createSwaggerSpec has no phase option; it reads NEXT_PHASE.
  const specPhase = plan.phaseVia === 'env' ? plan.phase : undefined;
  return {
    gate: open(plan.phase),
    info: [
      ...(plan.source ? ['from-source'] : []),
      ...(open(plan.phase) ? ['from-build'] : []),
    ].sort(),
    spec: [
      '/doc-public',
      ...(plan.source ? ['/doc-source'] : []),
      ...(open(specPhase) ? ['/doc-build'] : []),
    ].sort(),
  };
}

// ---------- Driver ----------

const routeSource = (origin: string) => `/**
 * @swagger
 * /doc-${origin}:
 *   get:
 *     description: ${origin}
 */
export async function GET() { return new Response(''); }
`;

const PUBLIC_FRAGMENT = `paths:
  /doc-public:
    get:
      description: public
`;

function writeRoute(directory: string, origin: string, file: string): void {
  mkdirSync(join(directory, `from-${origin}`), { recursive: true });
  writeFileSync(join(directory, `from-${origin}`, file), routeSource(origin));
}

function driver(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void
): void {
  const root = mkdtempSync(join(tmpdir(), 'nsd-scan-'));
  const processCwd = process.cwd;
  const nextPhase = process.env.NEXT_PHASE;
  try {
    if (plan.source) {
      writeRoute(join(root, plan.apiFolder), 'source', 'route.ts');
    }
    if (plan.compiled) {
      writeRoute(
        join(root, '.next/server', plan.compiledFolder),
        'build',
        'route.js'
      );
    }
    if (plan.decoy) {
      writeRoute(
        join(root, '.next/server/src', plan.compiledFolder),
        'decoy',
        'route.js'
      );
    }
    mkdirSync(join(root, 'public'));
    writeFileSync(join(root, 'public/docs.swagger.yaml'), PUBLIC_FRAGMENT);

    if (plan.phaseVia === 'env' && plan.phase !== undefined) {
      process.env.NEXT_PHASE = plan.phase;
    } else {
      delete process.env.NEXT_PHASE;
    }
    // Worker threads forbid process.chdir, so createSwaggerSpec reads a stub.
    process.cwd = () => root;
    const info = extractApiInfo(plan.apiFolder, root, {
      scanBuildOutput: plan.scan,
      ...(plan.phaseVia === 'option' ? { nextPhase: plan.phase } : {}),
    });
    // The gate itself, a public boolean, on the folders next build uses.
    observe(
      'gate',
      shouldScanBuildDirectory({
        sourceDirectory: join(root, plan.apiFolder),
        buildDirectory: join(root, '.next/server', plan.compiledFolder),
        scanBuildOutput: plan.scan,
        ...(plan.phaseVia === 'option' ? { nextPhase: plan.phase } : {}),
      })
    );
    observe('info', info.map(({ path }) => path.split('/').at(-1)).sort());
    const spec = createSwaggerSpec({
      apiFolder: plan.apiFolder,
      autoDoc: false,
      scanBuildOutput: plan.scan,
      definition: { openapi: '3.0.0', info: { title: 'scan', version: '1' } },
    });
    observe('spec', Object.keys(spec.paths ?? {}).sort());
  } catch (error) {
    observe('error', String(error));
  } finally {
    process.cwd = processCwd;
    if (nextPhase === undefined) {
      delete process.env.NEXT_PHASE;
    } else {
      process.env.NEXT_PHASE = nextPhase;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------- Checks ----------

const LAW_GATE = 'scan gate';
const LAW_LOCATION = 'compiled location';

/** The gate law judges folders without src/, the location law src/ folders. */
function scanCheck(law: string, src: boolean) {
  return (
    plan: Plan,
    observations: readonly Observation[],
    expected: Expected
  ): Verdict => {
    if (plan.src !== src) {
      return pass;
    }
    const value = (checkpoint: string) =>
      observations.find((observation) => observation.checkpoint === checkpoint)
        ?.value;
    return (
      differs(
        'folders read',
        law,
        {
          error: value('error'),
          gate: value('gate'),
          info: value('info'),
          spec: value('spec'),
        },
        { error: undefined, ...expected }
      ) ?? pass
    );
  };
}

// ---------- Reach ----------

const STATES = [
  'gate open: source missing',
  'gate open: scan true',
  'gate closed: build phase',
  'gate closed: scan false',
  'gate closed: source present',
  'no compiled folder',
  'phase via option',
  'src folder read compiled',
  'src folder with decoy',
  'pages root',
  'src folder spelled with ./',
  'src folder spelled with a doubled or trailing /',
] as const;

function reached(plan: Plan): string[] {
  const states: string[] = [];
  const buildPhase = BUILD_PHASES.has(plan.phase);
  if (!plan.compiled) {
    states.push('no compiled folder');
  } else if (plan.scan === true) {
    states.push('gate open: scan true');
  } else if (plan.scan === false) {
    states.push('gate closed: scan false');
  } else if (buildPhase) {
    states.push('gate closed: build phase');
  } else if (plan.source) {
    states.push('gate closed: source present');
  } else {
    states.push('gate open: source missing');
  }
  if (plan.phaseVia === 'option' && plan.phase !== undefined) {
    states.push('phase via option');
  }
  const open = model(plan).info.includes('from-build');
  if (plan.src && open) {
    states.push('src folder read compiled');
  }
  if (plan.decoy) {
    states.push('src folder with decoy');
  }
  if (plan.compiledFolder.startsWith('pages')) {
    states.push('pages root');
  }
  if (plan.src && open && plan.apiFolder.startsWith('./')) {
    states.push('src folder spelled with ./');
  }
  if (plan.src && open && /\/\/|\/$/.test(plan.apiFolder)) {
    states.push('src folder spelled with a doubled or trailing /');
  }
  return states;
}

// ---------- Constructed histories ----------

const base = (generated: History): History => ({
  ...generated,
  src: false,
  root: 'app',
  rest: ['api'],
  source: false,
  compiled: true,
  decoy: false,
  phase: undefined,
  phaseVia: 'env',
  scan: undefined,
  spelling: 'plain',
});

const constructed = [
  {
    name: 'source missing',
    enters: ['gate open: source missing'],
    build: (generated: History): History => base(generated),
  },
  {
    name: 'scan true during build',
    enters: ['gate open: scan true'],
    build: (generated: History): History => ({
      ...base(generated),
      source: true,
      phase: 'phase-production-build',
      scan: true,
    }),
  },
  {
    name: 'build phase, source missing',
    enters: ['gate closed: build phase'],
    build: (generated: History): History => ({
      ...base(generated),
      phase: 'phase-export',
    }),
  },
  {
    name: 'scan false, source missing',
    enters: ['gate closed: scan false'],
    build: (generated: History): History => ({
      ...base(generated),
      scan: false,
    }),
  },
  {
    name: 'source present',
    enters: ['gate closed: source present'],
    build: (generated: History): History => ({
      ...base(generated),
      source: true,
      phase: 'phase-development-server',
    }),
  },
  {
    name: 'no compiled folder',
    enters: ['no compiled folder'],
    build: (generated: History): History => ({
      ...base(generated),
      compiled: false,
      source: true,
    }),
  },
  {
    name: 'phase passed as option',
    enters: ['phase via option', 'gate closed: build phase'],
    build: (generated: History): History => ({
      ...base(generated),
      phase: 'phase-production-compile',
      phaseVia: 'option',
    }),
  },
  {
    name: 'src/app without source',
    enters: ['gate open: source missing', 'src folder read compiled'],
    build: (generated: History): History => ({ ...base(generated), src: true }),
  },
  {
    name: 'src/app with decoy',
    enters: ['src folder with decoy', 'no compiled folder'],
    build: (generated: History): History => ({
      ...base(generated),
      src: true,
      compiled: false,
      decoy: true,
    }),
  },
  {
    name: './src/app without source',
    enters: [
      'gate open: source missing',
      'src folder read compiled',
      'src folder spelled with ./',
    ],
    build: (generated: History): History => ({
      ...base(generated),
      src: true,
      spelling: 'dot',
    }),
  },
  {
    name: 'src//app with decoy, scan true',
    enters: [
      'gate open: scan true',
      'src folder read compiled',
      'src folder with decoy',
      'src folder spelled with a doubled or trailing /',
    ],
    build: (generated: History): History => ({
      ...base(generated),
      src: true,
      decoy: true,
      scan: true,
      spelling: 'double',
    }),
  },
  {
    name: 'src/pages scanned during build',
    enters: ['pages root', 'gate open: scan true', 'src folder read compiled'],
    build: (generated: History): History => ({
      ...base(generated),
      src: true,
      root: 'pages',
      rest: ['api', 'src'],
      source: true,
      phase: 'phase-production-build',
      scan: true,
    }),
  },
];

const histories = {
  arbitrary: historyArbitrary,
  states: STATES,
  runs: 50,
  fixedSeeds: [20261210],
  constructed,
};

// ---------- Properties: one law each ----------

const shared = { histories, resolve, model, reached, driver };

/** A calibration trace whose `checkpoint` observation is replaced by `value`. */
const replace =
  (checkpoint: string, value: string[]) =>
  (trace: readonly Observation[]): readonly Observation[] =>
    trace.map((observation) =>
      observation.checkpoint === checkpoint
        ? { ...observation, value }
        : observation
    );

oracleProperty({
  id: 'build-output-scan/scan-gate',
  law: {
    statement:
      'For every apiFolder that starts with app or pages, written as is, with a leading ./, or with a doubled or trailing /, every mix of source and compiled folders, every NEXT_PHASE, and every scanBuildOutput, extractApiInfo and createSwaggerSpec read the source folder when it exists, createSwaggerSpec reads public/*.swagger.yaml, and both read .next/server/<apiFolder> exactly when it exists and scanBuildOutput is true, or scanBuildOutput is unset, the phase is not phase-production-build, phase-production-compile, or phase-export, and the source folder is missing; shouldScanBuildDirectory returns true exactly then, else false.',
    authority: GATE_AUTHORITY,
    limits: LIMITS,
  },
  ...shared,
  check: scanCheck(LAW_GATE, false),
  owns: [
    'src/spec-source.ts#shouldScanBuildDirectory',
    'src/spec-source.ts#discoverSpecLocations',
    'src/auto-doc.ts#extractApiInfo',
  ],
  calibrations: [
    {
      name: 'compiled routes read during next export',
      law: LAW_GATE,
      history: { constructed: 'build phase, source missing' },
      corrupt: replace('info', ['from-build']),
    },
    {
      name: 'public fragment dropped',
      law: LAW_GATE,
      history: { constructed: 'source present' },
      corrupt: replace('spec', ['/doc-source']),
    },
  ],
});

oracleProperty({
  id: 'build-output-scan/compiled-location',
  law: {
    statement:
      'For every apiFolder src/<folder> where folder starts with app or pages, written as is, with a leading ./, or with a doubled or trailing /, the scan gate holds with the compiled folder .next/server/<folder>, and nothing under .next/server/src is read.',
    authority: LOCATION_AUTHORITY,
    limits: LIMITS,
  },
  ...shared,
  check: scanCheck(LAW_LOCATION, true),
  owns: [
    'src/spec-source.ts#shouldScanBuildDirectory',
    'src/spec-source.ts#discoverSpecLocations',
    'src/auto-doc.ts#extractApiInfo',
  ],
  calibrations: [
    {
      name: 'compiled routes read from .next/server/src',
      law: LAW_LOCATION,
      history: { constructed: 'src/app with decoy' },
      corrupt: replace('info', ['from-decoy']),
    },
    {
      name: './src/app compiled routes missed',
      law: LAW_LOCATION,
      history: { constructed: './src/app without source' },
      corrupt: replace('info', []),
    },
    {
      name: 'src/app compiled routes missed',
      law: LAW_LOCATION,
      history: { constructed: 'src/app without source' },
      corrupt: replace('spec', ['/doc-public']),
    },
  ],
});
