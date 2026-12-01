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
import { strings } from "@notesnook/intl";
import { useThemeColors } from "@notesnook/theme";
import React from "react";
import { FlatList, View } from "react-native";
import { DraxProvider, DraxScrollView } from "react-native-drax";
import { useMenuStore } from "../../stores/use-menu-store";
import { useSettingStore } from "../../stores/use-setting-store";
import { MenuItemsList, SideMenuItem } from "../../utils/menu-items";
import { DefaultAppStyles } from "../../utils/styles";
import { MenuItemProperties } from "../sheets/menu-item-properties";
import { ColorSection } from "./color-section";
import { MenuItem } from "./menu-item";
import { PinnedSection } from "./pinned-section";
import { SideMenuHeader } from "./side-menu-header";
import { SideMenuNotebooks } from "./side-menu-notebooks";

import { UpcomingReminders } from "./upcoming-reminders";

const drawerItems: SideMenuItem[] = [
  ...MenuItemsList.filter((item) => item.id === "Reminders"),
  {
    dataType: "note",
    id: "SharedNotes",
    title: "共享",
    icon: "account-multiple-outline",
    type: "side-menu-item"
  },
  ...MenuItemsList.filter((item) =>
    ["Favorites", "Archive", "Trash"].includes(item.id)
  )
];

export function SideMenuHome() {
  const { colors } = useThemeColors();
  const [isAppLoading, introCompleted] = useSettingStore((state) => [
    state.isAppLoading,
    state.settings.introCompleted
  ]);
  const hiddenItems = useMenuStore((state) => state.hiddenItems["routes"]);

  return (
    <View
      style={{
        height: "100%",
        width: "100%",
        backgroundColor: colors.primary.background,
        gap: DefaultAppStyles.GAP,
        paddingTop: DefaultAppStyles.GAP_VERTICAL
      }}
    >
      <SideMenuHeader />

      {!isAppLoading && introCompleted ? (
        <DraxProvider>
          <FlatList
            renderScrollComponent={(props) => <DraxScrollView {...props} />}
            data={[0]}
            keyboardDismissMode="interactive"
            keyboardShouldPersistTaps="handled"
            keyExtractor={() => "scroll-items"}
            bounces={false}
            renderItem={() => (
              <>
                <SideMenuNotebooks />
                {drawerItems
                  .filter((item) => !hiddenItems.includes(item.id))
                  .map((item, index) => (
                    <MenuItem
                      key={item.id}
                      item={{
                        ...item,
                        title:
                          strings.routes[
                            item.title as keyof typeof strings.routes
                          ]?.() || item.title,
                        onLongPress: () => MenuItemProperties.present(item)
                      }}
                      testID={item.id}
                      index={index}
                    />
                  ))}
                <ColorSection />
                <PinnedSection />
                <UpcomingReminders />
              </>
            )}
            style={{
              paddingHorizontal: DefaultAppStyles.GAP
            }}
            nestedScrollEnabled={false}
          />
        </DraxProvider>
      ) : null}
    </View>
  );
}
