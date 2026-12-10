import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { NextApiRequest, NextApiResponse } from 'next';

import {
  createSwaggerSpec,
  extractApiInfo,
  isAutoDocEnabled,
  loadSpecFile,
  shouldScanBuildDirectory,
  withSwagger,
} from '../src';
import { mergeAutoDoc } from '../src/merge-auto-doc';
import { routeToOpenApiPaths } from '../src/route-path';
import { getExportedMethods } from '../src/route-parser';
import { writeCliSpec } from '../src/cli-write';
import { discoverSpecLocations } from '../src/spec-source';

describe('withSwagger', () => {
  it('should create default swagger json option', () => {
    expect(
      createSwaggerSpec({
        definition: {
          openapi: '3.0.0',
          info: {
            title: 'NextJS Swagger',
            version: '0.1.0',
          },
        },
      })
    ).toMatchSnapshot();
  });

  it('should have Bearer Authentication', () => {
    expect(
      createSwaggerSpec({
        definition: {
          openapi: '3.0.0',
          info: {
            title: 'NextJS Swagger',
            version: '0.1.0',
          },
          components: {
            securitySchemes: {
              bearerAuth: {
                type: 'http',
                scheme: 'bearer',
                bearerFormat: 'JWT',
              },
            },
          },
          security: [
            {
              bearerAuth: [],
            },
          ],
        },
        apiFolder: 'pages/api',
      })
    ).toMatchSnapshot();
  });

  it('should have support OAuth2 Authentication', () => {
    expect(
      createSwaggerSpec({
        definition: {
          openapi: '3.0.0',
          info: {
            title: 'NextJS Swagger',
            version: '0.1.0',
          },
          components: {
            securitySchemes: {
              OAuth2: {
                type: 'oauth2',
                description: 'OAuth2 authentication with a bearer token.',
                flows: {
                  implicit: {
                    authorizationUrl: 'https://example.com/authorize',
                    scopes: {
                      'read:pets': 'read your pets',
                      'write:pets': 'modify pets in your account',
                    },
                  },
                  password: {
                    tokenUrl: 'https://example.com/token',
                    scopes: {
                      'read:pets': 'read your pets',
                      'write:pets': 'modify pets in your account',
                    },
                  },
                },
              },
            },
          },
          security: [
            {
              OAuth2: ['read', 'write'],
            },
          ],
        },
        apiFolder: 'pages/api',
      })
    ).toMatchSnapshot();
  });

  it('extracts App Router paths and exported HTTP methods', () => {
    expect(extractApiInfo('test/fixtures/app')).toEqual([
      { path: '/api/health', methods: ['get', 'head'] },
      { path: '/api/manual', methods: ['get'] },
      { path: '/api/regex', methods: ['get'] },
      { path: '/api/users/{id}', methods: ['patch', 'delete'] },
      { path: '/blog', methods: ['get'] },
      { path: '/blog/{slug}', methods: ['get'] },
      { path: '/commented', methods: ['get'] },
      { path: '/users', methods: ['get', 'post'] },
    ]);
  });

  it('detects handlers despite regex literals containing comment-like sequences', () => {
    expect(extractApiInfo('test/fixtures/app/api/regex')).toEqual([
      { path: '/api/regex', methods: ['get'] },
    ]);
  });

  it('extracts compiled routes when source files are unavailable', () => {
    expect(extractApiInfo('app/only-compiled', 'test/fixtures')).toEqual([
      { path: '/only-compiled/compiled', methods: ['options'] },
    ]);
  });

  it('generates basic documentation without replacing manual operations', () => {
    const spec = createSwaggerSpec({
      apiFolder: 'test/fixtures/app/api',
      autoDoc: true,
      definition: {
        openapi: '3.0.0',
        info: { title: 'Auto docs', version: '1.0.0' },
      },
    });

    expect(spec.paths).toMatchObject({
      '/api/health': {
        get: { responses: { 200: { description: 'Successful response' } } },
        head: { responses: { 200: { description: 'Successful response' } } },
      },
      '/api/manual': {
        get: {
          summary: 'Manual documentation',
          responses: { 204: { description: 'No content' } },
        },
      },
      '/api/users/{id}': {
        patch: {
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              schema: { type: 'string' },
            },
          ],
          responses: { 200: { description: 'Successful response' } },
        },
        delete: { responses: { 200: { description: 'Successful response' } } },
      },
    });
  });

  it('extracts a narrowed API folder', () => {
    expect(extractApiInfo('test/fixtures/app/api')).toEqual([
      { path: '/api/health', methods: ['get', 'head'] },
      { path: '/api/manual', methods: ['get'] },
      { path: '/api/regex', methods: ['get'] },
      { path: '/api/users/{id}', methods: ['patch', 'delete'] },
    ]);
  });

  it('ignores a missing App Router directory', () => {
    expect(extractApiInfo('test/fixtures/missing')).toEqual([]);
  });
});

