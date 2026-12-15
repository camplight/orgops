import { readdirSync, readFileSync } from "node:fs";
import { join, posix, sep } from "node:path";

export type ArchitectureRule =
  | "domain-imports-react"
  | "domain-imports-outer-layer"
  | "domain-uses-browser-global"
  | "application-imports-react"
  | "application-imports-adapter"
  | "context-imports-other-context-internals";

export type ArchitectureViolation = {
  readonly file: string;
  readonly rule: ArchitectureRule;
  readonly detail: string;
};

type FindArchitectureViolationsOptions = {
  readonly root: string;
};

type SourceImport = {
  readonly specifier: string;
  readonly target: string | null;
};

type SourceFile = {
  readonly path: string;
  readonly context: string | null;
  readonly layer: string | null;
  readonly code: string;
  readonly imports: ReadonlyArray<SourceImport>;
};

type RuleCheck = (file: SourceFile) => ReadonlyArray<ArchitectureViolation>;

const NOT_CONTEXTS: ReadonlySet<string> = new Set(["app", "shared", "test-support", "characterisation"]);
const OUTER_LAYERS: ReadonlySet<string> = new Set(["adapters", "ui"]);
const ADAPTER_LAYER: ReadonlySet<string> = new Set(["adapters"]);
const ROOT_INFRASTRUCTURE: ReadonlySet<string> = new Set(["api", "config"]);
const REACT_SPECIFIER = /^react(-dom)?(\/|$)/;
const IMPORT_SPECIFIER = /(?:\bfrom\s+|\bimport\s*\(?\s*)["']([^"']+)["']/g;
const BROWSER_GLOBAL = /\b(window|document|fetch)\b\s*[.(]/g;
const SOURCE_FILE = /\.tsx?$/;

const toPosix = (path: string): string => path.split(sep).join(posix.sep);

const withoutExtension = (path: string): string => path.replace(/\.(tsx?|jsx?)$/, "");

const resolveTarget = (options: { readonly from: string; readonly specifier: string }): string | null => {
  const { from, specifier } = options;
  if (!specifier.startsWith(".")) return null;
  return withoutExtension(posix.normalize(posix.join(posix.dirname(from), specifier)));
};

const contextOf = (path: string): string | null => {
  const segments = path.split("/");
  if (segments.length < 2 || NOT_CONTEXTS.has(segments[0])) return null;
  return segments[0];
};

const layerOf = (path: string): string | null => {
  const segments = path.split("/");
  return contextOf(path) && segments.length > 2 ? segments[1] : null;
};

const readSourceFile = (options: { readonly root: string; readonly path: string }): SourceFile => {
  const { root, path } = options;
  const code = readFileSync(join(root, path), "utf8");
  const imports = [...code.matchAll(IMPORT_SPECIFIER)].map(([, specifier]) => ({
    specifier,
    target: resolveTarget({ from: path, specifier }),
  }));
  return { path, context: contextOf(path), layer: layerOf(path), code, imports };
};

const listSourceFiles = (root: string): ReadonlyArray<string> =>
  readdirSync(root, { recursive: true, encoding: "utf8" })
    .map(toPosix)
    .filter((path) => SOURCE_FILE.test(path) && !path.endsWith(".d.ts"))
    .sort();

const violation = (options: { readonly file: SourceFile; readonly rule: ArchitectureRule; readonly detail: string }): ArchitectureViolation => ({
  file: options.file.path,
  rule: options.rule,
  detail: options.detail,
});

const reactImports = (file: SourceFile) => file.imports.filter(({ specifier }) => REACT_SPECIFIER.test(specifier));

const importsLayer = (options: { readonly target: string | null; readonly layers: ReadonlySet<string> }): boolean => {
  const layer = options.target === null ? null : layerOf(options.target);
  return layer !== null && options.layers.has(layer);
};

const checkDomain: RuleCheck = (file) => {
  if (file.layer !== "domain") return [];
  const outerImports = file.imports.filter(
    ({ target }) => importsLayer({ target, layers: OUTER_LAYERS }) || ROOT_INFRASTRUCTURE.has(target ?? "")
  );
  const browserGlobals = [...new Set([...file.code.matchAll(BROWSER_GLOBAL)].map(([, name]) => name))];
  return [
    ...reactImports(file).map(({ specifier }) => violation({ file, rule: "domain-imports-react", detail: specifier })),
    ...outerImports.map(({ specifier }) => violation({ file, rule: "domain-imports-outer-layer", detail: specifier })),
    ...browserGlobals.map((name) => violation({ file, rule: "domain-uses-browser-global", detail: name })),
  ];
};

const checkApplication: RuleCheck = (file) => {
  if (file.layer !== "application") return [];
  const adapterImports = file.imports.filter(({ target }) => importsLayer({ target, layers: ADAPTER_LAYER }));
  return [
    ...reactImports(file).map(({ specifier }) => violation({ file, rule: "application-imports-react", detail: specifier })),
    ...adapterImports.map(({ specifier }) => violation({ file, rule: "application-imports-adapter", detail: specifier })),
  ];
};

const isOtherContextInternal = (file: SourceFile, target: string | null): boolean => {
  if (target === null || file.context === null) return false;
  const targetContext = contextOf(target);
  if (targetContext === null || targetContext === file.context) return false;
  return target !== targetContext && target !== `${targetContext}/index`;
};

const checkContextBoundary: RuleCheck = (file) =>
  file.imports
    .filter(({ target }) => isOtherContextInternal(file, target))
    .map(({ specifier }) => violation({ file, rule: "context-imports-other-context-internals", detail: specifier }));

const RULES: ReadonlyArray<RuleCheck> = [checkDomain, checkApplication, checkContextBoundary];

const byFileRuleAndDetail = (left: ArchitectureViolation, right: ArchitectureViolation): number =>
  `${left.file} ${left.rule} ${left.detail}`.localeCompare(`${right.file} ${right.rule} ${right.detail}`);

export const findArchitectureViolations = ({ root }: FindArchitectureViolationsOptions): ReadonlyArray<ArchitectureViolation> =>
  listSourceFiles(root)
    .map((path) => readSourceFile({ root, path }))
    .flatMap((file) => RULES.flatMap((check) => check(file)))
    .sort(byFileRuleAndDetail);
