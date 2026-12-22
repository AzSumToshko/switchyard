/**
 * Added to every worker's brief: that it has a browser and tools of its own, so it does not go
 * looking for a shared browser server or pick a port by hand.
 */
export const TOOLBOX_BRIEF =
  "You have tools of your own in the switchyard-tools server. For anything in a browser use its browser_* tools (browser_check opens a page and reports its screenshot, console errors and failed requests in one call; " +
  "browser_click and browser_type take an element's visible text): the browser is yours alone, and its screenshots go into your report by themselves. " +
  "Start a dev server with serve_start, which picks a free port and waits until it answers, instead of choosing a port yourself. Do not use another browser MCP server for this work.";
