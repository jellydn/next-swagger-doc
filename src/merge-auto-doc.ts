export type PathsObject = Record<string, Record<string, unknown>>;

type Operation = Record<string, unknown>;
type Parameter = { in?: unknown; name?: unknown };

const templateNames = (path: string) =>
  [...path.matchAll(/\{([^{}]+)\}/g)].map(([, name]) => name ?? '');
/** Paths with one shape differ only in parameter names: OpenAPI treats them as one. */
const shapeOf = (path: string) => path.replace(/\{[^{}]+\}/g, '{}');
const pathParameterNames = (parameters: unknown) =>
  Array.isArray(parameters)
    ? (parameters as Parameter[])
        .filter((parameter) => parameter?.in === 'path')
        .map((parameter) => parameter.name)
    : [];

/**
 * Merge auto-generated paths with manually documented paths.
 *
 * Paths that differ only in parameter names are one path, and the first
 * manual path of a shape wins; later manual paths of that shape are dropped.
 * Manual operations win per HTTP method and get the generated `responses`
 * and path parameters they lack. Generated operations for other methods take
 * the manual parameter names and skip path parameters that the manual path
 * item declares.
 */
export function mergeAutoDoc(
  autoPaths: PathsObject,
  manualPaths: PathsObject
): PathsObject {
  const autoByShape = new Map(
    Object.entries(autoPaths).map(([path, item]) => [
      shapeOf(path),
      { path, item },
    ])
  );
  const merged: PathsObject = {};
  const shapes = new Set<string>();
  for (const [path, manualItem] of Object.entries(manualPaths)) {
    const shape = shapeOf(path);
    if (shapes.has(shape)) {
      continue;
    }
    shapes.add(shape);
    const generated = autoByShape.get(shape);
    merged[path] = generated
      ? mergePathItem(path, manualItem, generated.path, generated.item)
      : manualItem;
  }
  for (const [shape, { path, item }] of autoByShape) {
    if (!shapes.has(shape)) {
      merged[path] = item;
    }
  }
  return merged;
}

function mergePathItem(
  path: string,
  manualItem: Record<string, unknown>,
  generatedPath: string,
  generatedItem: Record<string, unknown>
): Record<string, unknown> {
  const names = templateNames(path);
  const generatedNames = templateNames(generatedPath);
  const pathDeclared = pathParameterNames(manualItem.parameters);
  const merged: Record<string, unknown> = { ...manualItem };
  for (const [method, value] of Object.entries(generatedItem)) {
    const generated = value as Operation;
    // The generated parameters, renamed to the manual template's names.
    const parameters = (
      (generated.parameters as Parameter[] | undefined) ?? []
    ).map((parameter) =>
      parameter.in === 'path'
        ? {
            ...parameter,
            name: names[generatedNames.indexOf(String(parameter.name))],
          }
        : parameter
    );
    const manual = manualItem[method] as Operation | undefined;
    if (!manual) {
      merged[method] = {
        ...generated,
        ...(generated.parameters !== undefined && {
          parameters: parameters.filter(
            (parameter) => !pathDeclared.includes(parameter.name)
          ),
        }),
      };
      continue;
    }
    const declared = [
      ...pathDeclared,
      ...pathParameterNames(manual.parameters),
    ];
    const missing = parameters.filter(
      (parameter) => !declared.includes(parameter.name)
    );
    merged[method] = {
      ...manual,
      ...(manual.responses === undefined && { responses: generated.responses }),
      ...(missing.length > 0 && {
        parameters: [
          ...((manual.parameters as unknown[] | undefined) ?? []),
          ...missing,
        ],
      }),
    };
  }
  return merged;
}
