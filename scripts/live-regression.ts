import { readFile } from "node:fs/promises";
import { PiRunner } from "../server/piRunner.ts";
import { assertRegressionOutput, type RegressionCaseDefinition, type RegressionCaseSummary } from "./regressionHarness.ts";

type RegressionConfig = { cases: RegressionCaseDefinition[] };

const configPath = process.env.QUERYMIND_REGRESSION_CASES_FILE;
if (!configPath) throw new Error("QUERYMIND_REGRESSION_CASES_FILE is required");
const config = JSON.parse(await readFile(configPath, "utf8")) as RegressionConfig;
if (!Array.isArray(config.cases) || !config.cases.length) throw new Error("Regression case file must contain a non-empty cases array");

const summaries: RegressionCaseSummary[] = [];
for (const definition of config.cases) {
  const runner = new PiRunner();
  const startedTools: string[] = [];
  try {
    const output = await runner.run(definition.question, {
      onToolStart: (tool) => startedTools.push(tool),
      onToolResult: () => {},
    }).catch(() => { throw new Error("Regression run failed: " + definition.name); });
    summaries.push(assertRegressionOutput(definition, { ...output, startedTools }));
  } finally {
    await runner.close();
  }
}

console.log(JSON.stringify({ cases: summaries.length, summaries }, null, 2));
