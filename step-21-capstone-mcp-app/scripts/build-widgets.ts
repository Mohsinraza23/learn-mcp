// Builds the MCP Apps widgets in widgets/ into self-contained HTML, and writes
// them into src/widgets/html.generated.ts for the Worker to serve as ui://
// resources (src/widgets/resources.ts).
//
//   npm run build:widgets
//
// Runs before dev, test, typecheck and deploy (see package.json), so the
// Worker can never ship widgets older than their source.
//
// Why one self-contained file per widget: the host renders a widget in a
// sandboxed iframe whose Content Security Policy blocks scripts and styles
// from anywhere else, CDNs included. So React, the ext-apps runtime, our code
// and our CSS are all inlined into the one HTML document (vite-plugin-singlefile).
//
// Why a generated .ts file rather than reading files at run time: a Worker has
// no file system. Importing the HTML as string constants puts it in the
// Worker's bundle, with no second bundler step. The file is git-ignored
// (build output), and rebuilt by every script that needs it.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const STEP = fileURLToPath(new URL("..", import.meta.url).href);
const WIDGETS_DIR = join(STEP, "widgets");
const OUT_DIR = join(STEP, "dist", "widgets");
const GENERATED = join(STEP, "src", "widgets", "html.generated.ts");

// The widgets to build: one folder each under widgets/, with an index.html.
// src/widgets/resources.ts serves each one under its own ui:// URI.
// The four screens of NOTES.md, section 5 (src/widgets/resources.ts).
export const WIDGET_NAMES: readonly string[] = ["stock-table", "kpi-dashboard", "reorder-form", "po-card"];

// A widget bigger than this fails the build. Each one carries its own copy of
// React and the ext-apps runtime, so ~500 KB is normal; well past that means
// something large was pulled in by mistake.
const MAX_BYTES = 900_000;

// Widgets show text the server didn't write (customer and product names), so
// they must only ever put it on the page as text. React does that for anything
// in {braces}. These escape hatches would put it on the page as HTML or code,
// so they are refused anywhere in the widgets' own source. (The bundled React
// uses innerHTML internally, so only our source is checked, not the output.)
const BANNED = [
  { pattern: /dangerouslySetInnerHTML/, why: "renders text as HTML" },
  { pattern: /\.(innerHTML|outerHTML)\b/, why: "renders text as HTML" },
  { pattern: /insertAdjacentHTML/, why: "renders text as HTML" },
  { pattern: /document\.write/, why: "renders text as HTML" },
  { pattern: /\beval\s*\(|new Function\s*\(/, why: "runs text as code" },
  { pattern: /window\.openai/, why: "is ChatGPT-only; use the standard App API" },
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(tsx?|html)$/.test(name) ? [path] : [];
  });
}

function checkSources(): void {
  const problems: string[] = [];
  for (const file of sourceFiles(WIDGETS_DIR)) {
    // The rendering tests may name the banned patterns in their checks.
    if (file.includes(`${join("widgets", "test")}`)) continue;
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, index) => {
      for (const { pattern, why } of BANNED) {
        if (pattern.test(line)) problems.push(`${relative(STEP, file)}:${index + 1}: ${pattern.source} ${why}`);
      }
    });
  }
  if (problems.length > 0) {
    throw new Error(`Widget source uses something that isn't allowed:\n${problems.join("\n")}`);
  }
}

// A built widget may load nothing from outside itself: the iframe's CSP would
// block it, and the widget would render blank.
function checkSelfContained(name: string, html: string): void {
  if (/<script[^>]+\bsrc=/i.test(html)) throw new Error(`${name}: a <script src> survived the build; it must be inlined.`);
  if (/<link[^>]+rel=["']?stylesheet/i.test(html)) throw new Error(`${name}: a stylesheet <link> survived the build; it must be inlined.`);
  if (html.length > MAX_BYTES) throw new Error(`${name}: ${html.length} bytes is over the ${MAX_BYTES}-byte budget.`);
}

async function buildWidget(name: string): Promise<string> {
  await build({
    configFile: false,
    root: join(WIDGETS_DIR, name),
    logLevel: "warn",
    plugins: [viteSingleFile()],
    // React's automatic JSX runtime, as in widgets/tsconfig.json.
    oxc: { jsx: { runtime: "automatic", importSource: "react" } },
    // One copy of Zod, as in vite.config.ts: ext-apps imports "zod/v4", and
    // the shared tool schemas in src/ import "zod".
    resolve: { alias: { "zod/v4": "zod" } },
    build: {
      outDir: join(OUT_DIR, name),
      emptyOutDir: true,
      target: "es2022",
      reportCompressedSize: false,
    },
  });
  const html = readFileSync(join(OUT_DIR, name, "index.html"), "utf8");
  checkSelfContained(name, html);
  return html;
}

checkSources();
const built: Record<string, string> = {};
for (const name of WIDGET_NAMES) {
  built[name] = await buildWidget(name);
  console.log(`${name}: ${(built[name].length / 1024).toFixed(0)} KB`);
}

writeFileSync(
  GENERATED,
  `// Generated by scripts/build-widgets.ts from widgets/. Don't edit: run npm run build:widgets.\n` +
    `// Git-ignored: it is build output.\n` +
    `export const WIDGET_HTML: Readonly<Record<string, string>> = ${JSON.stringify(built, null, 2)};\n`,
);
console.log(`Wrote ${relative(STEP, GENERATED)}`);
