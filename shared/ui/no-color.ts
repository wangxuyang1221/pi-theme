/** Report whether the `NO_COLOR` standard disables ANSI color output. */
export function isNoColor(): boolean {
  return Boolean(process.env.NO_COLOR && process.env.NO_COLOR.length > 0);
}
