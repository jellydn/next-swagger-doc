/*
This oracle owns autoDoc's promise that every App Router route handler under
`apiFolder` appears in the spec at its Next.js URL, with one operation per
exported HTTP handler and one path parameter per dynamic segment. It is
checked on `generateAutoDoc(extractApiInfo(apiFolder, cwd))`, which is what
`createSwaggerSpec({ autoDoc: true })` merges, and owns both functions.

```ts
// app/api/(admin)/users/[id]/route.ts exports GET and DELETE
spec.paths // → '/api/users/{id}': { get, delete }, each with path parameter 'id'
// app/api/docs/[[...slug]]/route.ts exports GET
spec.paths // → '/api/docs' and '/api/docs/{slug}'
// app/api/_lib/x/route.ts exports GET
spec.paths // → no path: `_lib` is a private folder
extractApiInfo('apps/web/app/api', cwd) // → paths under '/api'
// app/api/bad/route.ts holds `export function GET( {`
spec.paths // → no path from it, and one console.warn naming the file
```

`app/api/(admin)/users` is `/api/users`, so what is `apiFolder: 'app/api/app'`
with a `x/route.ts` inside it? It is `/api/app/x`: only the leading `app` folder
(optionally under `src`) is the router root, and every later `app` or `pages`
folder is an ordinary URL segment. But `apps/web/app/api/app` gives `/x`: an
`apiFolder` that does not start with the router root falls back to its last
`app` or `pages` folder.

Four parts decide the answer. The router root: the leading `app` or `pages`
folder of `apiFolder` after an optional `src`; failing that, its last `app` or
`pages` folder; failing that, the base path is its last folder name. The
segment rules come from the Next.js project-structure docs: `(group)` and
`@slot` folders leave no segment, `[x]` and `[...x]` become `{x}`, and an
optional catch-all `[[...x]]` serves both the URL without it and the URL with
`{x}`. Privacy: a `_folder` after the router root opts itself and every folder
under it out of routing. The parse: a route file whose source es-module-lexer
rejects exports nothing.

The laws. Path translation: for every route file under an `apiFolder` that
starts with the router root, that no private folder contains, and that
exports a handler, the spec has exactly the Next.js URLs of that file (README
"Automatic App Router Documentation"; Next.js docs, Project structure). Router
root fallback: the same holds for an `apiFolder` that does not start with
`app` or `pages` (after an optional `src`), with the fallback root. Private
folders: for every route file in or under a `_folder` after the root, the spec
has no path. Methods: for every path, the operations are exactly the HTTP
methods (GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS) exported by the
`route.js|ts|jsx|tsx` files that map to it, in lowercase; other files and a
lowercase `get` export contribute nothing. Path parameters: every operation
lists one required string `in: path` parameter for each `{name}` in its path,
in path order. No throw: for every tree, including a missing `apiFolder` and
route files that do not parse, the call returns. Parse failure: every route
file whose source es-module-lexer rejects, private or not, adds no methods and
gets exactly one `console.warn` whose message contains its path; no other
warning is printed.

How the oracle knows. The model reads only the plan's folder segments,
exported names, and parse flags, and never parses a path string that
production made. The histories build real trees in a temporary directory: an
`apiFolder` with an optional `src`, an optional prefix such as `apps/web`, an
optional `app` root, and inner folders named `api`, `app`, `pages`, groups,
slots, or private folders; then up to four files. Route segments mix static
names, dynamic segments, groups, slots, private folders, and a catch-all tail,
with handlers exported as functions, constants, or `export { h as GET }`, or
with one of four sources that the lexer rejects. Duplicate parameter names are
renamed in `resolve`, because Next.js rejects them. The driver records the
generated paths object and every `console.warn` message. The path checks
ignore private leaks, and the private check ignores everything else, so each
failure names one law.

Limits: intercepting folders (`(.)x`, `(..)x`, `(...)x`) and `%5F` folders
are not generated, because what URL their route handlers have is not decided.
An `apiFolder` written with a leading `./`, a doubled `/`, or a trailing
`/` names the same folder and gives the same paths. `route.mts`, `route.mjs`, and the other extensions that `isRouteFile` accepts
outside Next.js's default `pageExtensions` are not generated, for the same
reason. `apiFolder` is relative and uses `/`; Pages Router roots, absolute
paths, and backslashes are not covered. A source with a syntax error that
es-module-lexer accepts, such as `export const GET = 1 +;`, still documents
its exports: only the four rejected forms above are generated. Compiled
`.next/server` routes are the scan gate's contract, not this one. The default
`cwd` is read through a stubbed `process.cwd`, because worker threads forbid
`process.chdir`. The order of paths, the `summary`, and the
default `responses` of an operation are not promised, so they are not checked.
Two route files that map to the same URL are generated, although `next build`
rejects some of them; the methods law states the union that the README's
"Manual operations take precedence" merge relies on.

Decision by Huynh Duc Dung (GitHub jellydn), 2026-12-05: laws 1 to 5 are
adopted, and a private `_folder` route or an inner `app`/`pages` folder in an
`apiFolder` that starts with the router root that changes the URL is a bug.
Decision by Huynh Duc Dung (GitHub jellydn), 2026-12-05: the router root
fallback stays as it is, and a route file that es-module-lexer rejects is
skipped with a warning.
Decision by Huynh Duc Dung (GitHub jellydn), 2026-12-10: a leading `./` and
doubled or trailing separators in `apiFolder` do not change the router root.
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
import { extractApiInfo, generateAutoDoc } from '../src/index';

const AUTHORITY =
  'README.md "Automatic App Router Documentation" (lines 153-157); Next.js docs, Project structure: Dynamic routes, Route groups and private folders, Parallel and Intercepted Routes; decision by Huynh Duc Dung (GitHub jellydn), 2026-12-05 and 2026-12-10';
const LIMITS =
  'No intercepting or %5F folders, no route.mts/.mjs files, relative "/" apiFolder only (a leading ./, doubled and trailing / are generated), only four lexer-rejected sources, no compiled .next routes; path order, summary, and responses are not promised.';
const FALLBACK_AUTHORITY =
  'Decision by Huynh Duc Dung (GitHub jellydn), 2026-12-05: the router root fallback in src/route-path.ts stays as it is; decision 2026-12-10: a leading ./ and doubled or trailing / do not change the router root';
const PARSE_AUTHORITY =
  'Decision by Huynh Duc Dung (GitHub jellydn), 2026-12-05: a route file that es-module-lexer rejects is skipped with a warning (src/route-parser.ts comment and console.warn)';

// Next.js route handler methods (Next.js docs, Route Handlers: Supported HTTP Methods).
const METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
] as const;
type Method = (typeof METHODS)[number];

// ---------- History grammar ----------

type RouteHistory = {
  segments: string[];
  tail: string;
  file: string;
  exports: Record<Method, boolean>;
  form: 'function' | 'const' | 'alias';
  /** Index into LEXER_REJECTED, or negative for a module that parses. */
  broken: number;
};
type History = {
  src: boolean;
  /** Folders before the router root, as in a monorepo `apps/web`. */
  prefix: string[];
  appRoot: boolean;
  apiInner: string[];
  trailingSlash: boolean;
  /** Write apiFolder with a leading `./`. */
  leadingDot: boolean;
  /** Write the first separator of apiFolder as `//`. */
  doubledSlash: boolean;
  folderExists: boolean;
  /** Call extractApiInfo without cwd, so it reads process.cwd(). */
  defaultCwd: boolean;
  routes: RouteHistory[];
};

