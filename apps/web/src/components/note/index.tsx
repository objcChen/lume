/*
This file is part of the Notesnook project (https://notesnook.com/)

Copyright (C) 2023 Streetwriters (Private) Limited

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
*/

import {
  NoteResolvedData,
  areFeaturesAvailable,
  exportContent,
  formatDate,
  getFormattedReminderTime
} from "@notesnook/common";
import {
  Color,
  Note as NoteType,
  Notebook as NotebookItem,
  Tag as TagType,
  createInternalLink,
  isReminderActive,
  isReminderToday
} from "@notesnook/core";
import { strings } from "@notesnook/intl";
import { SchemeColors } from "@notesnook/theme";
import { MenuItem } from "@notesnook/ui";
import { Flex, Text } from "@theme-ui/components";
import React from "react";
import { db } from "../../common/db";
import { exportNote, exportNotes } from "../../common/export";
import { Multiselect } from "../../common/multi-select";
import Vault from "../../common/vault";
import { AddReminderDialog } from "../../dialogs/add-reminder-dialog";
import { AddTagsDialog } from "../../dialogs/add-tags-dialog";
import { ConfirmDialog } from "../../dialogs/confirm";
import { CreateColorDialog } from "../../dialogs/create-color-dialog";
import { MoveNoteDialog } from "../../dialogs/move-note-dialog";
import { navigate } from "../../navigation";
import { useEditorStore } from "../../stores/editor-store";
import { store } from "../../stores/note-store";
import { store as selectionStore } from "../../stores/selection-store";
import { store as tagStore } from "../../stores/tag-store";
import { store as userstore } from "../../stores/user-store";
import { store as appStore } from "../../stores/app-store";
import { useStore as useSettingStore } from "../../stores/setting-store";
import { writeToClipboard } from "../../utils/clipboard";
import { showToast } from "../../utils/toast";
import IconTag from "../icon-tag";
import {
  AddReminder,
  AddToNotebook,
  Alert,
  Archive,
  Attachment,
  AttachmentError,
  Circle,
  Close,
  Colors,
  Copy,
  Destruct,
  Duplicate,
  Edit,
  Export,
  HTML,
  InternalLink,
  Lock,
  Markdown,
  Notebook,
  OpenInNew,
  PDF,
  Pin,
  Text as Plaintext,
  Plus,
  Print,
  Readonly,
  Reminder,
  RemoveShortcutLink,
  SpellCheck,
  Star,
  StarOutline,
  Sync,
  SyncOff,
  Tag2,
  Tag as TagIcon,
  Trash
} from "../icons";
import { Context } from "../list-container/types";
import ListItem from "../list-item";
import { NoteExpiryDateDialog } from "../../dialogs/note-expiry-date-dialog";
import { withFeatureCheck } from "../../common";

type NoteProps = NoteResolvedData & {
  item: NoteType;
  context?: Context;
  compact?: boolean;
};

import { SharePeople, sharingAction } from "../shared-notes/actions";
import { useSharedNotes } from "../shared-notes/service";

