import { EVENTS, type Profile } from "@notesnook/core";
import { useEffect, useState } from "react";
import { database } from "../database.js";

export function useProfilePicture(profile?: Profile) {
  const hash = profile?.profilePictureHash;
  const [picture, setPicture] = useState<{ hash: string; uri: string }>();

  useEffect(() => {
    setPicture(undefined);
    if (!hash) return;
    let active = true;
    let resolved = false;
    const load = async () => {
      if (resolved) return;
      try {
        const uri = await database.settings.readProfilePicture(hash);
        if (active && uri) {
          resolved = true;
          setPicture({ hash, uri });
        }
      } catch {
        // An offline device can retry once the next sync finishes.
      }
    };
    const subscription = database.eventManager.subscribe(
      EVENTS.syncCompleted,
      load
    );
    void load();
    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, [hash]);

  return hash
    ? picture?.hash === hash
      ? picture.uri
      : undefined
    : profile?.profilePicture;
}