const ROUTE_FILES = ['route.ts', 'route.js', 'route.tsx', 'route.jsx'];
const OTHER_FILES = ['page.tsx', 'route.test.ts', 'route.d.ts', 'helper.ts'];
// Sources that es-module-lexer rejects (probe4: each one is skipped with a warning).
const LEXER_REJECTED = [
  'export function GET( {',
  'export const GET = `',
  'import x from;',
  'export function GET(){} }}}',
];

const routeArbitrary: fc.Arbitrary<RouteHistory> = fc.record({
  segments: fc.array(
    fc.constantFrom(
      'users',
      'v1',
      'api',
      'app',
      'pages',
      '[id]',
      '[slug]',
      '(admin)',
      '@modal',
      '_lib'
    ),
    { maxLength: 3 }
  ),
  // Next.js allows a catch-all only as the last segment.
  tail: fc.constantFrom('', '[...rest]', '[...id]', '[[...slug]]'),
  file: fc.constantFrom(...ROUTE_FILES, ...OTHER_FILES),
  exports: fc.record({
    GET: fc.boolean(),
    POST: fc.boolean(),
    PUT: fc.boolean(),
    PATCH: fc.boolean(),
    DELETE: fc.boolean(),
    HEAD: fc.boolean(),
    OPTIONS: fc.boolean(),
  }),
  form: fc.constantFrom(
    'function' as const,
    'const' as const,
    'alias' as const
  ),
  // About one route file in three does not parse.
  broken: fc.integer({ min: -8, max: LEXER_REJECTED.length - 1 }),
});

