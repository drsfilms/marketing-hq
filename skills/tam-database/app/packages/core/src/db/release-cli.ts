import { destroyDb, getDb } from "./index";
import { release } from "./release";

release(getDb())
  .then(() => console.log("The database is up to date."))
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => destroyDb());
