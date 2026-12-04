export function createRequestCoverage(check: () => boolean) {
  let complete: boolean | undefined;
  return {
    dispose() {},
    invalidate() {
      complete = undefined;
    },
    read() {
      return (complete ??= check());
    },
  };
}
