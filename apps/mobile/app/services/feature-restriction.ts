import type { FeatureId } from "@notesnook/common";
import { strings } from "@notesnook/intl";
import { ToastManager } from "./event-manager";

type Restriction = {
  id: FeatureId;
  caption: string | number | boolean;
  error: string;
};

export function featureRestrictionMessage(feature?: Restriction) {
  if (feature?.id === "fileSize" || typeof feature?.caption === "number") {
    return feature.error;
  }
  if (feature?.id === "storage" && typeof feature.caption === "string") {
    return strings.reachedLimitOf(feature.caption, strings.storage());
  }
  return strings.featureUnavailableForAccount();
}

export function showFeatureUnavailable(
  feature?: Restriction,
  context?: string
) {
  ToastManager.show({
    message: featureRestrictionMessage(feature),
    type: "info",
    context
  });
}
