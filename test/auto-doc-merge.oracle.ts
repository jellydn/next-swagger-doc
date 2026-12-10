/*
This oracle owns the promise that `createSwaggerSpec({ autoDoc: true })` merges
manual `@swagger` paths with generated ones so that manual operations take
precedence and the result is one path per URL shape. It is checked on the
returned `paths`, and owns `src/merge-auto-doc.ts#mergeAutoDoc`.

```ts
// route app/api/users/[id] exports GET and POST; JSDoc documents /api/users/{userId}
spec.paths // → only '/api/users/{userId}': manual get, generated post renamed to userId
// manual get: { description: 'One user' }
spec.paths['/api/users/{userId}'].get // → that description, a default 200 response, and the userId path parameter
// manual path item declares parameter userId
spec.paths['/api/users/{userId}'].post.parameters // → [] (the path item declares it)
// JSDoc documents /api/users/{a}, then /api/users/{b}
spec.paths // → '/api/users/{a}' only
```

A manual `/api/users/{userId}` and a generated `/api/users/{id}` look like two
paths, but OpenAPI 3.0.3 says templated paths with the same hierarchy and
different parameter names "MUST NOT exist as they are identical". So which
name wins, and what happens to the generated POST? The manual name wins, and
the POST stays, renamed.

Three parts decide the answer. The shape: a path with every `{name}` replaced
by `{}`; paths with one shape are one path. The winner: the first manual path
of a shape, in the order swagger-jsdoc reads the JSDoc; a later manual path of
that shape is left out. The source of each method: the manual operation, the
manual operation with its missing required fields filled, or the generated
operation renamed to the winner's parameter names.

The laws. Template match: the spec has one path per shape, with the winner's
template when a manual path has that shape, else the generated one. Manual
fields win: every field a manual operation writes is in the spec as written,
and its own parameters come first. Required fields are filled: for an
exported method, a manual operation without `responses` gets the generated
default response, and each `{name}` that neither the operation nor the manual
path item declares gets a required string path parameter, after the manual
ones. Generated fills the rest: every exported method without a manual
operation has the generated operation, with one path parameter per `{name}`
of the winner's template, in order, except names that the manual path item
declares. Manual path-level fields are kept as written. No throw: the call
returns.

How the oracle knows. Histories build a real tree: route files at
`users`, `users/[id]`, and `users/[id]/posts/[postId]` that export a subset of
five methods, and one `app/api/docs.ts` whose single JSDoc block holds up to
three manual path items, written as JSON (YAML flow style). Each item picks a
shape, original or renamed parameters, path-level parameters and summary, and
per method an operation with or without `summary`, `responses`, and declared
parameters. A path-level list may hold a stray `null` entry, which a lone
`- ` in YAML gives. A manual-only `/api/health` may be added. The driver stubs
`process.cwd` (worker threads forbid `process.chdir`) and records `paths`.
The model works only from the plan.

Limits: the generated `summary` text is not promised, and a generated response
is checked as one `200` entry with a string description, not its text.
Manual paths in different JSDoc blocks or files, whose read order follows the
glob, are not generated. A trailing-slash manual path and a `$ref` path item
are not decided, so they are not generated. Parameters declared through
`$ref` are not generated. Only GET, POST, PUT, PATCH, and DELETE are used.

Decision by Huynh Duc Dung (GitHub jellydn), 2026-12-05: a manual path that
renames parameters, and generated operations that override manual path-level
parameters, are bugs; a manual operation gets its missing required fields
from the generated one; the first manual path of a shape wins.
*/
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  differs,
  type Observation,
  oracleProperty,
  pass,
  type Verdict,
} from '@tanstack/oracles';
import fc from 'fast-check';
import { createSwaggerSpec } from '../src/index';

const AUTHORITY =
  'README.md "Automatic App Router Documentation": "Manual operations take precedence over generated ones"; OpenAPI 3.0.3 Paths Object and Path Templating; decision by Huynh Duc Dung (GitHub jellydn), 2026-12-05';