const historyArbitrary: fc.Arbitrary<History> = fc.record({
  src: fc.boolean(),
  prefix: fc.array(fc.constantFrom('apps', 'web', 'lib', '_shared'), {
    maxLength: 2,
  }),
  appRoot: fc.boolean(),
  // Folders between the router root `app` and the routes.
  apiInner: fc.array(
    fc.constantFrom('api', 'app', 'pages', 'v1', '(admin)', '@modal', '_x'),
    { maxLength: 2 }
  ),
  trailingSlash: fc.boolean(),
  leadingDot: fc.boolean(),
  doubledSlash: fc.boolean(),
  folderExists: fc.boolean(),
  defaultCwd: fc.boolean(),
  routes: fc.array(routeArbitrary, { maxLength: 4 }),
});

type PlannedFile = {
  directory: string[];
  name: string;
  isRouteFile: boolean;
  parses: boolean;
  methods: Method[];
  source: string;
};
type Plan = {
  apiFolder: string;
  /** The folders of apiFolder, without a trailing slash. */
  apiSegments: string[];
  defaultCwd: boolean;
  folderExists: boolean;
  files: PlannedFile[];
};

function moduleSource(methods: Method[], form: RouteHistory['form']): string {
  const lines = [
    // Not handlers: a comment, a string, and a lowercase export.
    '/* export function PATCH() {} */',
    "const note = 'export function PUT() {}';",
    'export function get() { return note; }',
  ];
  for (const method of methods) {
    if (form === 'function') {
      lines.push(
        `export async function ${method}() { return new Response(''); }`
      );
    } else if (form === 'const') {
      lines.push(`export const ${method} = () => new Response('');`);
    } else {
      lines.push(`const handle${method} = () => new Response('');`);
      lines.push(`export { handle${method} as ${method} };`);
    }
  }
  return lines.join('\n');
}

/** Renames a repeated parameter name, which Next.js rejects in one route. */
function uniqueParameters(segments: string[]): string[] {
  const seen = new Set<string>();
  return segments.map((segment, index) => {
    const match = /^(\[\[?(?:\.\.\.)?)(.+?)(\]\]?)$/.exec(segment);
    if (!match) {
      return segment;
    }
    const [, open, name, close] = match;
    const unique = seen.has(name) ? `${name}${index}` : name;
    seen.add(unique);
    return `${open}${unique}${close}`;
  });
}

function resolve(history: History): Plan {
  const files = new Map<string, PlannedFile>();
  for (const route of history.routes) {
    const directory = uniqueParameters([
      ...route.segments,
      ...(route.tail ? [route.tail] : []),
    ]);
    const methods = METHODS.filter((method) => route.exports[method]);
    // One file per path on disk: a later route with the same file replaces it.
    files.set([...directory, route.file].join('/'), {
      directory,
      name: route.file,
      isRouteFile: ROUTE_FILES.includes(route.file),
      parses: route.broken < 0,
      methods,
      source: LEXER_REJECTED[route.broken] ?? moduleSource(methods, route.form),
    });
  }
  const written = [
    ...(history.src ? ['src'] : []),
    ...history.prefix,
    ...(history.appRoot ? ['app'] : []),
    ...history.apiInner,
  ];
  const apiSegments = written.length > 0 ? written : ['api'];
  return {
    // Every spelling names the same folder (decision by jellydn, 2026-12-10).
    apiFolder: `${history.leadingDot ? './' : ''}${apiSegments.join(history.doubledSlash ? '//' : '/')}${history.trailingSlash ? '/' : ''}`,
    apiSegments,
    defaultCwd: history.defaultCwd,
    folderExists: history.folderExists,
    files: [...files.values()],
  };
}

// ---------- Model ----------

/** The Next.js URLs of the segments below the router root, ignoring privacy. */
function nextUrls(segments: string[]): string[] {
  const kept = segments.filter(
    (segment) => !/^\(.*\)$/.test(segment) && !segment.startsWith('@')
  );
  const toPath = (parts: string[]) =>
    `/${parts.map((part) => part.replace(/^\[{1,2}(?:\.\.\.)?(.+?)\]{1,2}$/, '{$1}')).join('/')}`;
  const last = kept.at(-1);
  if (last?.startsWith('[[...')) {
    return [toPath(kept.slice(0, -1)), toPath(kept)];
  }
  return [toPath(kept)];
}

