// Shows what some variables have, each time they change.
import { connect } from "lirays";

const { LIRAYS_ADDRESS = "", LIRAYS_TOKEN = "" } = process.env;

const plant = await connect(LIRAYS_ADDRESS, { token: LIRAYS_TOKEN });
process.once("SIGINT", () => plant.close());

for await (const news of await plant.follow(process.argv.slice(2))) {
  if (news.type === "lost") {
    console.log(`${news.name} is no longer followed: ${news.error.message}`);
    continue;
  }
  const { name, value, isCurrent } = news;
  const has = value ? `${value.data} ${value.quality}` : "no value yet";
  console.log(`${name}: ${has}${isCurrent ? "" : " (no connection)"}`);
}