const LIMITS =
  'Generated summary text and response text are not promised; manual paths come from one JSDoc block; no trailing-slash, $ref path item, or $ref parameter; five methods only.';

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
type Method = (typeof METHODS)[number];

// ---------- History grammar ----------

/** Route folders, their generated parameter names, and a renamed variant. */
const SHAPES = [
  { segments: ['users'], names: [], renamed: [] },
  { segments: ['users', '{}'], names: ['id'], renamed: ['userId'] },
  {
    segments: ['users', '{}', 'posts', '{}'],
    names: ['id', 'postId'],
    renamed: ['userId', 'pid'],
  },
] as const;

type ManualOp = { summary: boolean; responses: boolean; declares: boolean[] };
type ManualItem = {
  shape: number;
  renamed: boolean;
  pathDeclares: boolean[];
  pathSummary: boolean;
  /** A stray `- ` in the YAML list: a null path-level parameter entry. */
  strayEntry: boolean;
  ops: Record<Method, ManualOp | null>;
};
type History = {
  exports: (Method[] | null)[];
  manual: ManualItem[];
  health: boolean;
};

const twoFlags = fc.array(fc.boolean(), { minLength: 2, maxLength: 2 });
const manualOp: fc.Arbitrary<ManualOp> = fc.record({
  summary: fc.boolean(),
  responses: fc.boolean(),
  declares: twoFlags,
});
const opOrNull = fc.option(manualOp, { nil: null });
const manualItem: fc.Arbitrary<ManualItem> = fc.record({
  shape: fc.integer({ min: 0, max: SHAPES.length - 1 }),
  renamed: fc.boolean(),
  pathDeclares: twoFlags,
  pathSummary: fc.boolean(),
  strayEntry: fc.boolean(),
  ops: fc.record({
    get: opOrNull,
    post: opOrNull,
    put: opOrNull,
    patch: opOrNull,
    delete: opOrNull,
  }),
});
const historyArbitrary: fc.Arbitrary<History> = fc.record({
  exports: fc.array(
    fc.option(fc.subarray([...METHODS], { minLength: 1 }), { nil: null }),
    { minLength: SHAPES.length, maxLength: SHAPES.length }
  ),
  manual: fc.array(manualItem, { maxLength: 3 }),
  health: fc.boolean(),
});

// ---------- Plan ----------

type Json = Record<string, unknown>;
type PlannedItem = {
  shape: number;
  template: string;
  names: string[];
  pathDeclared: string[];
  item: Json;
  ops: Partial<Record<Method, { op: Json; declared: string[] }>>;
};
type Plan = {
  exports: (Method[] | null)[];
  manual: PlannedItem[];
  /** The manual paths object, in JSDoc order. */
  jsdoc: Json;
};

const templateOf = (shape: number, names: readonly string[]) => {
  let index = 0;
  return `/api/${SHAPES[shape].segments.map((s) => (s === '{}' ? `{${names[index++]}}` : s)).join('/')}`;
};
const pathParameter = (name: string, type: string) => ({
  in: 'path',
  name,
  required: true,
  schema: { type },
});

function resolve(history: History): Plan {
  const manual: PlannedItem[] = [];
  history.manual.forEach((entry, index) => {
    const names = [
      ...(entry.renamed
        ? SHAPES[entry.shape].renamed
        : SHAPES[entry.shape].names),
    ];
    const template = templateOf(entry.shape, names);
    // One JSON key per template: an exact repeat is the same path.
    if (manual.some((planned) => planned.template === template)) {
      return;
    }
    const pathDeclared = names.filter((_, i) => entry.pathDeclares[i]);
    const item: Json = {};
    if (pathDeclared.length > 0 || entry.strayEntry) {
      item.parameters = [
        ...pathDeclared.map((n) => pathParameter(n, 'integer')),
        ...(entry.strayEntry ? [null] : []),
      ];
    }
    if (entry.pathSummary) {
      item.summary = `path ${index}`;
    }
    const ops: PlannedItem['ops'] = {};
    for (const method of METHODS) {
      const spec = entry.ops[method];
      if (!spec) {
        continue;
      }
      const declared = names.filter((_, i) => spec.declares[i]);
      const op: Json = { description: `manual ${method} ${index}` };
      if (spec.summary) {
        op.summary = `summary ${method} ${index}`;
      }
      if (spec.responses) {
        op.responses = { 404: { description: 'not found' } };
      }
      if (declared.length > 0) {
        op.parameters = declared.map((n) => pathParameter(n, 'integer'));
      }
      item[method] = op;
      ops[method] = { op, declared };
    }
    manual.push({
      shape: entry.shape,
      template,
      names,
      pathDeclared,
      item,
      ops,
    });
  });
  const jsdoc: Json = Object.fromEntries(
    manual.map(({ template, item }) => [template, item])
  );
  if (history.health) {
    jsdoc['/api/health'] = { get: { description: 'health' } };
  }
  return { exports: [...history.exports], manual, jsdoc };
}

