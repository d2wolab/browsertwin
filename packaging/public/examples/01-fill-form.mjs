// Fill a form on a local page and read the result.
// Run: btwin nodejs < 01-fill-form.mjs
const form = `<title>Sign up</title>
<form onsubmit="event.preventDefault(); document.querySelector('#out').textContent = 'Hello, ' + this.name.value + ' (' + this.plan.value + ')';">
  <label>Name <input name="name"></label>
  <label>Plan <select name="plan"><option>Free</option><option>Team</option></select></label>
  <button>Send</button>
</form>
<p id="out"></p>`;

const task = await taskSpace("example: fill a form");
const page = task.page("p1");
await page.goto("data:text/html," + encodeURIComponent(form));
await page.fill("input[name=name]", "Ada");
await page.selectOption("select[name=plan]", { label: "Team" });
await page.click("text=Send", { label: "submit the form" });
await page.waitForFunction(() => document.querySelector("#out").textContent !== "");
console.log(await page.evaluate(() => document.querySelector("#out").textContent));
// Leave the result open for the person; they decide when to close it. To close everything, run in a later script:
//   await (await claimTaskSpace(<taskSpaceId printed above>)).finish({ keep: [] });
console.log({ taskSpaceId: task.spaceId });
await task.finish({ keep: ["p1"] });
