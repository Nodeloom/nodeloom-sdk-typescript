// Loads the built package the way apps do, with import and with require.
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
for (const part of ["", "/integrations/anthropic", "/integrations/langchain"]) {
  const name = `@nodeloom/sdk${part}`;
  for (const [how, loaded] of [["import", await import(name)], ["require", require(name)]]) {
    if (Object.keys(loaded).length === 0) throw new Error(`${how} of ${name} gives nothing`);
    console.log(`${how} of ${name} works`);
  }
}
