/**
 * How long a table snapshot took to build (#239), kept beside the message rather than in it: the
 * wire format and the coalescer's "has anything changed" digest stay as they are.
 */
const built = new WeakMap<object, number>();

export function noteSnapshotBuild(message: object, ms: number): void {
  built.set(message, ms);
}

export function snapshotBuildMs(message: unknown): number | undefined {
  return message && typeof message === 'object' ? built.get(message) : undefined;
}
