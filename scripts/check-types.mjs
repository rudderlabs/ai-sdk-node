// Type-checks an ESM and a CommonJS consumer of every entry point against the built declarations
// with skipLibCheck off, as an app would. stripInternal removes @internal members from dist, so a
// public type built from one (such as a Pick of its key) breaks only there. Run after `npm run build`.
import ts from 'typescript';

const program = ts.createProgram(['test/types/consumer.mts', 'test/types/consumer.cts'], {
  target: ts.ScriptTarget.ES2024,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  types: ['node'],
  strict: true,
  skipLibCheck: false,
  noEmit: true,
});
// Some peers' own declarations (Mastra, Google ADK, OpenAI Agents) fail lib checks: check ours only.
const ours = program.getSourceFiles().filter((f) => !f.fileName.includes('/node_modules/'));
const checked = ours.filter((f) => /\/dist\/[^/]+\.d\.[cm]ts$/.test(f.fileName)).length;
const diagnostics = [
  ...program.getOptionsDiagnostics(),
  ...program.getGlobalDiagnostics(),
  ...ours.flatMap((f) => [
    ...program.getSyntacticDiagnostics(f),
    ...program.getSemanticDiagnostics(f),
  ]),
];
if (diagnostics.length) {
  console.error(
    ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCanonicalFileName: (f) => f,
      getCurrentDirectory: () => process.cwd(),
      getNewLine: () => '\n',
    }),
  );
  process.exit(1);
}
console.log(`consumer type-checks against ${checked} built declaration files: OK`);
