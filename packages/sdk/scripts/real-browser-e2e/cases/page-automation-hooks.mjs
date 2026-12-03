// Derived from an MIT-licensed SDK (see packages/sdk/LICENSE); modified for BrowserTwin.
export function pageAutomationHooksCase() {
  return `
    const task = await taskSpace(taskName);
    const page = await newPageAt(task, baseUrl + "/?page-api=automation-hooks");
    assertEqual(
      (await page.cdp("btwinAutomation.ping")).result,
      "pong",
      "the browser exposes the btwinAutomation domain on Page sessions"
    );
    await page.cdp("Runtime.enable");
    await page.events();
    const logMarker = (marker) =>
      page.evaluate((marker) => console.log(marker), marker);
    const hasConsoleMarker = (events, marker) =>
      events.some(
        (event) =>
          event.method === "Runtime.consoleAPICalled" &&
          event.params?.args?.some((argument) => argument.value === marker)
      );

    // Pages detect CDP through side effects of console serialization, so
    // Agent sessions do not receive console messages by default.
    const hiddenMarker = "btwin-automation-hooks-hidden";
    await logMarker(hiddenMarker);
    await page.waitForTimeout(100);
    assert(
      !hasConsoleMarker(await page.events(), hiddenMarker),
      "console messages do not reach an Agent session with Runtime enabled"
    );

    await page.cdp("btwinAutomation.disable");
    const visibleMarker = "btwin-automation-hooks-visible";
    await logMarker(visibleMarker);
    await page.waitForTimeout(100);
    assert(
      hasConsoleMarker(await page.events(), visibleMarker),
      "btwinAutomation.disable restores console messages for debugging"
    );
    await page.close();
  `;
}