function Note(props: NoteProps) {
  const { color, attachments, locked, item, reminder, compact } = props;
  const note = item;

  const primary: SchemeColors = color ? color.colorCode : "accent-selected";

  const shared = useSharedNotes((state) => state.notes[note.id]);
  const hasActiveReminder = Boolean(reminder && isReminderActive(reminder));
  const hasTitleIcons = Boolean(
    shared || note.conflicted || locked || hasActiveReminder
  );
  const hasAttachments = Boolean(attachments?.total || attachments?.failed);

  return (
    <ListItem
      draggable={true}
      isCompact={compact}
      item={note}
      title={shared?.title ?? note.title}
      titlePrefix={
        hasTitleIcons ? (
          <>
            {shared ? <SharePeople size={13} /> : null}
            {note.conflicted ? (
              <Alert size={13} color="var(--icon-error)" />
            ) : null}
            {locked ? <Lock size={12} data-test-id={`locked`} /> : null}
            {hasActiveReminder && reminder ? (
              <Reminder
                size={13}
                color={isReminderToday(reminder) ? primary : undefined}
                title={getFormattedReminderTime(reminder, true)}
              />
            ) : null}
          </>
        ) : undefined
      }
      body={shared?.headline ?? note.headline ?? undefined}
      bodyPrefix={
        hasAttachments ? (
          attachments?.failed ? (
            <AttachmentError
              size={12}
              color="var(--icon-error)"
              title={strings.errorsInAttachments(attachments.failed)}
            />
          ) : (
            <Attachment size={12} />
          )
        ) : undefined
      }
      bodyLines={1}
      onKeyPress={async (e) => {
        if (e.key === "Delete") {
          await Multiselect.moveNotesToTrash(
            selectionStore.get().selectedItems
          );
        }
      }}
      colors={{
        accent: primary,
        heading: color ? primary : "heading",
        background: "background"
      }}
      sx={{
        py: compact ? 0 : "5px",
        pl: "7px"
      }}
      titleSx={
        compact
          ? undefined
          : {
              fontSize: "13.5px",
              lineHeight: "1.35"
            }
      }
      bodySx={{
        fontSize: "11px",
        lineHeight: "1.35",
        mt: "2px",
        color: "paragraph-secondary",
        opacity: 0.85
      }}
      context={{ color, locked }}
      menuItems={noteMenuItems}
      onClick={() => useEditorStore.getState().openSession(note)}
      onMiddleClick={() =>
        useEditorStore.getState().openSession(note, { openInNewTab: true })
      }
    />
  );
}

export default React.memo(Note, function (prevProps, nextProps) {
  const prevItem = prevProps.item;
  const nextItem = nextProps.item;
  return (
    prevProps.compact === nextProps.compact &&
    prevItem.dateModified === nextItem.dateModified &&
    prevProps.notebooks?.dateEdited === nextProps.notebooks?.dateEdited &&
    prevProps.tags?.dateEdited === nextProps.tags?.dateEdited &&
    prevProps.reminder?.dateModified === nextProps.reminder?.dateModified &&
    prevProps.attachments?.failed === nextProps.attachments?.failed &&
    prevProps.attachments?.total === nextProps.attachments?.total &&
    prevProps.locked === nextProps.locked &&
    prevProps.color?.id === nextProps.color?.id &&
    prevItem.expiryDate?.value === nextItem.expiryDate?.value
  );
});

// const pin = (note: Note) => {
//   return store
//     .pin(note.id);
// };

const getFormats = () => [
  {
    type: "pdf" as const,
    title: "PDF",
    icon: PDF
  },
  {
    type: "md" as const,
    title: "Markdown",
    icon: Markdown
  },
  {
    type: "md-frontmatter" as const,
    title: strings.markdownFrontmatter(),
    icon: Markdown
  },
  {
    type: "html" as const,
    title: "HTML",
    icon: HTML
  },
  {
    type: "txt" as const,
    title: strings.plainText(),
    icon: Plaintext
  }
];