/**
 * The folders of apiFolder after its router root. The leading `app` or
 * `pages` (after an optional `src`) is the root (Next.js top-level folders);
 * otherwise the last `app` or `pages`; otherwise the last folder name is the
 * base path (decision by jellydn, 2026-12-05: keep the fallback as it is).
 */
function routerRoot(apiSegments: string[]): {
  tail: string[];
  fallback: boolean;
} {
  const isRoot = (segment: string | undefined) =>
    segment === 'app' || segment === 'pages';
  const leading = apiSegments[0] === 'src' ? 1 : 0;
  if (isRoot(apiSegments[leading])) {
    return { tail: apiSegments.slice(leading + 1), fallback: false };
  }
  const last = apiSegments.findLastIndex(isRoot);
  return {
    tail: last === -1 ? apiSegments.slice(-1) : apiSegments.slice(last + 1),
    fallback: true,
  };
}

type Expected = {
  /** Whether apiFolder takes the router root fallback. */
  fallback: boolean;
  /** Path → sorted lowercase methods, for routable files with a handler. */
  routable: Record<string, string[]>;
  /** The URLs that route files in private folders would have. */
  privateOnly: string[];
  /** The apiFolder-relative paths of route files that do not parse. */
  warnings: string[];
};

function model(plan: Plan): Expected {
  const routable = new Map<string, Set<string>>();
  const privateUrls = new Set<string>();
  const warnings: string[] = [];
  const { tail, fallback } = routerRoot(plan.apiSegments);
  if (plan.folderExists) {
    for (const file of plan.files) {
      if (!file.isRouteFile) {
        continue;
      }
      if (!file.parses) {
        warnings.push(
          [...plan.apiSegments, ...file.directory, file.name].join('/')
        );
        continue;
      }
      if (file.methods.length === 0) {
        continue;
      }
      const segments = [...tail, ...file.directory];
      const urls = nextUrls(segments);
      if (segments.some((segment) => segment.startsWith('_'))) {
        for (const url of urls) {
          privateUrls.add(url);
        }
        continue;
      }
      for (const url of urls) {
        const methods = routable.get(url) ?? new Set<string>();
        for (const method of file.methods) {
          methods.add(method.toLowerCase());
        }
        routable.set(url, methods);
      }
    }
  }
  return {
    fallback,
    warnings: warnings.sort(),
    routable: Object.fromEntries(
      [...routable].map(([url, methods]) => [url, [...methods].sort()])
    ),
    privateOnly: [...privateUrls].filter((url) => !routable.has(url)).sort(),
  };
}

// ---------- Driver ----------

type Operation = { parameters?: unknown };
type Paths = Record<string, Record<string, Operation>>;

function driver(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void
): void {
  const root = mkdtempSync(join(tmpdir(), 'nsd-oracle-'));
  const warnings: string[] = [];
  const consoleWarn = console.warn;
  const processCwd = process.cwd;
  console.warn = (message: unknown) => {
    warnings.push(String(message).split(root).join('<root>'));
  };
  try {
    if (plan.folderExists) {
      const apiDirectory = join(root, plan.apiFolder);
      mkdirSync(apiDirectory, { recursive: true });
      for (const file of plan.files) {
        const directory = join(apiDirectory, ...file.directory);
        mkdirSync(directory, { recursive: true });
        writeFileSync(join(directory, file.name), file.source);
      }
    }
    // Worker threads forbid process.chdir, so the default cwd reads a stub.
    process.cwd = () => root;
    const paths = generateAutoDoc(
      plan.defaultCwd
        ? extractApiInfo(plan.apiFolder)
        : extractApiInfo(plan.apiFolder, root)
    );
    observe('paths', JSON.parse(JSON.stringify(paths)));
  } catch (error) {
    observe('error', String(error));
  } finally {
    console.warn = consoleWarn;
    process.cwd = processCwd;
    rmSync(root, { recursive: true, force: true });
  }
  observe('warnings', warnings);
}

// ---------- Checks ----------

function observedPaths(observations: readonly Observation[]): Paths {
  const found = observations.find(({ checkpoint }) => checkpoint === 'paths');
  return (found?.value ?? {}) as Paths;
}

const LAW_PATHS = 'path translation';
const LAW_FALLBACK = 'router root fallback';
const LAW_PARSE = 'parse failure';
const LAW_PRIVATE = 'private folders';
const LAW_METHODS = 'methods';
const LAW_PARAMETERS = 'path parameters';
const LAW_NO_THROW = 'no throw';

