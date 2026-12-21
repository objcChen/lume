import { usePromise } from "@notesnook/common";
import type { DependencyList } from "react";

// usePromise keeps its last value while the next query is pending.
export function useSidebarValue<T>(
  load: () => Promise<T>,
  deps: DependencyList
) {
  const result = usePromise(load, deps);
  return result.status === "rejected" ? undefined : result.value;
}