export const noteMenuItems: (
  note: NoteType,
  ids?: string[],
  context?: { color?: Color; locked?: boolean }
) => Promise<MenuItem[]> = async (note, ids = [], context) => {
  // const isSynced = db.notes.note(note.id)?.synced();
  const features = await areFeaturesAvailable(["expiringNotes"]);
  return [
    ...(ids.length <= 1 && !context?.locked ? sharingAction(note) : []),
    {
      type: "button",
      key: "openinnewtab",
      title: strings.openInNewTab(),
      icon: OpenInNew.path,
      onClick: () =>
        useEditorStore.getState().openSession(note.id, { openInNewTab: true })
    },
    {
      type: "button",
      key: "pin",
      title: strings.pin(),
      isChecked: note.pinned,
      icon: Pin.path,
      onClick: () => store.pin(!note.pinned, ...ids),
      multiSelect: true
    },
    {
      type: "button",
      key: "readonly",
      title: strings.readOnly(),
      isChecked: note.readonly,
      icon: Readonly.path,
      onClick: () => store.readonly(!note.readonly, ...ids),
      multiSelect: true
    },
    {
      type: "button",
      key: "favorite",
      title: strings.favorite(),
      isChecked: note.favorite,
      icon: StarOutline.path,
      onClick: () => store.favorite(!note.favorite, ...ids),
      multiSelect: true
    },
    {
      type: "button",
      key: "lock",
      //isDisabled: !isSynced,
      title: strings.lock(),
      isChecked: context?.locked,
      icon: Lock.path,
      onClick: async () => {
        const { unlock, lock } = store.get();
        if (!context?.locked) {
          if (await lock(note.id)) showToast("success", strings.noteLocked());
        } else if (await unlock(note.id)) {
          showToast("success", strings.noteUnlocked());
        }
      }
    },
    {
      type: "button",
      key: "remind-me",
      title: strings.remindMe(),
      icon: AddReminder.path,
      onClick: async () => {
        await AddReminderDialog.show({ note });
      }
    },
    {
      type: "button",
      key: "archive",
      title: strings.archive(),
      isChecked: note.archived,
      icon: Archive.path,
      onClick: () => store.archive(!note.archived, ...ids),
      multiSelect: true
    },
    { key: "sep1", type: "separator" },
    {
      type: "button",
      key: "notebooks",
      title: strings.notebooks(),
      icon: Notebook.path,
      menu: { items: notebooksMenuItems(ids) },
      multiSelect: true
    },
    {
      type: "button",
      key: "colors",
      title: strings.assignColor(),
      icon: Colors.path,
      multiSelect: true,
      menu: { items: colorsToMenuItems(context?.color, ids) }
    },
    {
      type: "button",
      key: "add-tags",
      title: strings.dataTypesPluralCamelCase.tag(),
      icon: Tag2.path,
      multiSelect: true,
      menu: { items: tagsMenuItems(ids) }
    },
    { key: "sep2", type: "separator" },
    {
      type: "button",
      key: "print",
      title: strings.print(),
      //isDisabled: !isSynced,
      icon: Print.path,
      onClick: async () => {
        await exportNote(note, {
          format: "pdf"
        });
      }
    },
    {
      type: "button",
      key: "export",
      title: strings.exportAs(),
      icon: Export.path,
      //isDisabled: !isSynced,
      menu: {
        items: getFormats().map((format) => ({
          type: "button",
          key: format.type,
          title: format.title,
          tooltip: strings.exportAs(format.title),
          icon: format.icon.path,
          isDisabled: format.type === "pdf" && ids.length > 1,
          multiSelect: true,
          onClick: async () => {
            if (ids.length === 1) {
              return await exportNote(note, {
                format: format.type
              });
            }

            await exportNotes(
              format.type,
              db.notes.exportable.where((eb) => eb("id", "in", ids))
            );
          }
        }))
      },
      multiSelect: true
    },
    {
      type: "button",
      key: "copy",
      title: strings.copyAs(),
      icon: Copy.path,
      menu: {
        items: [
          {
            type: "button",
            key: "copy-as-text",
            tooltip: strings.copyAs(strings.plainText()),
            title: strings.plainText(),
            icon: Plaintext.path,
            onClick: () => copyNote(note.id, "txt")
          },
          {
            type: "button",
            key: "copy-as-markdown",
            tooltip: strings.copyAs("Markdown"),
            title: "Markdown",
            icon: Markdown.path,
            onClick: () => copyNote(note.id, "md")
          }
        ]
      }
    },
    {
      type: "button",
      key: "copy-link",
      title: strings.copyLink(),
      icon: InternalLink.path,
      onClick: () => {
        const link = createInternalLink("note", note.id);
        writeToClipboard({
          "text/plain": link,
          "text/html": `<a href="${link}">${note.title}</a>`,
          "text/markdown": `[${note.title}](${link})`
        });
        showToast("success", strings.linkCopied());
      }
    },
    {
      type: "button",
      key: "duplicate",
      title: strings.duplicate(),
      icon: Duplicate.path,
      onClick: () => store.get().duplicate(...ids),
      multiSelect: true
    },
    {
      type: "button",
      key: "local-only",
      isHidden: !userstore.get().isLoggedIn,
      //isDisabled: !isSynced,
      title: strings.syncOff(),
      isChecked: note.localOnly,
      icon: note.localOnly ? Sync.path : SyncOff.path,
      onClick: async () => {
        if (
          note.localOnly ||
          (await ConfirmDialog.show({
            title: strings.syncOffConfirm(ids.length),
            message: strings.syncOffDesc(ids.length),
            positiveButtonText: strings.yes(),
            negativeButtonText: strings.no()
          }))
        )
          await store.localOnly(!note.localOnly, ...ids);
      },
      multiSelect: true
    },
    { key: "sep3", type: "separator" },
    note.expiryDate?.value
      ? {
          type: "button",
          key: "expiry-date",
          title: strings.expiryDate(),
          icon: Destruct.path,
          menu: {
            items: [
              {
                type: "button",
                key: "change",
                title: strings.change(),
                onClick: async () => {
                  await NoteExpiryDateDialog.show({
                    noteId: note.id,
                    expiryDate: note.expiryDate?.value
                  });
                },
                icon: Edit.path
              },
              {
                type: "button",
                key: "remove",
                title: strings.remove(),
                onClick: async () => {
                  await db.notes.setExpiryDate(null, ...ids);
                  store.refresh();
                  showToast("success", strings.expiryDateRemoved());
                },
                icon: Close.path
              }
            ]
          }
        }
      : {
          type: "button",
          key: "expiry-date",
          title: strings.setExpiry(),
          icon: Destruct.path,
          premium: !features.expiringNotes.isAllowed,
          onClick: withFeatureCheck(features.expiringNotes, async () => {
            await NoteExpiryDateDialog.show({
              noteId: note.id
            });
          })
        },
    {
      type: "button",
      key: "movetotrash",
      title: strings.moveToTrash(),
      variant: "dangerous",
      icon: Trash.path,
      onClick: () => Multiselect.moveNotesToTrash(ids, ids.length > 1),
      multiSelect: true
    }
  ];
};

