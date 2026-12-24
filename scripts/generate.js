// Writes src/generated: the messages of the protocol, and the version of the package.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

if (!existsSync("proto/cokuyo")) {
  console.error("proto/ is empty: run `git submodule update --init`");
  process.exit(1);
}
execFileSync("buf", ["generate"], { stdio: "inherit", shell: process.platform === "win32" });
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
writeFileSync("src/generated/version.ts", `export const VERSION = ${JSON.stringify(version)};\n`);
