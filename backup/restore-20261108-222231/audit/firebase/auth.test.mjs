// Firebase token verification: config-vs-token classification (MOCKED; NO network).
import { createVerifyFirebaseToken, isFirebaseConfigError } from "../../src/lib/server/auth.js";
import { FirebaseConfigError } from "../../src/lib/server/firebase-admin.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

const req = (token) => ({
  headers: {
    get: (k) => (String(k).toLowerCase() === "authorization" && token ? `Bearer ${token}` : null),
  },
});
const mkLogger = () => {
  const logs = { error: [], warn: [] };
  return { logs, logger: { error: (...a) => logs.error.push(a), warn: (...a) => logs.warn.push(a) } };
};
const caught = async (fn) => {
  try {
    await fn();
    return null;
  } catch (e) {
    return e;
  }
};
const verifierThrowing = (err) =>
  createVerifyFirebaseToken({
    getAdminAuth: () => ({
      verifyIdToken: async () => {
        throw err;
      },
    }),
    logger: mkLogger().logger,
  });

const main = async () => {
  // ---- happy path ----------------------------------------------------------
  {
    const verify = createVerifyFirebaseToken({
      getAdminAuth: () => ({ verifyIdToken: async (t) => ({ uid: "u1", token: t }) }),
      logger: mkLogger().logger,
    });
    const decoded = await verify(req("good-token"));
    ok("a valid token resolves the decoded user", decoded.uid === "u1");
  }

  // ---- missing bearer ------------------------------------------------------
  {
    const verify = createVerifyFirebaseToken({
      getAdminAuth: () => ({ verifyIdToken: async () => ({}) }),
      logger: mkLogger().logger,
    });
    const e = await caught(() => verify(req(null)));
    ok("missing bearer token -> 401 Authentication required", e?.status === 401 && /Authentication required/.test(e.message));
  }

  // ---- CONFIG failure while resolving Admin -> 503 (never 401) -------------
  {
    const secret = "-----BEGIN PRIVATE KEY-----SUPERSECRET123";
    const { logs, logger } = mkLogger();
    const verify = createVerifyFirebaseToken({
      getAdminAuth: () => {
        const err = new FirebaseConfigError("firebase_config_invalid_json", secret);
        throw err;
      },
      logger,
    });
    const e = await caught(() => verify(req("t")));
    ok("config failure while resolving Admin -> 503 (not 401)", e?.status === 503);
    ok("503 message is sanitized", /temporarily unavailable/i.test(e.message));
    ok("config error is logged by CODE only", logs.error.length === 1 && logs.error[0][1] === "firebase_config_invalid_json");
    ok(
      "no secret / key material leaked to logs",
      !JSON.stringify(logs).includes("SUPERSECRET") && !JSON.stringify(logs).includes("PRIVATE KEY")
    );
  }

  // ---- ENOENT (missing credential FILE) during verify -> 503 ---------------
  {
    const { logs, logger } = mkLogger();
    const verify = createVerifyFirebaseToken({
      getAdminAuth: () => ({
        verifyIdToken: async () => {
          const err = new Error("ENOENT: no such file or directory, open './serviceAccountKey.json'");
          err.code = "ENOENT";
          throw err;
        },
      }),
      logger,
    });
    const e = await caught(() => verify(req("t")));
    ok("ENOENT (missing credential file) -> 503 (not a false 401)", e?.status === 503);
    ok("ENOENT file path is NOT written to logs", !/serviceAccountKey/.test(JSON.stringify(logs)));
  }

  // ---- classification helpers ---------------------------------------------
  ok("nested cause ENOENT is a config error", isFirebaseConfigError({ code: "app/invalid-credential", cause: { code: "ENOENT" } }) === true);
  ok("firebase_config codes are config errors", isFirebaseConfigError({ code: "firebase_config_wrong_type" }) === true);
  ok("app/no-app is a config error", isFirebaseConfigError({ code: "app/no-app" }) === true);
  ok("an expired-token code is NOT a config error", isFirebaseConfigError({ code: "auth/id-token-expired" }) === false);

  // ---- invalid / expired tokens -> 401 ------------------------------------
  for (const code of ["auth/id-token-expired", "auth/id-token-revoked", "auth/argument-error", "auth/user-disabled"]) {
    const err = new Error("bad token");
    err.code = code;
    const e = await caught(() => verifierThrowing(err)(req("t")));
    ok(`${code} -> 401 Invalid or expired token`, e?.status === 401 && /Invalid or expired token/.test(e.message));
  }
  {
    const e = await caught(() => verifierThrowing(new Error("no code"))(req("t")));
    ok("uncoded token error -> 401", e?.status === 401);
  }

  // ---- config error surfaced FROM verifyIdToken -> 503 ---------------------
  {
    const err = new Error("x");
    err.code = "app/invalid-credential";
    const e = await caught(() => verifierThrowing(err)(req("t")));
    ok("app/invalid-credential from verify -> 503", e?.status === 503);
  }

  // ---- token failures log the code only ------------------------------------
  {
    const { logs, logger } = mkLogger();
    const verify = createVerifyFirebaseToken({
      getAdminAuth: () => ({
        verifyIdToken: async () => {
          const err = new Error("expired");
          err.code = "auth/id-token-expired";
          throw err;
        },
      }),
      logger,
    });
    await caught(() => verify(req("SECRET-TOKEN-VALUE")));
    ok("token failure logs the code only (no token value)", logs.warn.length === 1 && logs.warn[0][1] === "auth/id-token-expired");
    ok("token value is never logged", !JSON.stringify(logs).includes("SECRET-TOKEN-VALUE"));
  }

  console.log(out.join("\n"));
  console.log(`SUMMARY firebase-auth (mocked): N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

main();
