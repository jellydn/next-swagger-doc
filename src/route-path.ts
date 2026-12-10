/**
 * Translate a Next.js route directory into OpenAPI paths.
 *
 * Owns all Next.js folder conventions in one place: the app/pages root,
 * private folders `_…`, route groups `(…)`, parallel routes `@…`, dynamic
 * segments `[id]`, catch-alls `[...slug]`, and optional catch-alls
 * `[[...slug]]`.
 */
export function routeToOpenApiPaths(
  apiFolder: string,
  routeSegments: string[]
): string[] {
  const segments = [...getApiSegments(apiFolder), ...routeSegments];
  // A private folder opts itself and its subfolders out of routing.
  if (segments.some((segment) => segment.startsWith('_'))) {
    return [];
  }
  const isOptionalCatchAll = (segment: string) =>
    segment.startsWith('[[...') && segment.endsWith(']]');
  const pathSegments = segments.filter(
    (segment) =>
      !(segment.startsWith('(') && segment.endsWith(')')) &&
      !segment.startsWith('@')
  );
  const optionalCatchAllIndex = pathSegments.findIndex(isOptionalCatchAll);
  const paths = (
    optionalCatchAllIndex === -1
      ? [pathSegments]
      : [
          pathSegments.filter((_, index) => index !== optionalCatchAllIndex),
          pathSegments,
        ]
  ).map((path) =>
    path.map((segment) =>
      segment
        .replace(/^\[\[\.\.\.(.+?)\]\]$/, '{$1}')
        .replace(/^\[\.\.\.(.+?)\]$/, '{$1}')
        .replace(/^\[(.+)\]$/, '{$1}')
    )
  );

  return paths.map((path) => `/${path.join('/')}`);
}

function getApiSegments(apiFolder: string): string[] {
  // `./app/api` and `app//api/` name the same folder as `app/api`.
  const normalizedFolder = apiFolder
    .split(/[\\/]/)
    .filter((segment) => segment !== '' && segment !== '.');
  // The router root is the leading `app` or `pages` folder, optionally under
  // `src`; any later folder with that name is an ordinary URL segment.
  const leadingIndex = normalizedFolder[0] === 'src' ? 1 : 0;
  if (['app', 'pages'].includes(normalizedFolder[leadingIndex] ?? '')) {
    return normalizedFolder.slice(leadingIndex + 1);
  }
  const appIndex = normalizedFolder.lastIndexOf('app');
  const pagesIndex = normalizedFolder.lastIndexOf('pages');
  const routeRootIndex = Math.max(appIndex, pagesIndex);

  return routeRootIndex === -1
    ? [normalizedFolder.at(-1) ?? 'api']
    : normalizedFolder.slice(routeRootIndex + 1);
}
