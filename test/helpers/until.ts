/**
 * Waits until `condition` holds, looking every few ms, for something that happens on its own time
 * (a socket closing). Fails after `timeoutMs`, so a slow machine waits longer rather than failing.
 */
export async function until(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`Condition not met within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