/** Path translation judges a leading router root; the fallback law the rest. */
function pathCheck(law: string, fallback: boolean) {
  return (
    _plan: Plan,
    observations: readonly Observation[],
    expected: Expected
  ): Verdict => {
    if (expected.fallback !== fallback) {
      return pass;
    }
    const privateOnly = new Set(expected.privateOnly);
    const actual = Object.keys(observedPaths(observations))
      .filter((path) => !privateOnly.has(path))
      .sort();
    return (
      differs('paths', law, actual, Object.keys(expected.routable).sort()) ??
      pass
    );
  };
}

/** Each warning names exactly one route file that does not parse. */
function checkParse(
  _plan: Plan,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const found = observations.find(
    ({ checkpoint }) => checkpoint === 'warnings'
  );
  const messages = (found?.value ?? []) as string[];
  const named = messages
    .map((message) => {
      const file = expected.warnings.find((path) =>
        new RegExp(
          `<root>/${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.])`
        ).test(message)
      );
      return file ?? `unexpected warning: ${message}`;
    })
    .sort();
  return differs('warnings', LAW_PARSE, named, expected.warnings) ?? pass;
}

function checkPrivate(
  _plan: Plan,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const leaked = Object.keys(observedPaths(observations))
    .filter((path) => expected.privateOnly.includes(path))
    .sort();
  return differs('paths', LAW_PRIVATE, leaked, []) ?? pass;
}

function checkMethods(
  _plan: Plan,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const paths = observedPaths(observations);
  const shared = Object.keys(paths).filter((path) => path in expected.routable);
  return (
    differs(
      'methods',
      LAW_METHODS,
      Object.fromEntries(
        shared.map((path) => [path, Object.keys(paths[path] ?? {}).sort()])
      ),
      Object.fromEntries(shared.map((path) => [path, expected.routable[path]]))
    ) ?? pass
  );
}

/** One required string path parameter per `{name}`, read from the path itself. */
function parametersOf(path: string) {
  return [...path.matchAll(/\{([^{}]+)\}/g)].map(([, name]) => ({
    name,
    in: 'path',
    required: true,
    schema: { type: 'string' },
  }));
}

function checkParameters(
  _plan: Plan,
  observations: readonly Observation[]
): Verdict {
  const paths = observedPaths(observations);
  const operations = Object.entries(paths).flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, operation]) => ({
      path,
      method,
      operation,
    }))
  );
  return (
    differs(
      'parameters',
      LAW_PARAMETERS,
      operations.map(({ path, method, operation }) => ({
        path,
        method,
        parameters: operation.parameters,
      })),
      operations.map(({ path, method }) => ({
        path,
        method,
        parameters: parametersOf(path),
      }))
    ) ?? pass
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
      ['paths', 'warnings']
    ) ?? pass
  );
}

// ---------- Reach ----------

const STATES = [
  'private route',
  'private apiFolder',
  'app or pages inside apiFolder',
  'fallback root',
  'inner app under fallback',
  'no root folder',
  'optional catch-all',
  'group or slot',
  'shared url',
  'non-route file',
  'route without handlers',
  'broken route',
  'broken private route',
  'missing apiFolder',
  'default cwd',
  'dotted root with inner app',
] as const;

