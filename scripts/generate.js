// Writes src/generated: the messages of the protocol, all of them together for programs, and
// the version of the package.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";

if (!existsSync("proto/lirays")) {
  console.error("proto/ is empty: run `git submodule update --init`");
  process.exit(1);
}
execFileSync("buf", ["generate"], { stdio: "inherit", shell: process.platform === "win32" });
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
writeFileSync("src/generated/version.ts", `export const VERSION = ${JSON.stringify(version)};\n`);

const files = readdirSync("src/generated/lirays/v1").sort();
const all = files.map((file) => `export * from "./lirays/v1/${file.replace(".ts", ".js")}";\n`);
writeFileSync("src/generated/api.ts", all.join(""));
