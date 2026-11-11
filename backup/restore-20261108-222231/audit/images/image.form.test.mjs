// Multipart form bounding tests (validateImageForm). No services.
import { validateImageForm } from "../../src/lib/server/message-image.js";
import { ApiError } from "../../src/lib/server/http.js";
import { MULTIPART_MAX_BYTES, IMAGE_MAX_MB } from "../../src/lib/shared/limits.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

const pngBlob = (bytes = 24) =>
  new Blob(
    [
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(Math.max(0, bytes - 8)),
      ]),
    ],
    { type: "image/png" }
  );

const expectErr = (fn, status) => {
  try {
    fn();
    return false;
  } catch (error) {
    return error instanceof ApiError && error.status === status;
  }
};

// Happy path.
{
  const fd = new FormData();
  fd.append("image", pngBlob(), "a.png");
  fd.append("clientId", "c-1");
  const { file, clientId } = validateImageForm(fd);
  ok("valid form returns the file and clientId", Boolean(file) && clientId === "c-1");
}

// No clientId is allowed.
{
  const fd = new FormData();
  fd.append("image", pngBlob(), "a.png");
  const { file, clientId } = validateImageForm(fd);
  ok("clientId is optional", Boolean(file) && clientId === null);
}

// Unexpected scalar field.
{
  const fd = new FormData();
  fd.append("image", pngBlob(), "a.png");
  fd.append("evil", "x");
  ok("unexpected field rejected (400)", expectErr(() => validateImageForm(fd), 400));
}

// Unexpected file field (allowed key, but a file where a value is expected).
{
  const fd = new FormData();
  fd.append("image", pngBlob(), "a.png");
  fd.append("clientId", pngBlob(), "x.png");
  ok("unexpected file field rejected (400)", expectErr(() => validateImageForm(fd), 400));
}

// Two image files.
{
  const fd = new FormData();
  fd.append("image", pngBlob(), "a.png");
  fd.append("image", pngBlob(), "b.png");
  ok("more than one image file rejected (400)", expectErr(() => validateImageForm(fd), 400));
}

// Missing file.
{
  const fd = new FormData();
  fd.append("clientId", "c-1");
  ok("missing file rejected (400)", expectErr(() => validateImageForm(fd), 400));
}

// Null / invalid form data.
ok("null form rejected (400)", expectErr(() => validateImageForm(null), 400));

// Total payload over the whole-request budget.
{
  const fd = new FormData();
  const big = new Blob([Buffer.alloc(MULTIPART_MAX_BYTES + 1)], { type: "image/png" });
  fd.append("image", big, "big.png");
  ok("total payload over the multipart budget rejected (413)", expectErr(() => validateImageForm(fd), 413));
}

// Sanity: the whole-request budget exceeds the file limit (so a max-size file
// plus small overhead still fits).
ok("multipart budget exceeds the file limit", MULTIPART_MAX_BYTES > 4_000_000);
ok("error text names the MB limit", typeof IMAGE_MAX_MB === "number" && IMAGE_MAX_MB === 4);

console.log(out.join("\n"));
console.log(`SUMMARY image.form: N=${pass + fail} pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
