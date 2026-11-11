// Test-only module loader: resolves the project's "@/..." aliases for plain Node and stubs
// the network fetch module, so the REAL hook source can be executed (no bundler, no DOM).
import { pathToFileURL } from "node:url";
import { resolve as resolvePath } from "node:path";

const ROOT = pathToFileURL(`${process.cwd()}/`).href;
const STUB = "test-stub:apiFetch";

export const resolve = async (specifier, context, nextResolve) => {
  if (specifier === "@/utils/apiFetch") return { url: STUB, shortCircuit: true, format: "module" };
  if (specifier.startsWith("@/")) {
    // The project alias maps to ./src/
    return { url: new URL(`src/${specifier.slice(2)}.js`, ROOT).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
};

export const load = async (url, context, nextLoad) => {
  if (url === STUB) {
    return {
      format: "module",
      shortCircuit: true,
      source: `export default (...args) => globalThis.__apiFetchStub(...args);`,
    };
  }
  // Debug aid: expose created pipelines so a test can inspect their internal snapshot.
  if (url.endsWith("/src/lib/client/voice/livePipeline.js")) {
    const result = await nextLoad(url, context);
    const source = `${result.source.toString()}
if (globalThis.__capturePipelines) {
  const original = createLivePipeline;
  globalThis.__pipelines = globalThis.__pipelines || [];
}`;
    return { ...result, source };
  }
  return nextLoad(url, context);
};
