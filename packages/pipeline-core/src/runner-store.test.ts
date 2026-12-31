import { it, expect } from "vitest";
import { pipelineStore, RunnerStore } from "./runner-store.js";
it("isolates a bounded local run from the remote store and counts bytes", async () => {
  const result = pipelineStore({ BUSSTOPS_RUNNER_DB: ":memory:" });
  if (!result.ok || !(result.store instanceof RunnerStore)) throw Error("wrong storage");
  const s = result.store;
  await s.put("data/a_b", "£");
  await s.put("data/axb", "x");
  expect(await s.list("data/a_")).toEqual(["data/a_b"]);
  expect(await s.accountStorageBytes()).toBe(3);
  expect(await s.get("data/a_b")).toBe("£");
  await s.delete("data/a_b");
  expect(await s.get("data/a_b")).toBeNull();
  s.close();
});
