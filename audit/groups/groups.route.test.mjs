// Group API ROUTE MATCHING (real Next.js matchers). A service-only test cannot
// catch a catch-all pattern that fails to match the BASE path, so this asserts
// the framework-level match for /api/groups AND for nested endpoints.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import routeRegexMod from "next/dist/shared/lib/router/utils/route-regex.js";
import routeMatcherMod from "next/dist/shared/lib/router/utils/route-matcher.js";

const { getRouteRegex } = routeRegexMod;
const { getRouteMatcher } = routeMatcherMod;

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

const base = "/api/groups";
const nested = [
  `${base}/abc`,
  `${base}/abc/turns`,
  `${base}/abc/turns/1/finalize`,
  `${base}/abc/join-requests`,
  `${base}/abc/hands`,
  `${base}/abc/floor/end`,
];
const match = (pattern, p) => getRouteMatcher(getRouteRegex(pattern))(p);

const here = dirname(fileURLToPath(import.meta.url));
const groupsApi = join(here, "..", "..", "src", "app", "api", "groups");

// --- reproduce the DEFECT: a REQUIRED catch-all misses the base path ---------
ok(
  "required catch-all [...path] does NOT match /api/groups (the defect)",
  match("/api/groups/[...path]", base) === false
);

// --- the FIX: OPTIONAL catch-all matches the base path ----------------------
const baseMatch = match("/api/groups/[[...path]]", base);
ok("optional catch-all [[...path]] matches /api/groups (base)", baseMatch !== false);
ok(
  "base match yields an empty path array (route defaults path=[])",
  baseMatch !== false && (baseMatch.path ?? []).length === 0
);

// --- nested endpoints still match, with correct params -----------------------
for (const p of nested) {
  const m = match("/api/groups/[[...path]]", p);
  ok(
    `optional catch-all matches ${p} with path=["abc", ...]`,
    m !== false && Array.isArray(m.path) && m.path[0] === "abc"
  );
  ok(`required catch-all also matches ${p}`, match("/api/groups/[...path]", p) !== false);
}

// --- filesystem: the route lives under the OPTIONAL catch-all directory -------
ok(
  "route exists at src/app/api/groups/[[...path]]/route.js",
  existsSync(join(groupsApi, "[[...path]]", "route.js"))
);
ok(
  "no route remains at the old src/app/api/groups/[...path]/route.js",
  !existsSync(join(groupsApi, "[...path]", "route.js"))
);

console.log(out.join("\n"));
console.log(`SUMMARY groups.route (next matcher): N=${pass + fail} pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