function reached(plan: Plan): string[] {
  if (!plan.folderExists) {
    return ['missing apiFolder'];
  }
  const { tail, fallback } = routerRoot(plan.apiSegments);
  const isPrivate = (segment: string) => segment.startsWith('_');
  const isRoot = (segment: string) => segment === 'app' || segment === 'pages';
  const states: string[] = [];
  const handlerRoutes = plan.files.filter(
    (file) => file.isRouteFile && file.parses && file.methods.length > 0
  );
  const hasRoutes = handlerRoutes.length > 0;
  if (hasRoutes && tail.some(isPrivate)) {
    states.push('private apiFolder');
  } else if (handlerRoutes.some((file) => file.directory.some(isPrivate))) {
    states.push('private route');
  }
  const roots = plan.apiSegments.filter(isRoot).length;
  if (hasRoutes && !fallback && tail.some(isRoot)) {
    states.push('app or pages inside apiFolder');
  }
  if (hasRoutes && fallback && roots > 0) {
    states.push('fallback root');
  }
  if (hasRoutes && fallback && roots > 1) {
    states.push('inner app under fallback');
  }
  if (hasRoutes && fallback && roots === 0) {
    states.push('no root folder');
  }
  if (
    handlerRoutes.some((file) => file.directory.at(-1)?.startsWith('[[...'))
  ) {
    states.push('optional catch-all');
  }
  if (
    handlerRoutes.some((file) =>
      [...tail, ...file.directory].some(
        (segment) => segment.startsWith('(') || segment.startsWith('@')
      )
    )
  ) {
    states.push('group or slot');
  }
  const urlCounts = new Map<string, number>();
  for (const file of handlerRoutes) {
    if ([...tail, ...file.directory].some(isPrivate)) {
      continue;
    }
    for (const url of nextUrls([...tail, ...file.directory])) {
      urlCounts.set(url, (urlCounts.get(url) ?? 0) + 1);
    }
  }
  if ([...urlCounts.values()].some((count) => count > 1)) {
    states.push('shared url');
  }
  if (plan.files.some((file) => !file.isRouteFile && file.methods.length > 0)) {
    states.push('non-route file');
  }
  if (
    plan.files.some(
      (file) => file.isRouteFile && file.parses && file.methods.length === 0
    )
  ) {
    states.push('route without handlers');
  }
  const broken = plan.files.filter((file) => file.isRouteFile && !file.parses);
  if (broken.some((file) => ![...tail, ...file.directory].some(isPrivate))) {
    states.push('broken route');
  }
  if (broken.some((file) => [...tail, ...file.directory].some(isPrivate))) {
    states.push('broken private route');
  }
  if (plan.defaultCwd && hasRoutes) {
    states.push('default cwd');
  }
  if (
    hasRoutes &&
    !fallback &&
    plan.apiFolder.startsWith('./') &&
    tail.some(isRoot)
  ) {
    states.push('dotted root with inner app');
  }
  return states;
}

// ---------- Constructed histories ----------

const allMethods = (value: boolean): RouteHistory['exports'] => ({
  GET: value,
  POST: value,
  PUT: value,
  PATCH: value,
  DELETE: value,
  HEAD: value,
  OPTIONS: value,
});
const onlyGet: RouteHistory['exports'] = { ...allMethods(false), GET: true };

const route = (
  segments: string[],
  tail = '',
  file = 'route.ts',
  exports: RouteHistory['exports'] = onlyGet
): RouteHistory => ({
  segments,
  tail,
  file,
  exports,
  form: 'function',
  broken: -1,
});

const open = (generated: History): History => ({
  ...generated,
  folderExists: true,
  prefix: [],
  appRoot: true,
  apiInner: generated.apiInner.filter(
    (segment: string) =>
      !segment.startsWith('_') && segment !== 'app' && segment !== 'pages'
  ),
  routes: generated.routes.slice(0, 3),
});