// ---------- Model ----------

type ExpectedOp =
  | {
      source: 'manual';
      written: Json;
      responses: unknown;
      parameters: unknown[];
    }
  | { source: 'generated'; parameters: unknown[] };
type ExpectedPath = { fields: Json; ops: Partial<Record<Method, ExpectedOp>> };
type Expected = Record<string, ExpectedPath>;

const shapeKey = (path: string) => path.replace(/\{[^}]*\}/g, '{}');

function model(plan: Plan): Expected {
  const expected: Expected = {};
  // The winner: the first manual path of each shape, in JSDoc order.
  const winners = new Map<number, PlannedItem>();
  for (const item of plan.manual) {
    if (!winners.has(item.shape)) {
      winners.set(item.shape, item);
    }
  }
  SHAPES.forEach((shape, index) => {
    const exported = plan.exports[index] ?? [];
    const winner = winners.get(index);
    if (!winner && exported.length === 0) {
      return;
    }
    const names = winner?.names ?? [...shape.names];
    const pathDeclared = winner?.pathDeclared ?? [];
    const path: ExpectedPath = {
      fields: Object.fromEntries(
        Object.entries(winner?.item ?? {}).filter(
          ([key]) => !(METHODS as readonly string[]).includes(key)
        )
      ),
      ops: {},
    };
    for (const method of METHODS) {
      const manual = winner?.ops[method];
      const isExported = exported.includes(method);
      if (manual) {
        const own = (manual.op.parameters as unknown[] | undefined) ?? [];
        const filled = isExported
          ? names
              .filter(
                (n) => !manual.declared.includes(n) && !pathDeclared.includes(n)
              )
              .map((n) => pathParameter(n, 'string'))
          : [];
        path.ops[method] = {
          source: 'manual',
          written: manual.op,
          // Any one 200 entry with a description: README's default response.
          responses:
            manual.op.responses ??
            (isExported ? { 200: { description: 'default' } } : undefined),
          parameters: [...own, ...filled],
        };
      } else if (isExported) {
        path.ops[method] = {
          source: 'generated',
          parameters: names
            .filter((n) => !pathDeclared.includes(n))
            .map((n) => pathParameter(n, 'string')),
        };
      }
    }
    expected[templateOf(index, names)] = path;
  });
  if (plan.jsdoc['/api/health']) {
    expected['/api/health'] = {
      fields: {},
      ops: {
        get: {
          source: 'manual',
          written: { description: 'health' },
          responses: undefined,
          parameters: [],
        },
      },
    };
  }
  return expected;
}

// ---------- Driver ----------

