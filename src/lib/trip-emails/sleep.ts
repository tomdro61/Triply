/** A plain timer wait. Its own module so tests can replace it (no real waits). */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