describe('shouldScanBuildDirectory', () => {
  it('skips missing build directories', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-scan-'));
    try {
      expect(
        shouldScanBuildDirectory({
          sourceDirectory: join(root, 'app/api'),
          buildDirectory: join(root, '.next/server/app/api'),
        })
      ).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('skips .next during Next.js production builds', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-scan-'));
    try {
      mkdirSync(join(root, 'app/api'), { recursive: true });
      mkdirSync(join(root, '.next/server/app/api'), { recursive: true });
      expect(
        shouldScanBuildDirectory({
          sourceDirectory: join(root, 'app/api'),
          buildDirectory: join(root, '.next/server/app/api'),
          nextPhase: 'phase-production-build',
        })
      ).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('scans compiled output when the source folder is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-scan-'));
    try {
      mkdirSync(join(root, '.next/server/app/api'), { recursive: true });
      expect(
        shouldScanBuildDirectory({
          sourceDirectory: join(root, 'app/api'),
          buildDirectory: join(root, '.next/server/app/api'),
        })
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('honors an explicit scanBuildOutput flag', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-scan-'));
    try {
      mkdirSync(join(root, 'app/api'), { recursive: true });
      mkdirSync(join(root, '.next/server/app/api'), { recursive: true });
      expect(
        shouldScanBuildDirectory({
          sourceDirectory: join(root, 'app/api'),
          buildDirectory: join(root, '.next/server/app/api'),
          scanBuildOutput: true,
          nextPhase: 'phase-production-build',
        })
      ).toBe(true);
      expect(
        shouldScanBuildDirectory({
          sourceDirectory: join(root, 'missing'),
          buildDirectory: join(root, '.next/server/app/api'),
          scanBuildOutput: false,
        })
      ).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('extractApiInfo scan gate', () => {
  const writeRoute = (file: string, method: string) => {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, `export function ${method}() {}\n`);
  };

  it('ignores compiled methods when source files exist', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-extract-'));
    try {
      writeRoute(join(root, 'app/api/hello/route.ts'), 'GET');
      writeRoute(
        join(root, '.next/server/app/api/hello/route.js'),
        'OPTIONS'
      );
      expect(extractApiInfo('app/api', root)).toEqual([
        { path: '/api/hello', methods: ['get'] },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('extracts compiled routes when source files are missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-extract-'));
    try {
      writeRoute(
        join(root, '.next/server/app/api/hello/route.js'),
        'OPTIONS'
      );
      expect(extractApiInfo('app/api', root)).toEqual([
        { path: '/api/hello', methods: ['options'] },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('unions compiled methods when scanBuildOutput is true', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-extract-'));
    try {
      writeRoute(join(root, 'app/api/hello/route.ts'), 'GET');
      writeRoute(
        join(root, '.next/server/app/api/hello/route.js'),
        'OPTIONS'
      );
      expect(
        extractApiInfo('app/api', root, { scanBuildOutput: true })
      ).toEqual([{ path: '/api/hello', methods: ['get', 'options'] }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('skips compiled methods during a production build phase', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-extract-'));
    try {
      writeRoute(join(root, 'app/api/hello/route.ts'), 'GET');
      writeRoute(
        join(root, '.next/server/app/api/hello/route.js'),
        'OPTIONS'
      );
      expect(
        extractApiInfo('app/api', root, {
          nextPhase: 'phase-production-build',
        })
      ).toEqual([{ path: '/api/hello', methods: ['get'] }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('lets scanBuildOutput override a production build phase', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-extract-'));
    try {
      writeRoute(join(root, 'app/api/hello/route.ts'), 'GET');
      writeRoute(
        join(root, '.next/server/app/api/hello/route.js'),
        'OPTIONS'
      );
      expect(
        extractApiInfo('app/api', root, {
          scanBuildOutput: true,
          nextPhase: 'phase-production-build',
        })
      ).toEqual([{ path: '/api/hello', methods: ['get', 'options'] }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('isAutoDocEnabled', () => {
  it('keeps autoDoc off when source files exist', () => {
    expect(isAutoDocEnabled(undefined, false)).toBe(false);
    expect(isAutoDocEnabled(false, true)).toBe(false);
  });

  it('falls back to autoDoc when the source folder is missing', () => {
    expect(isAutoDocEnabled(undefined, true)).toBe(true);
    expect(isAutoDocEnabled(true, false)).toBe(true);
    expect(isAutoDocEnabled({ enabled: true }, false)).toBe(true);
  });
});

describe('standalone spec files', () => {
  it('returns a prebuilt specFile without scanning routes', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-spec-'));
    const specFile = join(root, 'swagger.json');
    try {
      writeFileSync(
        specFile,
        JSON.stringify({
          openapi: '3.0.0',
          info: { title: 'Standalone', version: '1.0.0' },
          paths: {
            '/api/hello': {
              get: { responses: { 200: { description: 'ok' } } },
            },
          },
        })
      );
      const spec = createSwaggerSpec({
        specFile,
        apiFolder: join(root, 'missing-api'),
        definition: {
          openapi: '3.0.0',
          info: { title: 'Ignored', version: '0' },
        },
      });
      expect(spec.info.title).toBe('Standalone');
      expect(spec.paths?.['/api/hello']).toBeDefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('writes the generated spec to outputFile', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-out-'));
    const outputFile = join(root, 'public/swagger.json');
    try {
      const spec = createSwaggerSpec({
        apiFolder: 'test/fixtures/app/api',
        autoDoc: true,
        outputFile,
        definition: {
          openapi: '3.0.0',
          info: { title: 'Written', version: '1.0.0' },
        },
      });
      const saved = JSON.parse(readFileSync(outputFile, 'utf8')) as {
        info: { title: string };
      };
      expect(saved.info.title).toBe('Written');
      expect(spec.info.title).toBe('Written');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('throws when specFile is invalid JSON', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-spec-'));
    const specFile = join(root, 'swagger.json');
    try {
      writeFileSync(specFile, 'not-json');
      expect(() =>
        createSwaggerSpec({
          specFile,
          definition: {
            openapi: '3.0.0',
            info: { title: 'x', version: '1' },
          },
        })
      ).toThrow(/Invalid JSON/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('throws when specFile is an empty object', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-spec-'));
    const specFile = join(root, 'swagger.json');
    try {
      writeFileSync(specFile, '{}');
      expect(() =>
        createSwaggerSpec({
          specFile,
          definition: {
            openapi: '3.0.0',
            info: { title: 'x', version: '1' },
          },
        })
      ).toThrow(/not an OpenAPI object/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('throws when specFile is a JSON array', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-spec-'));
    const specFile = join(root, 'swagger.json');
    try {
      writeFileSync(specFile, '[]');
      expect(() =>
        createSwaggerSpec({
          specFile,
          definition: {
            openapi: '3.0.0',
            info: { title: 'x', version: '1' },
          },
        })
      ).toThrow(/not an OpenAPI object/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('returns undefined when specFile is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-spec-'));
    try {
      expect(loadSpecFile(join(root, 'missing.json'), root)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('routeToOpenApiPaths', () => {
  it('derives the api base path from the api folder', () => {
    expect(routeToOpenApiPaths('app/api', [])).toEqual(['/api']);
    expect(routeToOpenApiPaths('src/app/api', ['users'])).toEqual([
      '/api/users',
    ]);
    expect(routeToOpenApiPaths('pages/api', ['hello'])).toEqual([
      '/api/hello',
    ]);
  });

  it('translates dynamic and catch-all segments', () => {
    expect(routeToOpenApiPaths('app/api', ['users', '[id]'])).toEqual([
      '/api/users/{id}',
    ]);
    expect(routeToOpenApiPaths('app/api', ['blog', '[...slug]'])).toEqual([
      '/api/blog/{slug}',
    ]);
  });

  it('expands optional catch-alls into two paths', () => {
    expect(routeToOpenApiPaths('app/api', ['blog', '[[...slug]]'])).toEqual([
      '/api/blog',
      '/api/blog/{slug}',
    ]);
  });

  it('drops route groups and parallel route segments', () => {
    expect(routeToOpenApiPaths('app/api', ['(admin)', 'users'])).toEqual([
      '/api/users',
    ]);
    expect(routeToOpenApiPaths('app/api', ['@modal', 'users'])).toEqual([
      '/api/users',
    ]);
  });

  // Next.js treats a segment as a group or dynamic only when the whole segment
  // is wrapped in () or []; partly bracketed names are static folders.
  it('keeps partly bracketed segments as static path segments', () => {
    const segments = [
      'v(2)',
      '(beta)v',
      'v[id]',
      '[id]v',
      'v[...slug]',
      '[...slug]v',
      'v[[...slug]]',
      '[[...slug]]v',
    ];
    for (const segment of segments) {
      expect(routeToOpenApiPaths('app/api', [segment])).toEqual([
        `/api/${segment}`,
      ]);
    }
  });

  it('ignores empty parts and backslashes in the api folder', () => {
    expect(routeToOpenApiPaths('app/api/', ['users'])).toEqual(['/api/users']);
    expect(routeToOpenApiPaths('src\\app\\api', ['users'])).toEqual([
      '/api/users',
    ]);
  });

  it('keeps folders below a nested pages root', () => {
    expect(routeToOpenApiPaths('src/pages/api/v1', ['users'])).toEqual([
      '/api/v1/users',
    ]);
  });

  it('uses the last folder name when there is no app or pages root', () => {
    expect(routeToOpenApiPaths('src/server/handlers', ['users'])).toEqual([
      '/handlers/users',
    ]);
    expect(routeToOpenApiPaths('', ['users'])).toEqual(['/api/users']);
  });
});

describe('getExportedMethods', () => {
  it('returns lowercase methods for exported HTTP handlers only', () => {
    const source = [
      'export async function GET() {}',
      'export const POST = () => {};',
      'export function helper() {}',
    ].join('\n');
    expect(getExportedMethods(source)).toEqual(['get', 'post']);
  });

  it('warns with the file name and skips a file that does not parse', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(getExportedMethods('export {', 'app/api/broken/route.ts')).toEqual(
        []
      );
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toBe(
        'next-swagger-doc: failed to parse route source (app/api/broken/route.ts), skipping file'
      );
    } finally {
      warn.mockRestore();
    }
  });

  // Vite initializes the shared es-module-lexer instance, so only a plain Node
  // process shows whether route-parser initializes the lexer itself.
  it('initializes the lexer when loaded outside Vitest', () => {
    const script = [
      "const { getExportedMethods } = await import(process.argv[1]);",
      "console.log(JSON.stringify(getExportedMethods('export function GET() {}')));",
    ].join('\n');
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        script,
        pathToFileURL(join(process.cwd(), 'src/route-parser.ts')).href,
      ],
      { encoding: 'utf8' }
    );
    expect(result.stdout.trim(), result.stderr).toBe('["get"]');
  });

  it('omits the location from the warning when no file name is given', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(getExportedMethods('export {')).toEqual([]);
      expect(warn.mock.calls[0]?.[0]).toBe(
        'next-swagger-doc: failed to parse route source, skipping file'
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe('discoverSpecLocations', () => {
  it('maps folders to source and build directories plus public', () => {
    const cwd = join('app');
    expect(discoverSpecLocations(['api', 'models'], cwd)).toEqual({
      sourceDirs: [join('app', 'api'), join('app', 'models')],
      buildDirs: [
        join('app', '.next', 'server', 'api'),
        join('app', '.next', 'server', 'models'),
      ],
      publicDir: join('app', 'public'),
    });
  });
});

describe('mergeAutoDoc', () => {
  it('keeps manual and auto-only paths and lets manual win per method', () => {
    const autoPaths = {
      '/api/health': { get: { summary: 'GET /api/health' } },
      '/api/users/{id}': { delete: { summary: 'DELETE /api/users/{id}' } },
    };
    const manualPaths = {
      '/api/health': {
        get: {
          summary: 'Manual health',
          responses: { 200: { description: 'OK' } },
        },
      },
      '/api/manual': { get: { summary: 'Manual only' } },
    };
    expect(mergeAutoDoc(autoPaths, manualPaths)).toEqual({
      '/api/health': {
        get: {
          summary: 'Manual health',
          responses: { 200: { description: 'OK' } },
        },
      },
      '/api/manual': { get: { summary: 'Manual only' } },
      '/api/users/{id}': { delete: { summary: 'DELETE /api/users/{id}' } },
    });
  });

  it('merges different methods on the same path', () => {
    const autoPaths = { '/api/x': { get: { summary: 'auto get' } } };
    const manualPaths = { '/api/x': { post: { summary: 'manual post' } } };
    expect(mergeAutoDoc(autoPaths, manualPaths)).toEqual({
      '/api/x': {
        get: { summary: 'auto get' },
        post: { summary: 'manual post' },
      },
    });
  });

  it('returns manual paths unchanged when auto is empty and vice versa', () => {
    const manual = { '/api/m': { get: { summary: 'm' } } };
    expect(mergeAutoDoc({}, manual)).toEqual(manual);
    const auto = { '/api/a': { get: { summary: 'a' } } };
    expect(mergeAutoDoc(auto, {})).toEqual(auto);
  });
});

describe('withSwagger handler', () => {
  function fakeRes() {
    const res = {
      statusCode: 0,
      body: undefined as unknown,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      send(body: unknown) {
        this.body = body;
        return this;
      },
      json(body: unknown) {
        this.body = body;
        return this;
      },
    };
    return res;
  }

  it('sends the spec with HTTP 200', () => {
    const res = fakeRes();
    withSwagger({
      apiFolder: 'test/fixtures/app/api',
      autoDoc: true,
      definition: {
        openapi: '3.0.0',
        info: { title: 'H', version: '1' },
      },
    })()({} as NextApiRequest, res as unknown as NextApiResponse);
    expect(res.statusCode).toBe(200);
    expect(
      (res.body as { info: { title: string } }).info.title
    ).toBe('H');
  });

  it('returns HTTP 500 without leaking the error message', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-handler-'));
    const specFile = join(root, 'broken.json');
    const res = fakeRes();
    try {
      writeFileSync(specFile, 'not-json');
      withSwagger({
        specFile,
        definition: {
          openapi: '3.0.0',
          info: { title: 'H', version: '1' },
        },
      })()({} as NextApiRequest, res as unknown as NextApiResponse);
      expect(res.statusCode).toBe(500);
      expect(res.body).toEqual({
        error: 'Failed to create Swagger spec',
      });
      expect(JSON.stringify(res.body)).not.toContain(specFile);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('public spec fragments', () => {
  it('does not merge arbitrary public JSON into the spec', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-public-'));
    const previousCwd = process.cwd();
    try {
      mkdirSync(join(root, 'pages/api'), { recursive: true });
      mkdirSync(join(root, 'public'), { recursive: true });
      writeFileSync(join(root, 'pages/api', 'ignored.ts'), 'export {}\n');
      writeFileSync(
        join(root, 'public', 'secrets.json'),
        JSON.stringify({
          leaked: true,
          paths: { '/leaked': { get: {} } },
        })
      );
      process.chdir(root);
      const spec = createSwaggerSpec({
        apiFolder: 'pages/api',
        definition: {
          openapi: '3.0.0',
          info: { title: 'Public glob', version: '1.0.0' },
        },
      });
      expect(spec.paths?.['/leaked']).toBeUndefined();
    } finally {
      process.chdir(previousCwd);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('still merges public/*.swagger.yaml fragments', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-public-'));
    const previousCwd = process.cwd();
    try {
      mkdirSync(join(root, 'pages/api'), { recursive: true });
      mkdirSync(join(root, 'public'), { recursive: true });
      writeFileSync(join(root, 'pages/api', 'ignored.ts'), 'export {}\n');
      writeFileSync(
        join(root, 'public', 'extra.swagger.yaml'),
        [
          '/from-public:',
          '  get:',
          '    responses:',
          "      '200':",
          '        description: ok',
          '',
        ].join('\n')
      );
      process.chdir(root);
      const spec = createSwaggerSpec({
        apiFolder: 'pages/api',
        definition: {
          openapi: '3.0.0',
          info: { title: 'Public glob', version: '1.0.0' },
        },
      });
      expect(spec.paths?.['/from-public']).toBeDefined();
    } finally {
      process.chdir(previousCwd);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('writeCliSpec', () => {
  const writeConfig = (file: string, value: unknown) => {
    writeFileSync(file, JSON.stringify(value));
  };

  it('writes a prebuilt spec to the CLI output without regenerating it', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-cli-'));
    const configFile = join(root, 'config.json');
    const specFile = join(root, 'prebuilt.json');
    const outputFile = join(root, 'nested', 'copied.json');
    const spec = {
      openapi: '3.0.0',
      info: { title: 'Prebuilt', version: '2.0.0' },
      paths: { '/prebuilt': { get: { responses: {} } } },
    };
    try {
      writeConfig(specFile, spec);
      writeConfig(configFile, {
        specFile,
        definition: {
          openapi: '3.0.0',
          info: { title: 'Must not regenerate', version: '1.0.0' },
        },
      });
      writeCliSpec(configFile, outputFile);
      expect(JSON.parse(readFileSync(outputFile, 'utf8'))).toEqual(spec);
      expect(JSON.parse(readFileSync(specFile, 'utf8'))).toEqual(spec);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('creates nested output directories', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-cli-'));
    const outputFile = join(root, 'public/swagger.json');
    const configFile = join(root, 'next-swagger-doc.json');
    try {
      writeConfig(configFile, {
        apiFolder: 'test/fixtures/app/api',
        autoDoc: true,
        definition: {
          openapi: '3.0.0',
          info: { title: 'CLI', version: '1.0.0' },
        },
      });
      writeCliSpec(configFile, outputFile);
      const saved = JSON.parse(readFileSync(outputFile, 'utf8')) as {
        info: { title: string };
      };
      expect(saved.info.title).toBe('CLI');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('throws on invalid JSON config', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-cli-'));
    const configFile = join(root, 'next-swagger-doc.json');
    try {
      writeFileSync(configFile, 'not-json');
      expect(() =>
        writeCliSpec(configFile, join(root, 'out.json'))
      ).toThrow(/Invalid JSON/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('throws when the config file is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-cli-'));
    try {
      expect(() =>
        writeCliSpec(join(root, 'missing.json'), join(root, 'out.json'))
      ).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not write config outputFile when CLI output is set', () => {
    const root = mkdtempSync(join(tmpdir(), 'swagger-cli-'));
    const configFile = join(root, 'next-swagger-doc.json');
    const fromConfig = join(root, 'from-config.json');
    const fromFlag = join(root, 'from-flag.json');
    try {
      writeConfig(configFile, {
        apiFolder: 'test/fixtures/app/api',
        autoDoc: true,
        outputFile: fromConfig,
        definition: {
          openapi: '3.0.0',
          info: { title: 'CLI', version: '1.0.0' },
        },
      });
      writeCliSpec(configFile, fromFlag);
      expect(existsSync(fromFlag)).toBe(true);
      expect(existsSync(fromConfig)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
