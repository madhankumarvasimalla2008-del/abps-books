/**
 * Returns the `message` of a caught value when it has one.
 * Use in `catch (err)` blocks instead of typing `err` as `any`.
 */
export function getErrorMessage(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'message' in err && typeof err.message === 'string') {
    return err.message;
  }
  return undefined;
}
