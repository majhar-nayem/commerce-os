// Reads recon's findings files from the object store shared with recon. Keys are content-addressed
// (<prefix>/<sha256 hex>), so every read is checked against the hash the event carried. The
// filesystem adapter is for development and Compose, like libs/go/objectstore [OPEN: S3 adapter].
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";

/** A read that failed; `retryable` says whether trying again later could succeed. */
export class ObjectError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "ObjectError";
  }
}

const KEY = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/;
/** Errors no retry can fix; every other filesystem error (EMFILE, ESTALE, EACCES on a remount...) may pass. */
const PERMANENT = new Set(["ELOOP", "ENAMETOOLONG", "EISDIR", "ENOTDIR", "EINVAL"]);

export interface ObjectReader {
  readVerified(key: string, sha256Hex: string, maxBytes: number): Promise<Buffer>;
}

export class FSObjects implements ObjectReader {
  private readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  /**
   * Reads the object at key, refusing anything but a regular file inside the root, larger than
   * maxBytes, or whose SHA-256 is not sha256Hex. A missing object or a hash mismatch is retryable
   * (WF-11: abort, alert, retry); a malformed key, a non-file or an oversized file is not.
   */
  async readVerified(key: string, sha256Hex: string, maxBytes: number): Promise<Buffer> {
    if (!KEY.test(key) || key.length > 1024) {
      throw new ObjectError(`invalid object key ${JSON.stringify(key)}`, false);
    }
    const p = path.join(this.root, key);
    if (!p.startsWith(this.root + path.sep)) {
      throw new ObjectError(`object key ${JSON.stringify(key)} leaves the store`, false);
    }
    let fh;
    try {
      // O_NOFOLLOW guards the last component; the resolved parent must be the key's own directory, so
      // no link on the way can lead elsewhere (another tenant's folder included). O_NONBLOCK keeps a
      // FIFO from stalling the reader.
      const root = await realpath(this.root);
      const parent = await realpath(path.dirname(p));
      if (parent !== path.join(root, path.dirname(key))) {
        throw new ObjectError(`object key ${JSON.stringify(key)} goes through a link`, false);
      }
      fh = await open(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (err) {
      if (err instanceof ObjectError) {
        throw err;
      }
      const code = (err as NodeJS.ErrnoException).code;
      throw new ObjectError(`open ${key}: ${code ?? String(err)}`, code === undefined || !PERMANENT.has(code));
    }
    try {
      const st = await fh.stat();
      if (!st.isFile()) {
        throw new ObjectError(`${key} is not a regular file`, false);
      }
      if (st.size > maxBytes) {
        throw new ObjectError(`${key} is ${st.size} bytes, over the ${maxBytes}-byte limit`, false);
      }
      const buf = await fh.readFile();
      if (buf.length > maxBytes) {
        throw new ObjectError(`${key} grew past the ${maxBytes}-byte limit while being read`, false);
      }
      const got = createHash("sha256").update(buf).digest("hex");
      if (got !== sha256Hex) {
        throw new ObjectError(`${key} hashes to ${got}, the event says ${sha256Hex}`, true);
      }
      return buf;
    } finally {
      await fh.close();
    }
  }
}
