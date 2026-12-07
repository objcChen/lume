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
  BaseTrashItem,
  Color,
  Note,
  Reminder,
  TrashItem
} from "@notesnook/core";
import { useThemeColors } from "@notesnook/theme";
import { EntityLevel, decode } from "entities";
import React from "react";
import { View } from "react-native";
import Icon from "react-native-vector-icons/MaterialCommunityIcons";
import { useLumeSharing } from "../../../services/lume-sharing";
import { useIsCompactModeEnabled } from "../../../hooks/use-is-compact-mode-enabled";
import useNavigationStore, {
  RouteParams
} from "../../../stores/use-navigation-store";
import { useRelationStore } from "../../../stores/use-relation-store";
import { AppFontSize } from "../../../utils/size";

import {
  NotebooksWithDateEdited,
  TagsWithDateEdited
} from "@notesnook/common";
import { strings } from "@notesnook/intl";
import { notesnook } from "../../../../e2e/test.ids";
import useIsSelected from "../../../hooks/use-selected";
import { useSelectionStore } from "../../../stores/use-selection-store";
import { DefaultAppStyles } from "../../../utils/styles";
import { Properties } from "../../properties";
import AppIcon from "../../ui/AppIcon";
import { IconButton } from "../../ui/icon-button";
import { ReminderTime } from "../../ui/reminder-time";
import Heading from "../../ui/typography/heading";
import Paragraph from "../../ui/typography/paragraph";
import { ExpiryDate } from "../../ui/expiry-date";

type NoteItemProps = {
  item: Note | BaseTrashItem<Note>;
  index: number;
  tags?: TagsWithDateEdited;
  notebooks?: NotebooksWithDateEdited;
  color?: Color;
  reminder?: Reminder;
  attachmentsCount: number;
  isTrash?: boolean;
  noOpen?: boolean;
  locked?: boolean;
  renderedInRoute?: keyof RouteParams;
};

const NoteItem = ({
  item,
  isTrash,
  color,
  notebooks,
  reminder,
  tags,
  attachmentsCount,
  locked,
  noOpen = false,
  renderedInRoute
}: NoteItemProps) => {
  const { colors } = useThemeColors();
  const compactMode = useIsCompactModeEnabled(
    (item as TrashItem).itemType || item.type
  );
  const _update = useRelationStore((state) => state.updater);
  const primaryColors = colors.primary;
  const selectionMode = useSelectionStore((state) => state.selectionMode);
  const [selected] = useIsSelected(item);
  const shared = useLumeSharing((state) => state.noteIds[item.id]);
  const hasTitleIcons = Boolean(
    (shared && !isTrash) ||
      item.conflicted ||
      locked ||
      (!isTrash && reminder)
  );
  const hasExcerptRow = Boolean(item.headline || (!isTrash && attachmentsCount > 0));
  return (
    <>
      <View
        style={{
          flexGrow: 1,
          flexShrink: 1
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            paddingRight: 10,
            gap: 4
          }}
        >
          {hasTitleIcons ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                flexShrink: 0
              }}
            >
              {shared && !isTrash ? (
                <AppIcon
                  name="account-multiple-outline"
                  size={AppFontSize.sm}
                  color={primaryColors.icon}
                  accessibilityLabel="已共享"
                />
              ) : null}
              {item.conflicted ? (
                <Icon
                  name="alert-circle"
                  size={AppFontSize.sm}
                  color={colors.error.accent}
                />
              ) : null}
              {locked ? (
                <Icon
                  name="lock"
                  testID="note-locked-icon"
                  size={AppFontSize.xs}
                  color={primaryColors.icon}
                />
              ) : null}
              {!isTrash && reminder ? (
                <Icon
                  name="bell-outline"
                  size={AppFontSize.xs}
                  color={color?.colorCode || primaryColors.icon}
                />
              ) : null}
            </View>
          ) : null}
          {compactMode ? (
            <Paragraph
              numberOfLines={1}
              color={color?.colorCode || primaryColors.heading}
              size={AppFontSize.sm + 0.5}
              style={{ flexShrink: 1, flex: 1 }}
            >
              {item.title}
            </Paragraph>
          ) : (
            <Heading
              numberOfLines={1}
              color={color?.colorCode || primaryColors.heading}
              size={AppFontSize.sm + 1}
              style={{ flexShrink: 1, flex: 1 }}
            >
              {item.title}
            </Heading>
          )}
        </View>

        {hasExcerptRow ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              marginTop: 2,
              gap: 4
            }}
          >
            {!isTrash && attachmentsCount > 0 ? (
              <Icon
                name="attachment"
                size={AppFontSize.xxs}
                color={colors.secondary.paragraph}
                style={{ opacity: 0.85 }}
              />
            ) : null}
            {item.headline ? (
              <Paragraph
                color={colors.secondary.paragraph}
                size={AppFontSize.xxs}
                numberOfLines={1}
                ellipsizeMode="tail"
                style={{
                  flex: 1,
                  flexShrink: 1,
                  opacity: 0.85
                }}
              >
                {decode(item.headline, {
                  level: EntityLevel.HTML
                }).replace(/\s+/g, " ").trim()}
              </Paragraph>
            ) : null}
          </View>
        ) : null}

        {isTrash && !compactMode ? (
          <View
            style={{
              flexDirection: "row",
              justifyContent: "flex-start",
              alignItems: "center",
              width: "100%",
              marginTop: 4
            }}
          >
            <Paragraph
              color={primaryColors.accent}
              size={AppFontSize.xxs}
              style={{
                marginRight: 6
              }}
            >
              {strings.note()}
            </Paragraph>
          </View>
        ) : null}
      </View>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center"
        }}
      >

        {selectionMode === "note" || selectionMode === "trash" ? (
          <>
            <View
              style={{
                height: 35,
                width: 35,
                alignItems: "center",
                justifyContent: "center"
              }}
            >
              <AppIcon
                name={selected ? "checkbox-outline" : "checkbox-blank-outline"}
                color={selected ? colors.selected.icon : colors.primary.icon}
                size={AppFontSize.lg}
              />
            </View>
          </>
        ) : (
          <IconButton
            testID={notesnook.listitem.menu}
            color={colors.secondary.icon}
            name="dots-horizontal"
            size={AppFontSize.lg}
            onPress={() => !noOpen && Properties.present(item)}
            style={{
              justifyContent: "center",
              height: 35,
              width: 35,
              borderRadius: 100,
              alignItems: "center"
            }}
          />
        )}
      </View>
    </>
  );
};

export default NoteItem;
