/** Wait after each completed tick so a slow request cannot overlap the next one. */
export function startPoller(seconds: number, tick: () => Promise<void>, onError: (error: unknown) => void) {
  if (!Number.isFinite(seconds) || seconds <= 0) throw new RangeError("Expected a positive polling interval");
  const poll = async () => {
    try {
      await tick();
    } catch (error) {
      onError(error);
    } finally {
      setTimeout(poll, seconds * 1000);
    }
  };
  setTimeout(poll, seconds * 1000);
}
