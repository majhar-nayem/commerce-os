// Fills the demo through the public API, as its people would. Everything is synthetic. Running it
// again changes nothing: once everything was there it is left alone, whatever people did to it since.
import { access, writeFile } from "node:fs/promises";

const done = `${process.env.PAYMENTS_ACCOUNTS_FILE}.done`; // it goes with the volumes
if (await access(done).then(() => true, () => false)) {
  console.log("filled before");
} else {
  const [{ reconciliation }, { shop }] = await Promise.all([import("./reconciliation.mjs"), import("./shop.mjs")]);
  await Promise.all([reconciliation(), shop()]);
  await writeFile(done, "");
}
