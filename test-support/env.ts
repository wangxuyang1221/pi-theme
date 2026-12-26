export function withEnv<T>(overrides: Readonly<Record<string, string | undefined>>, fn: () => T): T {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = () => {
    for (const [key, prior] of previous) {
      if (prior === undefined) delete process.env[key];
      else process.env[key] = prior;
    }
  };
  let result: T;
  try {
    result = fn();
  } catch (error) {
    restore();
    throw error;
  }
  if (result && typeof (result as unknown as PromiseLike<unknown>).then === "function") {
    return Promise.resolve(result).finally(restore) as T;
  }
  restore();
  return result;
}
