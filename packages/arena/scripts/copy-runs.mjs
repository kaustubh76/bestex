// Bundles the recorded runs into the static replay build (dist-static/).
import { copyFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
const here = dirname(new URL(import.meta.url).pathname);
const runs = join(here, "../../../runs");
const out = join(here, "../dist-static");
for (const [src, dst] of [["latest.json", "latest.json"], ["tape-latest.json", "tape.json"]]) {
  if (existsSync(join(runs, src))) copyFileSync(join(runs, src), join(out, dst));
  else console.warn(`(no runs/${src} yet)`);
}
console.log("bundled recorded runs into dist-static/");