function driver(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void
): void {
  const root = mkdtempSync(join(tmpdir(), 'nsd-merge-'));
  const processCwd = process.cwd;
  try {
    plan.exports.forEach((methods, index) => {
      if (!methods) {
        return;
      }
      const directory = join(
        root,
        'app/api',
        ...templateOf(index, SHAPES[index].names)
          .slice('/api/'.length)
          .split('/')
          .map((s) => s.replace(/^\{(.+)\}$/, '[$1]'))
      );
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        join(directory, 'route.ts'),
        methods.map((m) => `export function ${m.toUpperCase()}() {}`).join('\n')
      );
    });
    mkdirSync(join(root, 'app/api'), { recursive: true });
    writeFileSync(
      join(root, 'app/api/docs.ts'),
      `/**\n * @swagger\n * ${JSON.stringify(plan.jsdoc)}\n */\nexport {};\n`
    );
    // Worker threads forbid process.chdir; createSwaggerSpec reads process.cwd().
    process.cwd = () => root;
    const spec = createSwaggerSpec({
      apiFolder: 'app/api',
      autoDoc: true,
      definition: { openapi: '3.0.0', info: { title: 'oracle', version: '1' } },
    });
    observe('paths', JSON.parse(JSON.stringify(spec.paths ?? {})));
  } catch (error) {
    observe('error', String(error));
  } finally {
    process.cwd = processCwd;
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------- Checks ----------

type Paths = Record<string, Record<string, Json>>;
const observed = (observations: readonly Observation[]): Paths =>
  (observations.find(({ checkpoint }) => checkpoint === 'paths')?.value ??
    {}) as Paths;

const LAW_TEMPLATE = 'template match';
const LAW_MANUAL = 'manual fields win';
const LAW_FILLED = 'required fields are filled';
const LAW_GENERATED = 'generated fills the rest';
const LAW_PATH_FIELDS = 'manual path-level fields are kept';
const LAW_NO_THROW = 'no throw';

/** Every expected operation; a missing one reads as an empty operation, so its law fails. */
function eachOp(paths: Paths, expected: Expected) {
  return Object.entries(expected).flatMap(([path, item]) =>
    Object.entries(item.ops).map(([method, op]) => ({
      path,
      method,
      op: op as ExpectedOp,
      actual: (paths[path]?.[method] ?? {}) as Json,
    }))
  );
}

/** One 200 entry with a string description: README's default successful response. */
const responsesShape = (responses: unknown) =>
  responses && typeof responses === 'object'
    ? Object.entries(responses).map(([code, value]) =>
        code === '200' &&
        typeof (value as { description?: unknown })?.description === 'string'
          ? 'default 200'
          : { [code]: value }
      )
    : responses;

function checkTemplate(
  _plan: Plan,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const actual = Object.keys(observed(observations));
  return (
    differs(
      'paths',
      LAW_TEMPLATE,
      actual.sort(),
      Object.keys(expected).sort()
    ) ??
    differs(
      'paths',
      LAW_TEMPLATE,
      actual.map(shapeKey).length,
      new Set(actual.map(shapeKey)).size,
      'two paths share one shape'
    ) ??
    pass
  );
}

function checkManual(
  _plan: Plan,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const rows = eachOp(observed(observations), expected).flatMap(
    ({ path, method, op, actual }) =>
      op.source === 'manual'
        ? Object.entries(op.written).map(([field, value]) => ({
            path,
            method,
            field,
            actual:
              field === 'parameters' && Array.isArray(actual.parameters)
                ? actual.parameters.slice(0, (value as unknown[]).length)
                : actual[field],
            written: value,
          }))
        : []
  );
  return (
    differs(
      'operations',
      LAW_MANUAL,
      rows.map(({ path, method, field, actual }) => [
        path,
        method,
        field,
        actual,
      ]),
      rows.map(({ path, method, field, written }) => [
        path,
        method,
        field,
        written,
      ])
    ) ?? pass
  );
}

function checkFilled(
  _plan: Plan,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const manual = eachOp(observed(observations), expected).filter(
    ({ op }) => op.source === 'manual'
  );
  return (
    differs(
      'operations',
      LAW_FILLED,
      manual.map(({ path, method, actual }) => ({
        path,
        method,
        responses: responsesShape(actual.responses),
        parameters: actual.parameters ?? [],
      })),
      manual.map(({ path, method, op }) => ({
        path,
        method,
        responses: responsesShape(
          op.source === 'manual' ? op.responses : undefined
        ),
        parameters: op.parameters,
      }))
    ) ?? pass
  );
}

function checkGenerated(
  _plan: Plan,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const generated = eachOp(observed(observations), expected).filter(
    ({ op }) => op.source === 'generated'
  );
  return (
    differs(
      'operations',
      LAW_GENERATED,
      generated.map(({ path, method, actual }) => ({
        path,
        method,
        parameters: actual.parameters,
        responses: responsesShape(actual.responses),
      })),
      generated.map(({ path, method, op }) => ({
        path,
        method,
        parameters: op.parameters,
        responses: ['default 200'],
      }))
    ) ?? pass
  );
}

function checkPathFields(
  _plan: Plan,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const paths = observed(observations);
  const shared = Object.keys(expected).filter((path) => path in paths);
  const fieldsOf = (item: Json) =>
    Object.fromEntries(
      Object.entries(item).filter(
        ([key]) => !(METHODS as readonly string[]).includes(key)
      )
    );
  const methodsOf = (item: object) =>
    Object.keys(item)
      .filter((key) => (METHODS as readonly string[]).includes(key))
      .sort();
  return (
    differs(
      'path items',
      LAW_PATH_FIELDS,
      Object.fromEntries(shared.map((p) => [p, fieldsOf(paths[p] ?? {})])),
      Object.fromEntries(shared.map((p) => [p, expected[p]?.fields ?? {}]))
    ) ??
    // An operation is a field of the path item too: none may be added.
    differs(
      'path items',
      LAW_PATH_FIELDS,
      Object.fromEntries(shared.map((p) => [p, methodsOf(paths[p] ?? {})])),
      Object.fromEntries(
        shared.map((p) => [p, methodsOf(expected[p]?.ops ?? {})])
      ),
      'the path item has an operation the model does not owe'
    ) ??
    pass
  );
}

function checkNoThrow(
  _plan: Plan,
  observations: readonly Observation[]
): Verdict {
  return (
    differs(
      'returns',
      LAW_NO_THROW,
      observations.map(({ checkpoint }) => checkpoint),
      ['paths']
    ) ?? pass
  );
}

// ---------- Reach ----------

const STATES = [
  'renamed manual path',
  'two manual paths share a shape',
  'manual op filled',
  'manual op for a method without handler',
  'path-level parameter shadows generated',
  'generated only',
  'manual only path',
  'stray parameter entry',
] as const;

function reached(plan: Plan, _trace: unknown, expected: Expected): string[] {
  const states = new Set<string>();
  const winners = plan.manual.filter(
    (item, i) => plan.manual.findIndex((m) => m.shape === item.shape) === i
  );
  for (const item of plan.manual) {
    if (!winners.includes(item)) {
      states.add('two manual paths share a shape');
    }
  }
  for (const item of winners) {
    const exported = plan.exports[item.shape] ?? [];
    if (exported.length === 0) {
      continue;
    }
    if ((item.item.parameters as unknown[] | undefined)?.includes(null)) {
      states.add('stray parameter entry');
    }
    if (item.names.join() !== SHAPES[item.shape].names.join()) {
      states.add('renamed manual path');
    }
    if (item.pathDeclared.length > 0 && exported.some((m) => !item.ops[m])) {
      states.add('path-level parameter shadows generated');
    }
    for (const method of METHODS) {
      const manual = item.ops[method];
      if (manual && !exported.includes(method)) {
        states.add('manual op for a method without handler');
      }
      if (
        manual &&
        exported.includes(method) &&
        (!manual.op.responses ||
          item.names.some(
            (n) =>
              !manual.declared.includes(n) && !item.pathDeclared.includes(n)
          ))
      ) {
        states.add('manual op filled');
      }
    }
  }
  if (
    Object.values(expected).some((path) =>
      Object.values(path.ops).every((op) => op?.source === 'generated')
    )
  ) {
    states.add('generated only');
  }
  if (plan.jsdoc['/api/health']) {
    states.add('manual only path');
  }
  return [...states];
}

// ---------- Constructed histories ----------

const noOps: ManualItem['ops'] = {
  get: null,
  post: null,
  put: null,
  patch: null,
  delete: null,
};
const bare: ManualOp = {
  summary: false,
  responses: false,
  declares: [false, false],
};
const item = (
  shape: number,
  renamed: boolean,
  ops: Partial<ManualItem['ops']>,
  pathDeclares = [false, false]
): ManualItem => ({
  shape,
  renamed,
  pathDeclares,
  pathSummary: false,
  strayEntry: false,
  ops: { ...noOps, ...ops },
});
const withExports = (generated: History, shape: number): History['exports'] =>
  generated.exports.map((methods, i) =>
    i === shape ? ['get', 'post'] : methods
  );

const constructed = [
  {
    name: 'renamed manual path',
    enters: ['renamed manual path', 'manual op filled'],
    build: (generated: History): History => ({
      ...generated,
      exports: withExports(generated, 1),
      manual: [item(1, true, { get: bare })],
    }),
  },
  {
    name: 'two manual paths share a shape',
    enters: ['two manual paths share a shape', 'renamed manual path'],
    build: (generated: History): History => ({
      ...generated,
      exports: withExports(generated, 2),
      manual: [
        item(2, true, { get: { ...bare, responses: true } }),
        item(2, false, { post: { ...bare, responses: true } }),
      ],
    }),
  },
  {
    name: 'path-level parameter',
    enters: ['path-level parameter shadows generated', 'manual op filled'],
    build: (generated: History): History => ({
      ...generated,
      exports: withExports(generated, 1),
      manual: [item(1, false, { get: bare }, [true, false])],
    }),
  },
  {
    name: 'manual op without handler',
    enters: ['manual op for a method without handler'],
    build: (generated: History): History => ({
      ...generated,
      exports: withExports(generated, 1),
      manual: [item(1, false, { put: bare })],
    }),
  },
  {
    name: 'generated only',
    enters: ['generated only'],
    build: (generated: History): History => ({
      ...generated,
      exports: withExports(generated, 0),
      manual: [],
    }),
  },
  {
    name: 'stray parameter entry',
    enters: ['stray parameter entry'],
    build: (generated: History): History => ({
      ...generated,
      exports: withExports(generated, 1),
      manual: [{ ...item(1, false, { get: bare }), strayEntry: true }],
    }),
  },
  {
    name: 'manual only path',
    enters: ['manual only path'],
    build: (generated: History): History => ({ ...generated, health: true }),
  },
];

const histories = {
  arbitrary: historyArbitrary,
  states: STATES,
  runs: 60,
  fixedSeeds: [20261205],
  constructed,
};

// ---------- Properties: one law each ----------

const shared = { histories, resolve, model, reached, driver };

/** A calibration trace whose paths observation is replaced. */
const editPaths =
  (edit: (paths: Paths) => Paths) =>
  (trace: readonly Observation[]): readonly Observation[] =>
    trace.map((o) =>
      o.checkpoint === 'paths' ? { ...o, value: edit(o.value as Paths) } : o
    );

oracleProperty({
  id: 'auto-doc-merge/template-match',
  law: {
    statement:
      'For every set of manual and generated paths, the spec has one path per shape ({name} replaced by {}): the template of the first manual path of that shape in JSDoc order, else the generated template.',
    authority: AUTHORITY,
    limits: LIMITS,
  },
  ...shared,
  check: checkTemplate,
  owns: ['src/merge-auto-doc.ts#mergeAutoDoc'],
  calibrations: [
    {
      name: 'generated path kept beside a renamed manual path',
      law: LAW_TEMPLATE,
      history: { constructed: 'renamed manual path' },
      corrupt: editPaths((paths) => ({ ...paths, '/api/users/{id}': {} })),
    },
  ],
});

oracleProperty({
  id: 'auto-doc-merge/manual-fields-win',
  law: {
    statement:
      'For every manual operation of a winning path, every field it writes is in the spec as written, and its own parameters come first.',
    authority: AUTHORITY,
    limits: LIMITS,
  },
  ...shared,
  check: checkManual,
  owns: ['src/merge-auto-doc.ts#mergeAutoDoc'],
  calibrations: [
    {
      name: 'manual description replaced',
      law: LAW_MANUAL,
      history: { constructed: 'renamed manual path' },
      corrupt: editPaths((paths) => ({
        ...paths,
        '/api/users/{userId}': {
          ...paths['/api/users/{userId}'],
          get: { ...paths['/api/users/{userId}']?.get, description: 'x' },
        },
      })),
    },
  ],
});

oracleProperty({
  id: 'auto-doc-merge/required-fields-filled',
  law: {
    statement:
      'For every manual operation of an exported method, a missing responses becomes the generated default response, and each {name} that neither the operation nor the manual path item declares gets a required string path parameter after the manual ones; a method without a handler is not filled.',
    authority: AUTHORITY,
    limits: LIMITS,
  },
  ...shared,
  check: checkFilled,
  owns: ['src/merge-auto-doc.ts#mergeAutoDoc'],
  calibrations: [
    {
      name: 'manual op left without responses',
      law: LAW_FILLED,
      history: { constructed: 'renamed manual path' },
      corrupt: editPaths((paths) => ({
        ...paths,
        '/api/users/{userId}': {
          ...paths['/api/users/{userId}'],
          get: { description: 'manual get 0' },
        },
      })),
    },
  ],
});

oracleProperty({
  id: 'auto-doc-merge/generated-fills-the-rest',
  law: {
    statement:
      "For every exported method without a manual operation, the spec has the generated operation: one required string path parameter per {name} of the winner's template, in order, except names the manual path item declares, and the default 200 response.",
    authority: AUTHORITY,
    limits: LIMITS,
  },
  ...shared,
  check: checkGenerated,
  owns: ['src/merge-auto-doc.ts#mergeAutoDoc'],
  calibrations: [
    {
      name: 'generated post missing from its path',
      law: LAW_GENERATED,
      history: { constructed: 'renamed manual path' },
      corrupt: editPaths((paths) => {
        const { post: _, ...rest } = paths['/api/users/{userId}'] ?? {};
        return { ...paths, '/api/users/{userId}': rest };
      }),
    },
    {
      name: 'generated post keeps the generated name',
      law: LAW_GENERATED,
      history: { constructed: 'renamed manual path' },
      corrupt: editPaths((paths) => ({
        ...paths,
        '/api/users/{userId}': {
          ...paths['/api/users/{userId}'],
          post: {
            parameters: [pathParameter('id', 'string')],
            responses: { 200: { description: 'ok' } },
          },
        },
      })),
    },
  ],
});

oracleProperty({
  id: 'auto-doc-merge/path-level-fields-kept',
  law: {
    statement:
      'For every winning manual path, its path-level fields (parameters, summary) are in the spec as written, and no field is added.',
    authority: AUTHORITY,
    limits: LIMITS,
  },
  ...shared,
  check: checkPathFields,
  owns: ['src/merge-auto-doc.ts#mergeAutoDoc'],
  calibrations: [
    {
      name: 'operation added to a path item',
      law: LAW_PATH_FIELDS,
      history: { constructed: 'renamed manual path' },
      corrupt: editPaths((paths) => ({
        ...paths,
        '/api/users/{userId}': {
          ...paths['/api/users/{userId}'],
          put: { responses: { 200: { description: 'ok' } } },
        },
      })),
    },
    {
      name: 'path-level parameters dropped',
      law: LAW_PATH_FIELDS,
      history: { constructed: 'path-level parameter' },
      corrupt: editPaths((paths) => ({
        ...paths,
        '/api/users/{id}': { get: {} },
      })),
    },
  ],
});

oracleProperty({
  id: 'auto-doc-merge/no-throw',
  law: {
    statement:
      'For every set of manual and generated paths, createSwaggerSpec returns without throwing.',
    authority: AUTHORITY,
    limits: LIMITS,
  },
  ...shared,
  check: checkNoThrow,
  owns: ['src/merge-auto-doc.ts#mergeAutoDoc'],
  calibrations: [
    {
      name: 'merge throws',
      law: LAW_NO_THROW,
      history: { constructed: 'manual only path' },
      corrupt: () => [{ checkpoint: 'error', value: 'TypeError' }],
    },
  ],
});
