// Take a screenshot of example.com. `path` must be absolute; omit it to write into the temp folder.
// Run: btwin nodejs < 02-screenshot.mjs
const task = await taskSpace("example: screenshot");
const page = task.page("p1");
await page.goto("https://example.com");
await page.waitForLoadState();
const file = await page.screenshot();
console.log({ title: await page.title(), screenshot: file });
console.log({ taskSpaceId: task.spaceId });
await task.finish({ keep: ["p1"] }); // the page stays open for the person
