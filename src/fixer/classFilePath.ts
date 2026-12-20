export interface Psr4Mapping {
  /** A namespace prefix, e.g. "Tests\\" (must end with a backslash). */
  readonly prefix: string;
  /** The directory it maps to, relative to the composer root, e.g. "tests/". */
  readonly path: string;
}

/** Drop's own autoload-dev mapping (backend/composer.json): "Tests\\": "tests/". */
export const DEFAULT_PSR4_MAPPINGS: readonly Psr4Mapping[] = [{ prefix: "Tests\\", path: "tests/" }];

/**
 * Resolves a fully-qualified PHP class name to its source file, by PSR-4: the longest matching
 * namespace prefix wins, the remaining namespace segments become directories, and ".php" is
 * appended. Returns null when no mapping's prefix matches, so a caller can fall back rather than
 * guess a wrong path.
 */
export function classToFilePath(classname: string, mappings: readonly Psr4Mapping[] = DEFAULT_PSR4_MAPPINGS): string | null {
  let best: Psr4Mapping | null = null;
  for (const mapping of mappings) {
    if (classname.startsWith(mapping.prefix) && (!best || mapping.prefix.length > best.prefix.length)) {
      best = mapping;
    }
  }
  if (!best) return null;

  const remainder = classname.slice(best.prefix.length).replace(/\\/g, "/");
  const dir = best.path.endsWith("/") ? best.path : `${best.path}/`;
  return `${dir}${remainder}.php`;
}
