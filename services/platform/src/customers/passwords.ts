// Shoppers' passwords, as argon2id in the PHC string form: 19 MiB and two passes (OWASP's minimum). That
// is meant to be slow, so only so many are worked out at once and only so many may wait: somebody who
// sends thousands is turned away instead of taking the memory and the threads from everybody else.
import { argon2, randomBytes, timingSafeEqual } from "node:crypto";
import { ApiError } from "../model.js";

const MEMORY = 19_456; // KiB
const PASSES = 2;
const LENGTH = 32;
const AT_ONCE = 3; // libuv has four threads, and other work needs one
const WAITING = 60;

const PHC = /^\$argon2id\$v=19\$m=([0-9]{1,7}),t=([0-9]{1,2}),p=([0-9]{1,2})\$([A-Za-z0-9+/]{11,86})\$([A-Za-z0-9+/]{43})$/;

let running = 0;
const queue: (() => void)[] = [];

async function turn<T>(work: () => Promise<T>): Promise<T> {
  if (running >= AT_ONCE) {
    if (queue.length >= WAITING) {
      throw new ApiError(503, "busy", "too many people are signing in: try again in a moment");
    }
    await new Promise<void>((go) => queue.push(go)); // whoever finishes hands over the place
  } else {
    running++;
  }
  try {
    return await work();
  } finally {
    const next = queue.shift();
    if (next === undefined) {
      running--;
    } else {
      next();
    }
  }
}

const derive = (password: string, nonce: Buffer, memory: number, passes: number, parallelism: number): Promise<Buffer> =>
  turn(
    () =>
      new Promise((resolve, reject) => {
        // The same characters typed on two keyboards can be different code points.
        argon2("argon2id", { message: password.normalize("NFKC"), nonce, memory, passes, parallelism, tagLength: LENGTH }, (err, tag) => (err === null ? resolve(tag) : reject(err)));
      }),
  );

const b64 = (b: Buffer): string => b.toString("base64").replace(/=+$/, "");

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `$argon2id$v=19$m=${MEMORY},t=${PASSES},p=1$${b64(salt)}$${b64(await derive(password, salt, MEMORY, PASSES, 1))}`;
}

/** Costs as much as a real one, and nothing matches it. */
const NOBODY = `$argon2id$v=19$m=${MEMORY},t=${PASSES},p=1$${b64(randomBytes(16))}$${b64(randomBytes(LENGTH))}`;

/** Without a hash (no such account, or none with a password) it takes as long and says no. */
export async function passwordMatches(password: string, hash: string | null): Promise<boolean> {
  const m = PHC.exec(hash ?? NOBODY);
  if (m === null) {
    throw new Error("a stored password hash is malformed");
  }
  const [, memory, passes, parallelism, salt, want] = m as unknown as [string, string, string, string, string, string];
  const got = await derive(password, Buffer.from(salt, "base64"), Number(memory), Number(passes), Number(parallelism));
  return timingSafeEqual(got, Buffer.from(want, "base64")) && hash !== null;
}
