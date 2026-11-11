// Minimal in-memory Mongo mock for testing the live service WITHOUT a database.
// Supports the operations the service uses: findOneAndUpdate (with $set,
// $setOnInsert, upsert, returnDocument:"after"), findOne, find().sort().limit()
// .toArray(), updateMany. Query matcher supports equality (incl. dotted paths),
// $lt/$lte/$gt/$gte (numbers & Dates), $in, $ne.
import { ObjectId } from "mongodb";

const isId = (v) => v && typeof v === "object" && typeof v.toHexString === "function";
const getPath = (obj, path) =>
  path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
const setPath = (obj, path, value) => {
  const parts = path.split(".");
  let o = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (typeof o[parts[i]] !== "object" || o[parts[i]] === null) o[parts[i]] = {};
    o = o[parts[i]];
  }
  o[parts[parts.length - 1]] = value;
};
const eq = (a, b) => {
  if (isId(a) || isId(b)) return String(a) === String(b);
  if (a instanceof Date || b instanceof Date) return new Date(a).getTime() === new Date(b).getTime();
  return a === b;
};
const cmp = (a, b) => {
  // MongoDB BSON ordering: a MISSING field is null, and null sorts BEFORE numbers/dates.
  // The mock must agree, otherwise a guard like `{ "translation.attempt": { $lt: 5 } }` would
  // wrongly reject a legacy document that has no such field.
  if (a === undefined || a === null) return -1;
  if (b === undefined || b === null) return 1;
  if (a instanceof Date || b instanceof Date) return new Date(a).getTime() - new Date(b).getTime();
  return a - b;
};
const matchCond = (actual, cond) => {
  if (cond && typeof cond === "object" && !(cond instanceof Date) && !isId(cond) && !Array.isArray(cond)) {
    for (const [op, val] of Object.entries(cond)) {
      if (op === "$exists") {
        if (Boolean(val) !== (actual !== undefined)) return false;
      } else if (op === "$lt" && !(cmp(actual, val) < 0)) return false;
      else if (op === "$lte" && !(cmp(actual, val) <= 0)) return false;
      else if (op === "$gt" && !(cmp(actual, val) > 0)) return false;
      else if (op === "$gte" && !(cmp(actual, val) >= 0)) return false;
      else if (op === "$in" && !val.some((x) => eq(actual, x))) return false;
      else if (op === "$ne" && eq(actual, val)) return false;
      else if (op === "$eq" && !eq(actual, val)) return false;
      else if (!op.startsWith("$")) return false;
    }
    return true;
  }
  return eq(actual, cond);
};
const matches = (doc, filter) =>
  Object.entries(filter).every(([k, v]) =>
    k === "$or" ? v.some((sub) => matches(doc, sub)) : matchCond(getPath(doc, k), v)
  );
const applyUpdate = (doc, update, isInsert) => {
  if (isInsert && update.$setOnInsert) {
    for (const [k, v] of Object.entries(update.$setOnInsert)) setPath(doc, k, v);
  }
  if (update.$set) for (const [k, v] of Object.entries(update.$set)) setPath(doc, k, v);
  if (update.$inc)
    for (const [k, v] of Object.entries(update.$inc))
      setPath(doc, k, (getPath(doc, k) || 0) + v);
};

class MockCollection {
  constructor() {
    this.docs = [];
  }
  async findOne(filter) {
    return this.docs.find((d) => matches(d, filter)) ?? null;
  }
  async insertOne(doc) {
    const d = { _id: doc._id ?? new ObjectId(), ...doc };
    this.docs.push(d);
    return { insertedId: d._id };
  }
  async updateMany(filter, update) {
    let n = 0;
    for (const d of this.docs) {
      if (matches(d, filter)) {
        applyUpdate(d, update, false);
        n++;
      }
    }
    return { modifiedCount: n };
  }
  async findOneAndUpdate(filter, update, opts = {}) {
    const idx = this.docs.findIndex((d) => matches(d, filter));
    if (idx === -1) {
      if (opts.upsert) {
        const base = {};
        applyUpdate(base, update, true);
        const d = { _id: base._id ?? new ObjectId(), ...base };
        this.docs.push(d);
        return d;
      }
      return null;
    }
    const doc = this.docs[idx];
    applyUpdate(doc, update, false);
    return doc;
  }
  find(filter) {
    const arr = this.docs.filter((d) => matches(d, filter));
    return {
      sort() {
        return this;
      },
      limit() {
        return this;
      },
      async toArray() {
        return arr;
      },
    };
  }
  async deleteOne(filter) {
    const idx = this.docs.findIndex((d) => matches(d, filter));
    if (idx === -1) return { deletedCount: 0 };
    this.docs.splice(idx, 1);
    return { deletedCount: 1 };
  }
  async deleteMany(filter) {
    const before = this.docs.length;
    for (let i = this.docs.length - 1; i >= 0; i--) {
      if (matches(this.docs[i], filter)) this.docs.splice(i, 1);
    }
    return { deletedCount: before - this.docs.length };
  }
  async countDocuments(filter) {
    return this.docs.filter((d) => matches(d, filter)).length;
  }
}

export function createMockDB() {
  const cols = {};
  return {
    collection(name) {
      if (!cols[name]) cols[name] = new MockCollection();
      return cols[name];
    },
    _col(name) {
      return cols[name];
    },
  };
}
