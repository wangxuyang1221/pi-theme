/**
 * Temporarily override selected environment variables for the duration of `fn`,
 * restoring every overridden key to its prior state even when `fn` throws.
 */
export function withEnv<T>(overrides: Readonly<Record<string, string | undefined>>, fn: () => T): T {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, prior] of previous) {
      if (prior === undefined) delete process.env[key];
      else process.env[key] = prior;
    }
  }
}
