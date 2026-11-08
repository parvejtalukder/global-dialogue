// Bundler-opaque OPTIONAL dependency loader.
//
// Optional packages (e.g. `redis`, `@vercel/functions`) must never be resolved at
// build time: when they are not installed the feature must degrade gracefully
// instead of failing the build. A `new Function` indirection keeps static
// analysis (Turbopack/webpack) from trying to resolve the specifier.
export const loadOptional = (specifier) => {
  const dynamicImport = new Function("specifier", "return import(specifier)");
  return dynamicImport(specifier);
};