const constructed = [
  {
    name: 'private route',
    enters: ['private route'],
    build: (generated: History): History => {
      const base = open(generated);
      return { ...base, routes: [route(['_lib', 'users']), ...base.routes] };
    },
  },
  {
    name: 'private apiFolder',
    enters: ['private apiFolder'],
    build: (generated: History): History => ({
      ...open(generated),
      apiInner: ['_x', 'api'],
      routes: [route(['users'])],
    }),
  },
  {
    name: 'app inside apiFolder',
    enters: ['app or pages inside apiFolder'],
    build: (generated: History): History => ({
      ...open(generated),
      apiInner: ['api', 'app'],
      routes: [route(['users'])],
    }),
  },
  {
    name: 'pages inside apiFolder',
    enters: ['app or pages inside apiFolder'],
    build: (generated: History): History => ({
      ...open(generated),
      apiInner: ['pages', 'api'],
      routes: [route(['users'])],
    }),
  },
  {
    name: 'optional catch-all',
    enters: ['optional catch-all'],
    build: (generated: History): History => {
      const base = open(generated);
      return {
        ...base,
        routes: [route(['users'], '[[...slug]]'), ...base.routes],
      };
    },
  },
  {
    name: 'group and slot',
    enters: ['group or slot', 'shared url'],
    build: (generated: History): History => ({
      ...open(generated),
      routes: [
        route(['(admin)', 'users']),
        route(['@modal', 'users'], '', 'route.js', {
          ...allMethods(false),
          POST: true,
        }),
      ],
    }),
  },
  {
    name: 'non-route file',
    enters: ['non-route file'],
    build: (generated: History): History => {
      const base = open(generated);
      return {
        ...base,
        routes: [route(['users'], '', 'route.test.ts'), ...base.routes],
      };
    },
  },
  {
    name: 'route without handlers',
    enters: ['route without handlers'],
    build: (generated: History): History => {
      const base = open(generated);
      return {
        ...base,
        routes: [
          route(['v1'], '', 'route.ts', allMethods(false)),
          ...base.routes,
        ],
      };
    },
  },
  {
    name: 'fallback root',
    enters: ['fallback root'],
    build: (generated: History): History => ({
      ...open(generated),
      prefix: ['apps', 'web'],
      apiInner: ['api'],
      routes: [route(['users'])],
    }),
  },
  {
    name: 'inner app under fallback',
    enters: ['fallback root', 'inner app under fallback'],
    build: (generated: History): History => ({
      ...open(generated),
      prefix: ['apps', 'web'],
      apiInner: ['api', 'app'],
      routes: [route(['users'])],
    }),
  },
  {
    name: 'no root folder',
    enters: ['no root folder'],
    build: (generated: History): History => ({
      ...open(generated),
      prefix: ['lib'],
      appRoot: false,
      apiInner: ['api'],
      routes: [route(['users'])],
    }),
  },
  {
    name: 'broken route',
    enters: ['broken route'],
    build: (generated: History): History => {
      const base = open(generated);
      return {
        ...base,
        routes: [{ ...route(['v1']), broken: 0 }, route(['users'])],
      };
    },
  },
  {
    name: 'broken private route',
    enters: ['broken private route'],
    build: (generated: History): History => ({
      ...open(generated),
      routes: [{ ...route(['_lib']), broken: 2 }],
    }),
  },
  {
    name: 'default cwd',
    enters: ['default cwd'],
    build: (generated: History): History => ({
      ...open(generated),
      defaultCwd: true,
      routes: [route(['users'])],
    }),
  },
  {
    name: 'dotted root with inner app',
    enters: ['app or pages inside apiFolder', 'dotted root with inner app'],
    build: (generated: History): History => ({
      ...open(generated),
      src: true,
      leadingDot: true,
      doubledSlash: true,
      apiInner: ['api', 'app'],
      routes: [route(['users'])],
    }),
  },
  {
    name: 'missing apiFolder',
    enters: ['missing apiFolder'],
    build: (generated: History): History => ({
      ...generated,
      folderExists: false,
    }),
  },
];

const histories = {
  arbitrary: historyArbitrary,
  states: STATES,
  runs: 100,
  fixedSeeds: [20261205],
  constructed,
};

// ---------- Properties: one law each ----------

// Every law reads the same histories, model, driver, and reach.
const shared = { histories, resolve, model, reached, driver };

/** A calibration trace whose paths observation is replaced by `value`. */
const withPaths =
  (value: Paths) =>
  (trace: readonly Observation[]): readonly Observation[] =>
    trace.map((observation) =>
      observation.checkpoint === 'paths'
        ? { ...observation, value }
        : observation
    );

oracleProperty({
  id: 'auto-doc-paths/path-translation',
  law: {
    statement:
      'For every route file under an apiFolder that starts with app or pages (after an optional src, and written with or without a leading ./ or doubled or trailing /), that no private folder contains, and that exports a handler, the spec has exactly its Next.js URLs: that leading folder is the router root, (group) and @slot folders leave no segment, [x] and [...x] become {x}, and [[...x]] gives the URL without it and the URL with {x}.',
    authority: AUTHORITY,
    limits: LIMITS,
  },
  ...shared,
  check: pathCheck(LAW_PATHS, false),
  owns: ['src/auto-doc.ts#extractApiInfo', 'src/auto-doc.ts#generateAutoDoc'],
  calibrations: [
    {
      name: 'dotted apiFolder falls back to the inner app',
      law: LAW_PATHS,
      history: { constructed: 'dotted root with inner app' },
      corrupt: withPaths({ '/users': { get: {} } }),
    },
    {
      name: 'inner app folder taken as the router root',
      law: LAW_PATHS,
      history: { constructed: 'app inside apiFolder' },
      corrupt: withPaths({ '/users': { get: {} } }),
    },
  ],
});

