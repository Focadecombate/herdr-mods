// kanban's recording stubs plus what the prompts mod also uses: hc (recorded, answers
// world.hcReply) and settings.
import { world } from "../../kanban/test/ui-stubs.mjs";
export * from "../../kanban/test/ui-stubs.mjs";

world.hcCalls = [];
world.hcReply = { code: 0, stdout: "", stderr: "" };
export const hc = async (args) => { world.hcCalls.push(args); return world.hcReply; };
export const settings = () => ({ zoom: 1 });