function colorsToMenuItems(
  noteColor: Color | undefined,
  ids: string[]
): MenuItem[] {
  return [
    {
      key: "new-color",
      type: "button",
      title: strings.addColor(),
      icon: Plus.path,
      onClick: async () => {
        const id = await CreateColorDialog.show({});
        if (!id) return;
        await store.get().setColor(id, noteColor?.id === id, ...ids);
      }
    },
    {
      key: "colors",
      type: "lazy-loader",
      async items() {
        const colors = await db.colors.all.items();
        const menuItems: MenuItem[] = [];
        if (colors.length > 0)
          menuItems.push({ type: "separator", key: "sep" });
        menuItems.push(
          ...colors.map((color) => {
            const isChecked = !!noteColor && noteColor.id === color.id;
            return {
              type: "button",
              key: color.id,
              title: color.title,
              icon: Circle.path,
              styles: { icon: { color: color.colorCode } },
              isChecked,
              onClick: () => store.setColor(color.id, isChecked, ...ids)
            } satisfies MenuItem;
          })
        );
        return menuItems;
      }
    }
  ];
}

function notebooksMenuItems(ids: string[]): MenuItem[] {
  return [
    {
      type: "button",
      key: "link-notebooks",
      title: strings.linkNotebooks(),
      icon: AddToNotebook.path,
      onClick: () => MoveNoteDialog.show({ noteIds: ids })
    },
    {
      type: "lazy-loader",
      key: "notebooks-lazy-loader",
      async items() {
        const notebooks: Map<string, NotebookItem> = new Map();
        const notebookShortcuts: Map<string, NotebookItem> = new Map();

        const linkedNotebooks = await db.relations
          .to({ ids, type: "note" }, "notebook")
          .resolve();
        linkedNotebooks.forEach((nb) => notebooks.set(nb.id, nb));

        for (const notebook of await db.shortcuts.resolved("notebooks")) {
          if (notebooks.has(notebook.id)) continue;
          notebookShortcuts.set(notebook.id, notebook);
        }

        const menuItems: MenuItem[] = [];
        if (notebooks.size > 0)
          menuItems.push({
            type: "button",
            key: "remove-from-all-notebooks",
            title: strings.unlinkFromAll(),
            icon: RemoveShortcutLink.path,
            onClick: async () => {
              await db.notes.removeFromAllNotebooks(...ids);
              store.refresh();
            }
          });

        if (notebookShortcuts.size > 0 || notebooks.size > 0)
          menuItems.push({ key: "sep3", type: "separator" });

        if (notebookShortcuts.size > 0) {
          notebookShortcuts.forEach((notebook) => {
            menuItems.push({
              type: "button",
              key: notebook.id,
              title: notebook.title,
              icon: Notebook.path,
              isChecked: false,
              onClick: async () => {
                await db.notes.addToNotebook(notebook.id, ...ids);
                store.refresh();
              }
            });
          });

          if (notebooks.size > 0)
            menuItems.push({ key: "sep2", type: "separator" });
        }

        notebooks.forEach((notebook) => {
          menuItems.push({
            type: "button",
            key: notebook.id,
            title: notebook.title,
            icon: Notebook.path,
            isChecked: true,
            onClick: async () => {
              await db.notes.removeFromNotebook(notebook.id, ...ids);
              store.refresh();
            }
          });
        });
        return menuItems;
      }
    }
  ];
}

