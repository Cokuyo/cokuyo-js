// Counts the changes of a variable. It goes on where it was when it starts again,
// because it keeps the last batch next to the count.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { connect } from "cokuyo";

const FILE = "count.json";
const { COKUYO_ADDRESS = "", COKUYO_TOKEN = "" } = process.env;
const [variable = ""] = process.argv.slice(2);

const kept = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : { count: 0 };
let count = kept.count;

const plant = await connect(COKUYO_ADDRESS, { token: COKUYO_TOKEN });
process.once("SIGINT", () => plant.close());

const following = await plant.followEvery(variable, { after: kept.lastSeq });
for await (const news of following) {
  if (news.type === "batch") {
    count += news.changes.length;
  } else if (news.type === "gap") {
    console.log(`some may be missing to ${news.throughSeq}`);
  }
  // Both together, so that a power cut never leaves one without the other.
  writeFileSync(`${FILE}.next`, JSON.stringify({ count, lastSeq: following.lastSeq }));
  renameSync(`${FILE}.next`, FILE);
  console.log(count);
}
