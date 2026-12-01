import { mdiAccountMultipleOutline } from "@mdi/js";
import type { Note, Notebook } from "@notesnook/core";
import type { MenuItem } from "@notesnook/ui";
import { PromptDialog } from "../../dialogs/prompt";
import { showToast } from "../../utils/toast";
import { createIcon } from "../icons";
import { shareItem, sharingAccount } from "./service";

export const SharePeople = createIcon(mdiAccountMultipleOutline);

export function canShare(item: Note | Notebook) {
  return !!sharingAccount() && !item.id.startsWith("lume-");
}

export async function promptShare(item: Note | Notebook) {
  const account = sharingAccount();
  if (!account || !canShare(item)) return;
  const result = await PromptDialog.show({
    title: "共享",
    description: "输入对方的 Lume 用户名"
  });
  const username = typeof result === "string" && result.trim().toLowerCase();
  if (!username || sharingAccount() !== account) return;
  try {
    await shareItem(item, username);
    showToast("success", "已共享");
  } catch (error) {
    showToast(
      "error",
      error instanceof Error ? error.message : "未能完成共享。"
    );
  }
}

export function sharingAction(item: Note | Notebook): MenuItem[] {
  if (!canShare(item)) return [];
  return [
    {
      type: "button",
      key: "lume-share",
      title: "共享",
      icon: mdiAccountMultipleOutline,
      onClick: () => promptShare(item)
    }
  ];
}
