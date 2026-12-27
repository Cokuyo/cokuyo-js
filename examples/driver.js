// A simulated oven, as a driver of your own.
import { connectDriver, ReplacedError } from "lirays";

const { LIRAYS_ADDRESS = "", LIRAYS_TOKEN = "" } = process.env;
const [folder] = process.argv.slice(2);
const HIGHEST = 300;

const oven = await connectDriver(LIRAYS_ADDRESS, { token: LIRAYS_TOKEN });
process.once("SIGINT", () => oven.close());

let now = 20;
let target = 20;

const every = setInterval(async () => {
  now += (target - now) / 10;
  try {
    await oven.publish(`${folder}/temperature`, now);
    console.log(now.toFixed(1));
  } catch (error) {
    console.log(`not published: ${error}`);
    if (error instanceof ReplacedError) {
      process.exitCode = 1;
    }
  }
}, 1_000);

try {
  for await (const news of await oven.commands(`${folder}/target`)) {
    if (news.type === "lost") {
      console.log(`${news.name} is no longer taken: ${news.error.message}`);
    } else if (Number(news.value.data) <= HIGHEST) {
      target = Number(news.value.data);
      await news.applied();
    } else {
      await news.failed(`the oven reaches ${HIGHEST} °C`);
    }
  }
} finally {
  clearInterval(every);
  oven.close();
}
