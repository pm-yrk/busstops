import { readFileSync } from "node:fs";

const config = readFileSync(new URL("../apps/worker/wrangler.toml", import.meta.url), "utf8");
const vars = config.split("[env.preview.vars]")[1]?.split("[[env.preview.r2_buckets]]")[0];
const raw = vars?.match(/^FEATURE_FLAGS_JSON\s*=\s*'([^']+)'/m)?.[1];
const flags = raw === undefined ? undefined : JSON.parse(raw);
const enabled = flags?.journeyPlanner;
if (typeof enabled !== "boolean") throw new Error("The preview journey planner flag is missing");
process.stdout.write(enabled ? "true" : flags.directJourneyPlanner === true ? "direct" : "false");
