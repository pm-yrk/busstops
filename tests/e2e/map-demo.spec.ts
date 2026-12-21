import { expect, test } from "@playwright/test";

test("the interactive demo opens a moving bus and its next stops without a backend", async ({
  page,
}) => {
  const apiRequests: string[] = [];
  await page.route("**/api/**", (route) => {
    apiRequests.push(route.request().url());
    return route.abort();
  });
  await page.goto("/live/demo");
  await expect(page.getByText(/simulated buses/i)).toBeVisible();
  await page.getByRole("button", { name: /Bus A/ }).click();
  const details = page.getByRole("region", { name: "Details for Bus A" });
  await expect(details.getByRole("heading", { name: "Next stops" })).toBeVisible();
  const nextStop = details.getByRole("listitem").first();
  const initial = await nextStop.textContent();
  await expect(nextStop).not.toHaveText(initial ?? "");
  await page.getByRole("button", { name: "Pause demo" }).click();
  await expect(page.getByRole("button", { name: "Play demo" })).toBeVisible();
  expect(apiRequests).toEqual([]);
});