function tagsMenuItems(ids: string[]): MenuItem[] {
  return [
    {
      type: "button",
      key: "assign-tags",
      title: strings.assignTo(),
      icon: Plus.path,
      onClick: () => AddTagsDialog.show({ noteIds: ids })
    },
    {
      type: "lazy-loader",
      key: "tags-lazy-loader",
      async items() {
        const tags: Map<string, TagType> = new Map();
        const tagShortcuts: Map<string, TagType> = new Map();

        const linkedTags = await db.relations
          .to({ ids, type: "note" }, "tag")
          .resolve();
        linkedTags.forEach((tag) => tags.set(tag.id, tag));

        for (const tag of await db.shortcuts.resolved("tags")) {
          if (tags.has(tag.id)) continue;
          tagShortcuts.set(tag.id, tag);
        }

        const menuItems: MenuItem[] = [];
        if (tags.size > 0)
          menuItems.push(
            {
              type: "button",
              key: "remove-from-all-tags",
              title: strings.removeFromAll(),
              icon: RemoveShortcutLink.path,
              onClick: async () => {
                for (const id of ids) {
                  await db.relations.to({ id, type: "note" }, "tag").unlink();
                }
                tagStore.get().refresh();
                await store.get().refresh();
              }
            },
            { key: "sep", type: "separator" }
          );

        if (tagShortcuts.size > 0) {
          menuItems.push({ key: "sep3", type: "separator" });
          tagShortcuts.forEach((tag) => {
            menuItems.push({
              type: "button",
              key: tag.id,
              title: tag.title,
              icon: TagIcon.path,
              isChecked: false,
              onClick: async () => {
                for (const id of ids) {
                  await db.relations.add(tag, { id, type: "note" });
                }
                await tagStore.get().refresh();
                await store.get().refresh();
              }
            });
          });

          if (tags.size > 0) menuItems.push({ key: "sep2", type: "separator" });
        }

        tags.forEach((tag) => {
          menuItems.push({
            type: "button",
            key: tag.id,
            title: tag.title,
            icon: TagIcon.path,
            isChecked: true,
            onClick: async () => {
              for (const id of ids) {
                await db.relations.unlink(tag, { id, type: "note" });
              }
              await tagStore.get().refresh();
              await store.get().refresh();
            }
          });
        });
        return menuItems;
      }
    }
  ];
}

async function copyNote(noteId: string, format: "md" | "txt") {
  try {
    const note = await db.notes?.note(noteId);
    if (!note) throw new Error(strings.noteDoesNotExist());

    const result = await exportContent(note, {
      format,
      disableTemplate: true,
      unlockVault: Vault.unlockVault
    });
    if (!result) throw new Error(strings.couldNotConvertNote(format));

    await navigator.clipboard.writeText(result);
    showToast("success", strings.noteCopied());
  } catch (e) {
    if (e instanceof Error)
      showToast("error", `${strings.failedToCopyNote()}: ${e.message}.`);
  }
}
