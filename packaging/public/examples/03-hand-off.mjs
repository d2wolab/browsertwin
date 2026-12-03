// Hand control to the person when a step needs them (sign-in, verification, a decision).
// Round 1 (this file): open the page, hand off, and end the round. Tell the person what to do.
// Run: btwin nodejs < 03-hand-off.mjs
const task = await taskSpace("example: hand off to the user");
const page = task.page("p1");
await page.goto("https://example.com");
await task.handOff();
console.log({ taskSpaceId: task.spaceId, next: "ask the user to finish the step in the browser, then run round 2" });

// Round 2 (a new script, after the person says they are done):
//   const task = await takeOverTaskSpace(<taskSpaceId printed above>);
//   const page = task.userPage();
//   console.log({ url: await page.url(), title: await page.title() });
//   await task.finish({ keep: ["p1"] }); // leave the result open; close only when the person asks
