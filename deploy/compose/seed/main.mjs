// Fills the demo through the public API, as its people would. Everything is synthetic. Running it
// again changes nothing: once everything was there it is left alone, whatever people did to it since.
import { access, writeFile } from "node:fs/promises";

const there = (file) => access(file).then(() => true, () => false);
const done = `${process.env.ACCOUNTS_DIR}/seed.done`; // it goes with the volumes
if (await there(done)) {
  console.log("filled before");
} else if (await there(`${process.env.ACCOUNTS_DIR}/accounts.json.done`)) {
  // Filled before fulfilment and ai were in the stack, and maybe worked with since: only what they need.
  const [{ shopAccounts }, { helpers }] = await Promise.all([import("./accounts.mjs"), import("./shop.mjs")]);
  await helpers((await shopAccounts()).merchant);
  await writeFile(done, "");
  console.log("filled before; added a carrier, and turned ai on");
} else {
  const [{ reconciliation }, { shop }] = await Promise.all([import("./reconciliation.mjs"), import("./shop.mjs")]);
  await Promise.all([reconciliation(), shop()]);
  await writeFile(done, "");
}
