import type { FileKind, Language } from "./types.js";

const EXT_LANG: Record<string, Language> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
};

const VENDORED = new Set(["node_modules", "vendor", "third_party", "site-packages", ".venv", "venv", "bower_components", ".tox"]);
const GENERATED = new Set(["dist", "build", "coverage", ".next", "__pycache__", ".nuxt", ".turbo", ".cache"]);
const LOCKFILES = new Set(["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "npm-shrinkwrap.json", "poetry.lock", "pipfile.lock", "uv.lock"]);
const ASSET_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".webp", ".woff", ".woff2", ".ttf", ".eot", ".pdf", ".zip", ".gz", ".mp4", ".mp3"]);
const DOC_EXT = new Set([".md", ".rst", ".txt", ".adoc"]);

export function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot).toLowerCase();
}

export function detectLanguage(path: string): Language {
  return EXT_LANG[extensionOf(path)] ?? "other";
}

/**
 * Path-based file classes. "test-candidate" only says the path looks like a test file.
 * Whether a file really contains tests is decided from its contents in test discovery.
 */
export function classifyPath(path: string): FileKind {
  const lower = path.toLowerCase();
  const segments = lower.split("/");
  const base = segments[segments.length - 1] ?? "";
  const dirs = segments.slice(0, -1);
  const ext = extensionOf(path);

  if (dirs.some((d) => VENDORED.has(d))) return "vendored";
  if (dirs.some((d) => GENERATED.has(d)) || /\.(min|bundle)\.js$/.test(base) || base.endsWith(".map")) return "generated";
  if (LOCKFILES.has(base)) return "lockfile";
  if (base === "package.json" || base === "pyproject.toml" || base === "setup.py" || base === "setup.cfg" || base === "pipfile" || /^requirements.*\.txt$/.test(base)) return "manifest";
  if (
    /^tsconfig.*\.json$/.test(base) ||
    base === "jsconfig.json" ||
    /^\.eslintrc/.test(base) ||
    /^(jest|vitest|vite|webpack|rollup|babel|eslint|next)\.config\./.test(base) ||
    base === "pytest.ini" ||
    base === "tox.ini" ||
    base === "dockerfile" ||
    ext === ".yml" ||
    ext === ".yaml" ||
    ext === ".toml" ||
    ext === ".ini"
  )
    return "config";
  if (ext === ".prisma" || ext === ".sql") return "schema";
  if (DOC_EXT.has(ext)) return "docs";
  if (ASSET_EXT.has(ext)) return "asset";

  if (EXT_LANG[ext]) {
    const testDir = dirs.some((d) => d === "__tests__" || d === "tests" || d === "test" || d === "spec" || d === "specs");
    const testName =
      /\.(test|spec)\.[a-z]+$/.test(base) || /^test_.*\.py$/.test(base) || /_test\.py$/.test(base) || base === "conftest.py";
    return testDir || testName ? "test-candidate" : "source";
  }
  return "other";
}
