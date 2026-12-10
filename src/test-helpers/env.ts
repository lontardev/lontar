/**
 * Puts an environment variable back as a test found it: deleted when it was
 * unset, because assigning `undefined` to `process.env` stores the string
 * "undefined".
 */
export const restoreEnv = (key: string, value: string | undefined): void => {
  if (value === undefined) {
    Reflect.deleteProperty(process.env, key);
  } else {
    process.env[key] = value;
  }
};
