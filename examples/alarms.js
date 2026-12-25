// Shows the alarms of a folder that need attention, each time they change.
import { connect } from "cokuyo";

const { COKUYO_ADDRESS = "", COKUYO_TOKEN = "" } = process.env;

const plant = await connect(COKUYO_ADDRESS, { token: COKUYO_TOKEN });
process.once("SIGINT", () => plant.close());

const alarms = await plant.followAlarms(process.argv[2]);
for await (const { changed, gone, isCurrent } of alarms) {
  for (const { priority, message } of changed) {
    console.log(`${priority}: ${message}`);
  }
  for (const { message } of gone) {
    console.log(`over: ${message}`);
  }
  console.log(`${alarms.list.length} need attention${isCurrent ? "" : " (no connection)"}`);
}
