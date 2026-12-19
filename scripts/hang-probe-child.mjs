/**
 * Child process for the Pull-the-Plug proof: runs one page workflow whose probe tool records its
 * effect and then hangs forever, so the parent can SIGKILL it mid-superstep.
 * Usage: node scripts/hang-probe-child.mjs <runsDir> <pageJson>
 */
import { runOrResumePage } from "../src/page-workflow.mjs";

const [runsDir, pageJson] = process.argv.slice(2);
await runOrResumePage({ page: JSON.parse(pageJson), runsDir, hangProbe: true });
