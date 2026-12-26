/**
 * The error of a command stopped at a time limit. Output over the cap may be
 * on disk by then: the error names those files, so that a caller whose output
 * must not stay there can delete them.
 */
export function stoppedError(message: string, ...spilled: (string | null)[]): Error {
  return Object.assign(new Error(message), { spillFiles: spilled.filter((p): p is string => p !== null) });
}
