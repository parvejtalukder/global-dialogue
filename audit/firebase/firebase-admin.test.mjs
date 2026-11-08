// Firebase Admin credential loading (MOCKED firebase; NO network, NO credentials).
import {
  createFirebaseAdmin,
  parseServiceAccount,
  normalizePrivateKey,
  FirebaseConfigError,
} from "../../src/lib/server/firebase-admin.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

const mkFirebase = () => {
  const apps = [];
  const calls = { cert: [], init: [], adc: 0 };
  const mod = {
    getApps: () => apps,
    initializeApp: (opts) => {
      calls.init.push(opts);
      const app = { name: "app", options: opts };
      apps.push(app);
      return app;
    },
    cert: (sa) => {
      calls.cert.push(sa);
      return { kind: "cert", sa };
    },
    applicationDefault: () => {
      calls.adc += 1;
      return { kind: "adc" };
    },
    getAuth: (app) => ({ app, verifyIdToken: async (t) => ({ uid: "mock-uid", token: t }) }),
  };
  return { mod, calls, apps };
};

const goodAccount = {
  type: "service_account",
  project_id: "proj-123",
  client_email: "sa@proj.iam.gserviceaccount.com",
  private_key: "-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----\n",
};

const main = () => {
  // 1. Valid JSON credentials -> cert(), never ADC, never a file.
  {
    const { mod, calls } = mkFirebase();
    const admin = createFirebaseAdmin(mod, {
      FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify(goodAccount),
    });
    const app = admin.getFirebaseApp();
    ok("valid JSON uses cert() and not ADC", calls.cert.length === 1 && calls.adc === 0);
    ok("initializeApp receives a cert credential", calls.init[0].credential.kind === "cert");
    ok("getAdminAuth binds to that app", admin.getAdminAuth().app === app);
  }

  // 2. Private-key newline handling.
  {
    const parsed = parseServiceAccount(JSON.stringify(goodAccount));
    ok(
      "escaped newline in JSON becomes a REAL newline",
      parsed.private_key.includes("\n") && !parsed.private_key.includes("\\n")
    );
    ok("literal backslash-n is normalized to a real newline", normalizePrivateKey("l1\\nl2") === "l1\nl2");
    ok("already-real newlines are left intact", normalizePrivateKey("l1\nl2") === "l1\nl2");
    const { mod, calls } = mkFirebase();
    createFirebaseAdmin(mod, { FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify(goodAccount) }).getFirebaseApp();
    ok("cert() receives a key with real newlines", calls.cert[0].private_key.includes("\n"));
  }

  // 3. Malformed JSON.
  {
    const { mod, calls } = mkFirebase();
    let err = null;
    try {
      createFirebaseAdmin(mod, { FIREBASE_SERVICE_ACCOUNT_JSON: "{not json" }).getFirebaseApp();
    } catch (e) {
      err = e;
    }
    ok(
      "malformed JSON throws a typed config error",
      err instanceof FirebaseConfigError && err.code === "firebase_config_invalid_json"
    );
    ok("malformed JSON does NOT fall back to ADC/file", calls.adc === 0 && calls.init.length === 0);
  }

  // 4/5. Field validation.
  {
    let err = null;
    try {
      parseServiceAccount(JSON.stringify({ ...goodAccount, type: "authorized_user" }));
    } catch (e) {
      err = e;
    }
    ok("wrong type is rejected", err?.code === "firebase_config_wrong_type");

    for (const field of ["project_id", "client_email", "private_key"]) {
      const acct = { ...goodAccount };
      delete acct[field];
      let e1 = null;
      try {
        parseServiceAccount(JSON.stringify(acct));
      } catch (e) {
        e1 = e;
      }
      ok(`missing ${field} is rejected`, e1?.code === "firebase_config_missing_field");
    }

    let e2 = null;
    try {
      parseServiceAccount(JSON.stringify({ ...goodAccount, private_key: "   " }));
    } catch (e) {
      e2 = e;
    }
    ok("blank private_key is rejected", e2?.code === "firebase_config_missing_field");

    let e3 = null;
    try {
      parseServiceAccount("123");
    } catch (e) {
      e3 = e;
    }
    ok("non-object JSON is rejected", e3?.code === "firebase_config_invalid_shape");
  }

  // 6. Present-but-invalid never silently falls back.
  {
    const { mod, calls } = mkFirebase();
    let threw = false;
    try {
      createFirebaseAdmin(mod, {
        FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({ type: "service_account" }),
      }).getFirebaseApp();
    } catch {
      threw = true;
    }
    ok("invalid-but-present config throws and never falls back to ADC", threw && calls.adc === 0);
  }

  // 7. Absent -> applicationDefault (local dev).
  {
    const { mod, calls } = mkFirebase();
    createFirebaseAdmin(mod, {}).getFirebaseApp();
    ok("absent variable uses applicationDefault", calls.adc === 1 && calls.cert.length === 0);
    ok("ADC credential is passed to initializeApp", calls.init[0].credential.kind === "adc");
  }

  // 8. Blank / whitespace-only is treated as absent.
  {
    const { mod, calls } = mkFirebase();
    createFirebaseAdmin(mod, { FIREBASE_SERVICE_ACCOUNT_JSON: "   " }).getFirebaseApp();
    ok("blank value is treated as absent (ADC)", calls.adc === 1);
  }

  // 9. Lazy init + reuse.
  {
    const { mod, calls } = mkFirebase();
    const admin = createFirebaseAdmin(mod, {
      FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify(goodAccount),
    });
    const a1 = admin.getFirebaseApp();
    const a2 = admin.getFirebaseApp();
    ok("repeated getFirebaseApp reuses one app", a1 === a2 && calls.init.length === 1 && calls.cert.length === 1);
  }
  {
    const { mod, calls, apps } = mkFirebase();
    apps.push({ name: "existing" });
    const app = createFirebaseAdmin(mod, {
      FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify(goodAccount),
    }).getFirebaseApp();
    ok(
      "an existing initialized app is reused (no new init/cert/ADC)",
      app.name === "existing" && calls.init.length === 0 && calls.cert.length === 0 && calls.adc === 0
    );
  }
  {
    const { mod, calls } = mkFirebase();
    createFirebaseAdmin(mod, {});
    ok("construction is lazy (nothing initialized until first use)", calls.init.length === 0 && calls.adc === 0);
  }

  console.log(out.join("\n"));
  console.log(`SUMMARY firebase-admin (mocked): N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

main();

