// sendImageMessage service tests (MOCKED db/upload/destroy/emit; no services).
import { ObjectId } from "mongodb";
import { sendImageMessage } from "../../src/lib/server/message-image.js";
import { ApiError } from "../../src/lib/server/http.js";
import { MESSAGE_IMAGE_MAX_BYTES } from "../../src/lib/server/image.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

const jpegBuffer = () =>
  Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]);
const svgBuffer = () =>
  Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
const makeFile = (buffer) => ({
  type: "image/jpeg",
  size: buffer.length,
  arrayBuffer: async () => buffer,
});

const ASSET = {
  url: "https://res.cloudinary.com/demo/image/upload/f_auto,q_auto,c_limit,w_1024/v1/kki/messages/x.jpg",
  thumbnailUrl:
    "https://res.cloudinary.com/demo/image/upload/f_auto,q_auto,c_limit,w_480/v1/kki/messages/x.jpg",
  publicId: "kki/messages/x",
  width: 800,
  height: 600,
  format: "jpg",
  bytes: 1000,
};

const mk = () => {
  const docs = [];
  let failNextInsert = false;
  const db = {
    docs,
    failNextInsert() {
      failNextInsert = true;
    },
    collection() {
      return {
        async findOne(filter) {
          return (
            docs.find(
              (d) =>
                String(d.senderId) === String(filter.senderId) &&
                d.imageMessage?.clientId === filter["imageMessage.clientId"]
            ) || null
          );
        },
        async insertOne(doc) {
          if (failNextInsert) {
            failNextInsert = false;
            throw new Error("db down");
          }
          const d = { _id: `oid-${docs.length + 1}`, ...doc };
          docs.push(d);
          return { insertedId: d._id };
        },
      };
    },
  };
  const upload = async () => {
    upload.calls += 1;
    return ASSET;
  };
  upload.calls = 0;
  const destroy = async (pid) => {
    destroy.calls.push(pid);
  };
  destroy.calls = [];
  const emit = async (m) => {
    emit.calls.push(m);
  };
  emit.calls = [];
  return { db, upload, destroy, emit };
};

const senderId = new ObjectId();
const receiverId = new ObjectId().toString();

const expectApiError = async (fn, status) => {
  try {
    await fn();
    return false;
  } catch (error) {
    return error instanceof ApiError && error.status === status;
  }
};

const main = async () => {
  // 1-5: authorization + validation happen BEFORE any upload.
  {
    const { db, upload, destroy, emit } = mk();
    ok(
      "authorization: missing sender rejected (401)",
      await expectApiError(
        () => sendImageMessage({ db, senderId: null, receiverId, file: makeFile(jpegBuffer()), upload, destroy, emit }),
        401
      )
    );
  }
  {
    const { db, upload, destroy, emit } = mk();
    ok(
      "invalid receiver rejected (400)",
      await expectApiError(
        () => sendImageMessage({ db, senderId, receiverId: "nope", file: makeFile(jpegBuffer()), upload, destroy, emit }),
        400
      )
    );
  }
  {
    const { db, upload, destroy, emit } = mk();
    ok(
      "missing file rejected (400)",
      await expectApiError(
        () => sendImageMessage({ db, senderId, receiverId, file: null, upload, destroy, emit }),
        400
      )
    );
  }
  {
    const { db, upload, destroy, emit } = mk();
    const rejected = await expectApiError(
      () => sendImageMessage({ db, senderId, receiverId, file: makeFile(svgBuffer()), upload, destroy, emit }),
      400
    );
    ok("unsupported content rejected and never uploaded", rejected && upload.calls === 0 && db.docs.length === 0);
  }
  {
    const { db, upload, destroy, emit } = mk();
    const big = Buffer.alloc(MESSAGE_IMAGE_MAX_BYTES + 1, 1);
    const rejected = await expectApiError(
      () => sendImageMessage({ db, senderId, receiverId, file: makeFile(big), upload, destroy, emit }),
      413
    );
    ok("oversized image rejected and never uploaded", rejected && upload.calls === 0);
  }
  {
    const { db, upload, destroy, emit } = mk();
    // Exactly 4,000,000 bytes (jpeg magic + padding) is accepted.
    const atLimit = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.alloc(MESSAGE_IMAGE_MAX_BYTES - 4),
    ]);
    const result = await sendImageMessage({
      db,
      senderId,
      receiverId,
      file: makeFile(atLimit),
      upload,
      destroy,
      emit,
    });
    ok(
      "image exactly at the 4,000,000-byte limit is accepted",
      result.duplicate === false && upload.calls === 1
    );
  }

  // 6. Happy path: upload once, persist, emit, no translation.
  {
    const { db, upload, destroy, emit } = mk();
    const result = await sendImageMessage({
      db,
      senderId,
      receiverId,
      file: makeFile(jpegBuffer()),
      clientId: "c-1",
      upload,
      destroy,
      emit,
    });
    ok("created message has an image url", result.duplicate === false && Boolean(result.message.imageMessage.url));
    ok("image message is NOT sent to translation", result.message.textMessage === null);
    ok("uploaded exactly once and persisted once", upload.calls === 1 && db.docs.length === 1);
    ok("emitted once to participants", emit.calls.length === 1);
    ok("no cleanup on success", destroy.calls.length === 0);
  }

  // 7. Duplicate submission is idempotent (no second upload/insert).
  {
    const { db, upload, destroy, emit } = mk();
    const args = { db, senderId, receiverId, file: makeFile(jpegBuffer()), clientId: "dup-1", upload, destroy, emit };
    await sendImageMessage(args);
    const second = await sendImageMessage(args);
    ok(
      "duplicate clientId returns original without re-upload/insert",
      second.duplicate === true && upload.calls === 1 && db.docs.length === 1
    );
  }

  // 8. Upload failure surfaces 502 and persists nothing.
  {
    const { db, destroy, emit } = mk();
    const failingUpload = async () => {
      throw new Error("cloudinary down");
    };
    const failed = await expectApiError(
      () => sendImageMessage({ db, senderId, receiverId, file: makeFile(jpegBuffer()), upload: failingUpload, destroy, emit }),
      502
    );
    ok("upload failure -> 502, nothing persisted, nothing emitted", failed && db.docs.length === 0 && emit.calls.length === 0);
  }

  // 9. DB failure AFTER upload cleans up ONLY the owned asset.
  {
    const { db, upload, destroy, emit } = mk();
    db.failNextInsert();
    const failed = await expectApiError(
      () => sendImageMessage({ db, senderId, receiverId, file: makeFile(jpegBuffer()), upload, destroy, emit }),
      500
    );
    ok(
      "db failure cleans up exactly the owned public id",
      failed && destroy.calls.length === 1 && destroy.calls[0] === ASSET.publicId && emit.calls.length === 0
    );
  }

  console.log(out.join("\n"));
  console.log(`SUMMARY message-image.service (mocked): N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

main();

