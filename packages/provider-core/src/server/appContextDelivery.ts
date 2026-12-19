import type { ProviderAdapterTurnInput } from "./ProviderAdapter.ts";

export const CURRENT_TASK_APP_CONTEXT_KEY_PREFIX = "t3_current_task_";

export type AppContextEntry = NonNullable<ProviderAdapterTurnInput["appContext"]>[number];

export function isPersistentAppContextEntry(entry: AppContextEntry): boolean {
  return entry.delivery !== "current";
}

export function persistentAppContext(
  appContext: ProviderAdapterTurnInput["appContext"],
): ReadonlyArray<AppContextEntry> | undefined {
  if (appContext === undefined) return undefined;
  const persistent = appContext.filter(isPersistentAppContextEntry);
  return persistent.length > 0 ? persistent : undefined;
}

export function retiredTaskAppContextKeys(
  seenKeys: Iterable<string> | undefined,
  appContext: ProviderAdapterTurnInput["appContext"],
  skip = false,
): ReadonlyArray<string> {
  if (skip || seenKeys === undefined) return [];
  const activeTaskKeys = new Set(
    (appContext ?? [])
      .filter(
        (entry) =>
          isPersistentAppContextEntry(entry) &&
          entry.key.startsWith(CURRENT_TASK_APP_CONTEXT_KEY_PREFIX),
      )
      .map((entry) => entry.key),
  );
  const retired: Array<string> = [];
  for (const key of seenKeys) {
    if (key.startsWith(CURRENT_TASK_APP_CONTEXT_KEY_PREFIX) && !activeTaskKeys.has(key)) {
      retired.push(key);
    }
  }
  return retired;
}

export function hasRetiredTaskAppContextKeys(
  seenKeys: Iterable<string> | undefined,
  appContext: ProviderAdapterTurnInput["appContext"],
): boolean {
  return retiredTaskAppContextKeys(seenKeys, appContext).length > 0;
}

export function mergePersistentAppContext(
  base: ReadonlyArray<AppContextEntry> | undefined,
  incoming: ReadonlyArray<AppContextEntry> | undefined,
): ReadonlyArray<AppContextEntry> {
  const incomingPersistent = (incoming ?? []).filter(isPersistentAppContextEntry);
  const activeTaskKeys = new Set(
    incomingPersistent
      .filter((entry) => entry.key.startsWith(CURRENT_TASK_APP_CONTEXT_KEY_PREFIX))
      .map((entry) => entry.key),
  );
  const merged = new Map<string, AppContextEntry>();
  for (const entry of (base ?? []).filter(isPersistentAppContextEntry)) {
    if (
      entry.key.startsWith(CURRENT_TASK_APP_CONTEXT_KEY_PREFIX) &&
      !activeTaskKeys.has(entry.key)
    ) {
      continue;
    }
    merged.set(entry.key, entry);
  }
  for (const entry of incomingPersistent) {
    merged.set(entry.key, entry);
  }
  return [...merged.values()];
}

export function formatExternalAppContextEntry(entry: AppContextEntry): string {
  const updatedAt = entry.updatedAt === undefined ? "" : ` updated_at="${entry.updatedAt}"`;
  return `<external_${entry.key}${updatedAt}>${entry.text}</external_${entry.key}>`;
}
