// Shared harness for group-service tests (MOCKED db/translate/io; no services).
import { createMockDB } from "../voice/mockdb.mjs";
import { createGroupService } from "../../src/lib/server/groups.js";

let pass = 0;
let fail = 0;
const out = [];
export const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};
export const report = (label) => {
  console.log(out.join("\n"));
  console.log(`SUMMARY ${label}: N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

export const mk = (options = {}) => {
  const db = createMockDB();
  const emissions = [];
  const io = {
    to: (room) => ({ emit: (event, payload) => emissions.push({ room, event, payload }) }),
    in: (room) => ({ socketsLeave: (r) => emissions.push({ room, socketsLeave: r }) }),
  };
  const translateCalls = [];
  let failFor = null;
  const translateText = async (text, src, tgt, opts = {}) => {
    translateCalls.push({ text, src, tgt, mode: opts.mode });
    if (failFor && tgt === failFor) {
      const error = new Error("provider boom");
      error.code = "provider_http";
      throw error;
    }
    return `T[${tgt}:${opts.mode}]:${text}`;
  };
  const svc = createGroupService({
    getDB: async () => db,
    translateText,
    getIO: () => io,
    now: options.now || (() => new Date()),
    runTranslation: options.runTranslation,
    rateLimit: options.rateLimit,
  });
  const usersCol = () => db.collection("users");
  const mkUser = async ({
    role = "reader",
    language = "en",
    displayName = "User",
    firebaseUid,
  } = {}) => {
    const col = usersCol();
    const id = (
      await col.insertOne({
        role,
        language,
        displayName,
        firebaseUid: firebaseUid || `f-${Math.random().toString(36).slice(2, 9)}`,
        photoURL: null,
      })
    ).insertedId;
    return col.findOne({ _id: id });
  };
  const asAdmin = () => mkUser({ role: "admin", displayName: "SysAdmin", language: "en" });
  const expectStatus = async (fn, status) => {
    try {
      await fn();
      return false;
    } catch (error) {
      return error?.status === status;
    }
  };
  return {
    db,
    svc,
    emissions,
    translateCalls,
    mkUser,
    asAdmin,
    expectStatus,
    setFailFor: (l) => {
      failFor = l;
    },
  };
};