oracleProperty({
  id: 'auto-doc-paths/router-root-fallback',
  law: {
    statement:
      'For every apiFolder that does not start with app or pages (after an optional src), the router root is its last app or pages folder, or else its last folder name is the base path; for every route file below that root that no private folder contains and that exports a handler, the spec has exactly its Next.js URLs under the same segment rules.',
    authority: FALLBACK_AUTHORITY,
    limits: LIMITS,
  },
  ...shared,
  check: pathCheck(LAW_FALLBACK, true),
  owns: ['src/auto-doc.ts#extractApiInfo', 'src/auto-doc.ts#generateAutoDoc'],
  calibrations: [
    {
      name: 'fallback keeps the folders before the last app',
      law: LAW_FALLBACK,
      history: { constructed: 'inner app under fallback' },
      corrupt: withPaths({ '/api/app/users': { get: {} } }),
    },
  ],
});

oracleProperty({
  id: 'auto-doc-paths/parse-failure',
  law: {
    statement:
      'For every route.js|ts|jsx|tsx file whose source es-module-lexer rejects, private or not, the file adds no methods and console.warn runs exactly once with a message that contains its path; no other warning is printed.',
    authority: PARSE_AUTHORITY,
    limits: LIMITS,
  },
  ...shared,
  check: checkParse,
  owns: ['src/auto-doc.ts#extractApiInfo', 'src/auto-doc.ts#generateAutoDoc'],
  calibrations: [
    {
      name: 'broken route skipped silently',
      law: LAW_PARSE,
      history: { constructed: 'broken route' },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === 'warnings'
            ? { ...observation, value: [] }
            : observation
        ),
    },
  ],
});

oracleProperty({
  id: 'auto-doc-paths/private-folders',
  law: {
    statement:
      'For every route file in or under a folder whose name starts with "_" after the router root, including one inside apiFolder, the spec has no path for it.',
    authority: AUTHORITY,
    limits: LIMITS,
  },
  ...shared,
  check: checkPrivate,
  owns: ['src/auto-doc.ts#extractApiInfo', 'src/auto-doc.ts#generateAutoDoc'],
  calibrations: [
    {
      name: 'private route documented',
      law: LAW_PRIVATE,
      history: { constructed: 'private apiFolder' },
      corrupt: withPaths({ '/_x/api/users': { get: {} } }),
    },
  ],
});

oracleProperty({
  id: 'auto-doc-paths/methods',
  law: {
    statement:
      'For every generated path, its operations are exactly the HTTP methods (GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS) exported by the route.js|ts|jsx|tsx files that map to it, in lowercase; other files and a lowercase export contribute nothing, and a path without methods is left out.',
    authority: AUTHORITY,
    limits: LIMITS,
  },
  ...shared,
  check: checkMethods,
  owns: ['src/auto-doc.ts#extractApiInfo', 'src/auto-doc.ts#generateAutoDoc'],
  calibrations: [
    {
      name: 'a slot route loses its POST',
      law: LAW_METHODS,
      history: { constructed: 'group and slot' },
      corrupt: withPaths({ '/users': { get: {} } }),
    },
  ],
});

oracleProperty({
  id: 'auto-doc-paths/path-parameters',
  law: {
    statement:
      'For every generated operation, parameters lists one { name, in: "path", required: true, schema: { type: "string" } } for each {name} in its path, in path order.',
    authority: AUTHORITY,
    limits: LIMITS,
  },
  ...shared,
  check: checkParameters,
  owns: ['src/auto-doc.ts#extractApiInfo', 'src/auto-doc.ts#generateAutoDoc'],
  calibrations: [
    {
      name: 'optional catch-all parameter marked optional',
      law: LAW_PARAMETERS,
      history: { constructed: 'optional catch-all' },
      corrupt: withPaths({
        '/users/{slug}': {
          get: {
            parameters: [
              {
                name: 'slug',
                in: 'path',
                required: false,
                schema: { type: 'string' },
              },
            ],
          },
        },
      }),
    },
  ],
});

oracleProperty({
  id: 'auto-doc-paths/no-throw',
  law: {
    statement:
      'For every App Router tree under apiFolder, including a missing apiFolder and route files that do not parse, extractApiInfo and generateAutoDoc return without throwing.',
    authority: `${AUTHORITY}; test/index.test.ts "ignores a missing App Router directory"`,
    limits: LIMITS,
  },
  ...shared,
  check: checkNoThrow,
  owns: ['src/auto-doc.ts#extractApiInfo', 'src/auto-doc.ts#generateAutoDoc'],
  calibrations: [
    {
      name: 'missing folder throws',
      law: LAW_NO_THROW,
      history: { constructed: 'missing apiFolder' },
      corrupt: () => [{ checkpoint: 'error', value: 'Error: ENOENT' }],
    },
  ],
});
