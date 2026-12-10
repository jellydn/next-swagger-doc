export type PathsObject = Record<string, Record<string, unknown>>;

type Operation = Record<string, unknown>;
type Parameter = { in?: unknown; name?: unknown; $ref?: unknown };
/** `components.parameters` of the spec, which local `$ref`s point into. */
export type ParameterComponents = Record<string, unknown>;

const PARAMETER_REF = '#/components/parameters/';

const templateNames = (path: string) =>
  [...path.matchAll(/\{([^{}]+)\}/g)].map(([, name]) => name ?? '');
/** Paths with one shape differ only in parameter names: OpenAPI treats them as one. */
const shapeOf = (path: string) => path.replace(/\{[^{}]+\}/g, '{}');
/** Renames the path parameters of each operation from one template's names to another's. */
function renameItem(
  item: Record<string, unknown>,
  fromPath: string,
  toPath: string
): Record<string, Operation> {
  const from = templateNames(fromPath);
  const to = templateNames(toPath);
  return Object.fromEntries(
    Object.entries(item).map(([method, value]) => {
      const operation = value as Operation;
      const parameters = operation.parameters as Parameter[] | undefined;
      return [
        method,
        parameters === undefined
          ? operation
          : {
              ...operation,
              parameters: parameters.map((parameter) =>
                parameter.in === 'path'
                  ? {
                      ...parameter,
                      name: to[from.indexOf(String(parameter.name))],
                    }
                  : parameter
              ),
            },
      ];
    })
  );
}
/**
 * A local `#/components/parameters/...` reference counts as the parameter it
 * points to, through components that are themselves local references. A
 * reference cycle resolves to nothing.
 */
function resolveParameter(
  parameter: Parameter | null,
  components: ParameterComponents
): Parameter | null | undefined {
  const seen = new Set<string>();
  let resolved: Parameter | null | undefined = parameter;
  while (
    typeof resolved?.$ref === 'string' &&
    resolved.$ref.startsWith(PARAMETER_REF)
  ) {
    if (seen.has(resolved.$ref)) {
      return undefined;
    }
    seen.add(resolved.$ref);
    resolved = components[resolved.$ref.slice(PARAMETER_REF.length)] as
      | Parameter
      | undefined;
  }
  return resolved;
}
const pathParameterNames = (
  parameters: unknown,
  components: ParameterComponents
) =>
  Array.isArray(parameters)
    ? (parameters as (Parameter | null)[])
        .map((parameter) => resolveParameter(parameter, components))
        .filter((parameter): parameter is Parameter => parameter?.in === 'path')
        .map((parameter) => parameter.name)
    : [];

/**
 * Merge auto-generated paths with manually documented paths.
 *
 * Paths that differ only in parameter names are one path, and the first
 * manual path of a shape wins; later manual paths of that shape are dropped.
 * Generated paths of one shape (`users/[id]` and `users/[...slug]`) are one
 * path too: the first keeps its template and its operations, and the others
 * add the methods it lacks. `autoPaths` comes sorted by path.
 * Manual operations win per HTTP method and get the generated `responses`
 * and path parameters they lack. Generated operations for other methods take
 * the manual parameter names and skip path parameters that the manual path
 * item declares. A parameter declared as a local `$ref` counts as the
 * component in `components` that it points to.
 */
export function mergeAutoDoc(
  autoPaths: PathsObject,
  manualPaths: PathsObject,
  components: ParameterComponents = {}
): PathsObject {
  const autoByShape = new Map<
    string,
    { path: string; item: Record<string, unknown> }
  >();
  for (const [path, item] of Object.entries(autoPaths)) {
    const first = autoByShape.get(shapeOf(path));
    if (first) {
      first.item = { ...renameItem(item, path, first.path), ...first.item };
    } else {
      autoByShape.set(shapeOf(path), { path, item });
    }
  }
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
      ? mergePathItem(
          path,
          manualItem,
          generated.path,
          generated.item,
          components
        )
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
  generatedItem: Record<string, unknown>,
  components: ParameterComponents
): Record<string, unknown> {
  const pathDeclared = pathParameterNames(manualItem.parameters, components);
  const merged: Record<string, unknown> = { ...manualItem };
  const renamed = renameItem(generatedItem, generatedPath, path);
  for (const [method, generated] of Object.entries(renamed)) {
    const parameters = (generated.parameters as Parameter[] | undefined) ?? [];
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
      ...pathParameterNames(manual.parameters, components),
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
