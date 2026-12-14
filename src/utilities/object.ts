export function isSameObject(
  modelA: object,
  modelB: object,
  ignoreKeys: string[] = [],
) {
  if (!modelA || !modelB) return false;
  const removeProgress = (key: string, value: unknown) =>
    ignoreKeys.includes(key) ? undefined : value;
  return (
    JSON.stringify(modelA, removeProgress) ===
    JSON.stringify(modelB, removeProgress)
  );
}
