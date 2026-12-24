// Writes a number to a variable.
import { connect, WriteUnknownError } from "cokuyo";

const { COKUYO_ADDRESS = "", COKUYO_TOKEN = "" } = process.env;
const [variable = "", number] = process.argv.slice(2);

const plant = await connect(COKUYO_ADDRESS, { token: COKUYO_TOKEN });
try {
  const { seq } = await plant.write(variable, Number(number));
  console.log(`stored in the batch ${seq}`);
} catch (error) {
  if (!(error instanceof WriteUnknownError)) {
    throw error;
  }
  console.log("look at the machine: it may be done or not");
} finally {
  plant.close();
}
