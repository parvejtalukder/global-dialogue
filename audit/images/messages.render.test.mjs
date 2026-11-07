// Rendering + history/socket consistency tests (pure client helpers).
import {
  resolveImageSources,
  uniqueMessages,
  mergeMessages,
} from "../../src/lib/client/messages.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

// 1. resolveImageSources handles legacy string, object, and missing values.
ok("string image resolves to same thumb+full", (() => {
  const s = resolveImageSources({ imageMessage: "https://x/a.jpg" });
  return s && s.url === "https://x/a.jpg" && s.thumbnailUrl === "https://x/a.jpg";
})());
ok("object uses explicit thumbnail", (() => {
  const s = resolveImageSources({ imageMessage: { url: "u", thumbnailUrl: "t" } });
  return s && s.url === "u" && s.thumbnailUrl === "t";
})());
ok("object without thumbnail falls back to url", (() => {
  const s = resolveImageSources({ imageMessage: { url: "u" } });
  return s && s.thumbnailUrl === "u";
})());
ok("no image returns null", resolveImageSources({ imageMessage: null }) === null);
ok("image object without url returns null", resolveImageSources({ imageMessage: { publicId: "x" } }) === null);

// 2. Socket + response de-duplication (history/socket consistency).
{
  const base = [{ _id: "m1", createdAt: "2024-01-01T00:00:00Z" }];
  const again = uniqueMessages(base, { _id: "m1" });
  ok("duplicate _id is ignored (same as history)", again === base);
  const added = uniqueMessages(base, { _id: "m2" });
  ok("new _id is appended once", added.length === 2 && added[1]._id === "m2");
  ok("missing _id is ignored", uniqueMessages(base, {}) === base);
}

// 3. mergeMessages keeps the image message and orders by time.
{
  const history = [
    { _id: "m1", createdAt: "2024-01-01T00:00:00Z" },
    { _id: "m3", createdAt: "2024-01-03T00:00:00Z" },
  ];
  const live = [
    { _id: "m2", createdAt: "2024-01-02T00:00:00Z", imageMessage: { url: "u", thumbnailUrl: "t" } },
    { _id: "m3", createdAt: "2024-01-03T00:00:00Z", liveState: "final" },
  ];
  const merged = mergeMessages(history, live);
  ok("merge de-duplicates by _id", merged.length === 3);
  ok("merge is time-ordered", merged.map((m) => m._id).join(",") === "m1,m2,m3");
  const image = merged.find((m) => m._id === "m2");
  ok("image message survives merge and is renderable", Boolean(resolveImageSources(image)?.url));
}

console.log(out.join("\n"));
console.log(`SUMMARY messages.render: N=${pass + fail} pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
