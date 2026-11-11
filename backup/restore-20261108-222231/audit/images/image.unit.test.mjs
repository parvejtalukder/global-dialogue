// Image helper unit tests (pure; no services).
import {
  detectImageType,
  validateImageBuffer,
  withTransform,
  buildThumbnailUrl,
  buildDisplayUrl,
  sanitizeImageAsset,
  MESSAGE_IMAGE_MAX_BYTES,
  PROFILE_IMAGE_MAX_BYTES,
} from "../../src/lib/server/image.js";
import { IMAGE_MAX_BYTES, IMAGE_MAX_MB } from "../../src/lib/shared/limits.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]);
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(8),
]);
const webp = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.alloc(4),
  Buffer.from("WEBP"),
  Buffer.alloc(8),
]);
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

// 1. Magic-byte detection of the ACTUAL content.
ok("detect jpeg", detectImageType(jpeg) === "image/jpeg");
ok("detect png", detectImageType(png) === "image/png");
ok("detect webp", detectImageType(webp) === "image/webp");
ok("reject svg", detectImageType(svg) === null);
ok("reject too-short", detectImageType(Buffer.from([0xff])) === null);

// 2. Buffer validation (size + content), SVG and others rejected.
ok("empty rejected", validateImageBuffer(Buffer.alloc(0)).reason === "empty");
ok(
  "too large rejected",
  validateImageBuffer(Buffer.alloc(MESSAGE_IMAGE_MAX_BYTES + 1)).reason === "too_large"
);
ok("unsupported rejected", validateImageBuffer(svg).reason === "unsupported");
{
  const v = validateImageBuffer(png);
  ok("valid png accepted", v.ok === true && v.type === "image/png");
}

// 3. Safe delivery transformations.
const url = "https://res.cloudinary.com/demo/image/upload/v1699999999/kki/messages/x.jpg";
ok(
  "withTransform inserts after /upload/",
  withTransform(url, "w_480") ===
    "https://res.cloudinary.com/demo/image/upload/w_480/v1699999999/kki/messages/x.jpg"
);
ok("withTransform leaves non-cloudinary url", withTransform("https://x/y.jpg", "w_1") === "https://x/y.jpg");
ok("thumbnail url is optimized + bounded", /f_auto,q_auto,c_limit,w_480/.test(buildThumbnailUrl(url)));
ok("display url is bounded", /c_limit,w_1024/.test(buildDisplayUrl(url)));

// 4. Sanitisation drops original filename/metadata.
{
  const stored = sanitizeImageAsset({
    secure_url: url,
    public_id: "kki/messages/x",
    width: 800,
    height: 600,
    format: "jpg",
    bytes: 12345,
    original_filename: "IMG_0001.jpg", // must NOT be forwarded
    etag: "abc",
  });
  ok("keeps safe fields", stored.publicId === "kki/messages/x" && stored.width === 800);
  ok("drops original filename", stored.original_filename === undefined);
  ok("derives thumbnail url", typeof stored.thumbnailUrl === "string" && stored.thumbnailUrl.length > 0);
}

// 5. The shared limit is exactly 4,000,000 bytes; boundaries are exact.
ok(
  "shared limit is exactly 4,000,000 bytes",
  MESSAGE_IMAGE_MAX_BYTES === 4000000 &&
    PROFILE_IMAGE_MAX_BYTES === 4000000 &&
    IMAGE_MAX_BYTES === 4000000
);
ok("shared MB label is 4", IMAGE_MAX_MB === 4);
{
  const atLimit = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(MESSAGE_IMAGE_MAX_BYTES - 8),
  ]);
  const overLimit = Buffer.concat([atLimit, Buffer.alloc(1)]);
  ok("exactly at the limit is accepted", validateImageBuffer(atLimit).ok === true);
  ok("one byte over the limit is rejected", validateImageBuffer(overLimit).reason === "too_large");
}

console.log(out.join("\n"));
console.log(`SUMMARY image.unit: N=${pass + fail} pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
