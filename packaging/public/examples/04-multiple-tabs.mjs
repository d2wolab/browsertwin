// Work with several pages (tabs) in one task space.
// Run: btwin nodejs < 04-multiple-tabs.mjs
const pageHtml = (n) => "data:text/html," + encodeURIComponent(`<title>Page ${n}</title><h1>Page ${n}</h1>`);

const task = await taskSpace("example: multiple tabs");
const first = task.page("p1");
await first.goto(pageHtml(1));
const second = await task.newPage();
await second.goto(pageHtml(2));
const third = await task.newPage();
await third.goto("https://example.com");

for (const p of await task.pages()) console.log({ label: p.label, title: await p.title() });
await second.close();
console.log({ open: (await task.pages()).map((p) => p.label) });
console.log({ taskSpaceId: task.spaceId });
await task.finish({ keep: ["p1", "p3"] }); // the two pages that matter stay open; page p2 was closed above
