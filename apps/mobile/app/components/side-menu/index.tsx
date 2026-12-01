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

import { showFeatureUnavailable } from "../../services/feature-restriction";
import { mdiClipboardTextOutline } from "@mdi/js";
import { strings } from "@notesnook/intl";
import { useThemeColors } from "@notesnook/theme";
import React from "react";
import { View } from "react-native";
import Svg, { Path } from "react-native-svg";
import Icon from "react-native-vector-icons/MaterialCommunityIcons";
import { openAssistant } from "../../screens/assistant";
import { db } from "../../common/database";
import { useGroupOptions } from "../../hooks/use-group-options";
import { presentSheet, ToastManager } from "../../services/event-manager";
import Navigation from "../../services/navigation";
import { useSettingStore } from "../../stores/use-setting-store";
import { useTagStore } from "../../stores/use-tag-store";
import { useThemeStore } from "../../stores/use-theme-store";
import { deleteItems } from "../../utils/functions";
import { AppFontSize } from "../../utils/size";
import { DefaultAppStyles } from "../../utils/styles";
import { AIIcon } from "../ai-icon";
import { presentDialog } from "../dialog/functions";
import Sort from "../sheets/sort";
import { IconButton } from "../ui/icon-button";
import { Pressable } from "../ui/pressable";
import Paragraph from "../ui/typography/paragraph";
import { SideMenuHome } from "./side-menu-home";
import { presentAddNotebook } from "./side-menu-notebooks";
import { SideMenuTags } from "./side-menu-tags";
import {
  useSideMenuNotebookSelectionStore,
  useSideMenuTagsSelectionStore
} from "./stores";
import { useSideBarDraggingStore } from "./dragging-store";
import { Button } from "../ui/button";
import SettingsService from "../../services/settings";
import { isFeatureAvailable } from "@notesnook/common";
import useGlobalSafeAreaInsets from "../../hooks/use-global-safe-area-insets";

/**
 * Simple Tab View Implementation for the Side bar
 */
type SimpleRoute = {
  key: string;
  title?: string;
};

type SimpleNavigationState = {
  index: number;
  routes: SimpleRoute[];
};

type SimpleTabBarProps = {
  navigationState: SimpleNavigationState;
  jumpTo: (key: string) => void;
};

type SimpleTabViewProps = {
  navigationState: SimpleNavigationState;
  renderScene: ({ route }: { route: SimpleRoute }) => React.ReactNode;
  renderTabBar?: (props: SimpleTabBarProps) => React.ReactNode;
  onIndexChange?: (index: number) => void;
};

const createSceneMap = (
  scenes: Record<string, React.ComponentType<any>>
): ((props: { route: SimpleRoute }) => React.ReactNode) => {
  // eslint-disable-next-line react/display-name
  return ({ route }: { route: SimpleRoute }) => {
    const SceneComponent = scenes[route.key];
    if (!SceneComponent) return null;
    return <SceneComponent />;
  };
};

const SimpleTabView = ({
  navigationState,
  renderScene,
  renderTabBar,
  onIndexChange
}: SimpleTabViewProps) => {
  const loadedKeysRef = React.useRef(new Set<string>());
  const scenesRef = React.useRef(new Map<string, React.ReactNode>());
  const jumpTo = React.useCallback(
    (key: string) => {
      const nextIndex = navigationState.routes.findIndex(
        (route) => route.key === key
      );
      if (nextIndex !== -1 && nextIndex !== navigationState.index) {
        onIndexChange?.(nextIndex);
      }
    },
    [navigationState.index, navigationState.routes, onIndexChange]
  );

  const activeKey = navigationState.routes[navigationState.index]?.key;
  if (activeKey && !loadedKeysRef.current.has(activeKey)) {
    loadedKeysRef.current.add(activeKey);
  }

  const prevRoutesRef = React.useRef(navigationState.routes);
  if (prevRoutesRef.current !== navigationState.routes) {
    prevRoutesRef.current = navigationState.routes;
    scenesRef.current.clear();
  }

  const getSceneForRoute = React.useCallback(
    (route: SimpleRoute) => {
      const cached = scenesRef.current.get(route.key);
      if (cached) return cached;
      const created = renderScene({ route });
      scenesRef.current.set(route.key, created);
      return created;
    },
    [renderScene]
  );

  return (
    <View style={{ flex: 1 }}>
      <View style={{ flex: 1 }}>
        {navigationState.routes.map((route, routeIndex) => (
          <View
            key={route.key}
            style={{
              flex: 1,
              display: navigationState.index === routeIndex ? "flex" : "none"
            }}
          >
            {loadedKeysRef.current.has(route.key)
              ? getSceneForRoute(route)
              : navigationState.index === routeIndex
                ? getSceneForRoute(route)
                : null}
          </View>
        ))}
      </View>

      {renderTabBar ? renderTabBar({ navigationState, jumpTo }) : null}
    </View>
  );
};

const renderScene = createSceneMap({
  home: SideMenuHome,
  tags: SideMenuTags
});

export const SideMenu = React.memo(
  function SideMenu() {
    const { colors } = useThemeColors();
    const insets = useGlobalSafeAreaInsets();
    const appLanguage = useSettingStore(
      (state) => state.settings.appLanguage
    );
    const [index, setIndex] = React.useState(
      () => (SettingsService.getProperty("defaultSidebarTab") === 2 ? 1 : 0)
    );
    const routes = React.useMemo<SimpleRoute[]>(() => [
      {
        key: "home",
        title: strings.home()
      },
      {
        key: "tags",
        title: strings.tags()
      }
    ], [appLanguage]);

    return (
      <View
        style={{
          flex: 1,
          backgroundColor: colors.primary.background,
          paddingTop: insets.top,
          paddingBottom: insets.bottom
        }}
      >
        <SimpleTabView
          navigationState={{ index, routes }}
          renderTabBar={(props) => <TabBar {...props} />}
          renderScene={renderScene}
          onIndexChange={setIndex}
        />
      </View>
    );
  }
);

const TabBar = (props: SimpleTabBarProps) => {
  useSettingStore((state) => state.settings.appLanguage);
  const dragging = useSideBarDraggingStore((state) => state.dragging);
  const { colors, isDark } = useThemeColors();
  const isTags = props.navigationState.routes[props.navigationState.index]?.key === "tags";
  const groupOptions = useGroupOptions(isTags ? "tags" : "notebooks");
  const notebookSelectionEnabled = useSideMenuNotebookSelectionStore(
    (state) => state.enabled
  );
  const tagSelectionEnabled = useSideMenuTagsSelectionStore(
    (state) => state.enabled
  );
  const isSelectionEnabled = notebookSelectionEnabled || tagSelectionEnabled;

  return (
    <View
      style={{
        flexDirection: "row",
        width: "100%",
        justifyContent: "space-between",
        flexWrap: "wrap",
        rowGap: 4,
        backgroundColor: colors.primary.background,
        paddingHorizontal: DefaultAppStyles.GAP,
        paddingVertical: DefaultAppStyles.GAP_SMALL,
        borderTopWidth: 1,
        borderTopColor: colors.primary.border
      }}
    >
      {isSelectionEnabled ? (
        <>
          {[
            {
              id: "selectAll",
              title: strings.selectAll(),
              icon: "check-all"
            },
            {
              id: "delete",
              title: strings.delete(),
              icon: "delete"
            },
            {
              id: "move",
              title: strings.move(),
              icon: "arrow-right-bold-box-outline",
              hidden: !notebookSelectionEnabled
            },
            {
              id: "close",
              title: strings.close(),
              icon: "close"
            }
          ].map((item) =>
            item.hidden ? null : (
              <React.Fragment key={item.id}>
                <Pressable
                  onPress={async () => {
                    switch (item.id) {
                      case "selectAll": {
                        if (notebookSelectionEnabled) {
                          useSideMenuNotebookSelectionStore
                            .getState()
                            .selectAll?.();
                        } else {
                          useSideMenuTagsSelectionStore
                            .getState()
                            .selectAll?.();
                        }

                        break;
                      }
                      case "delete": {
                        if (notebookSelectionEnabled) {
                          const ids = useSideMenuNotebookSelectionStore
                            .getState()
                            .getSelectedItemIds();
                          deleteItems("notebook", ids);
                        } else {
                          const ids = useSideMenuTagsSelectionStore
                            .getState()
                            .getSelectedItemIds();
                          await deleteItems("tag", ids);
                        }
                        break;
                      }
                      case "move": {
                        const ids = useSideMenuNotebookSelectionStore
                          .getState()
                          .getSelectedItemIds();
                        if (!ids.length) {
                          ToastManager.show({
                            context: "local",
                            type: "error",
                            message: strings.noNotebooksSelectedToMove()
                          });
                          return;
                        }
                        const notebooks = await db.notebooks.all.items(ids);
                        Navigation.navigate("MoveNotebook", {
                          selectedNotebooks: notebooks
                        });
                        break;
                      }
                      case "close": {
                        useSideMenuNotebookSelectionStore.setState({
                          enabled: false,
                          selection: {}
                        });
                        useSideMenuTagsSelectionStore.setState({
                          enabled: false,
                          selection: {}
                        });
                        break;
                      }
                    }
                  }}
                  style={{
                    borderRadius: 10,
                    paddingVertical: 2,
                    width: "25%"
                  }}
                  type="plain"
                >
                  <Icon
                    name={item.icon}
                    color={colors.primary.icon}
                    size={AppFontSize.lg}
                  />
                  <Paragraph
                    color={colors.primary.paragraph}
                    size={AppFontSize.xxxs - 1}
                  >
                    {item.title}
                  </Paragraph>
                </Pressable>
              </React.Fragment>
            )
          )}
        </>
      ) : (
        <>
          {dragging ? (
            <Button
              onPress={() => {
                useSideBarDraggingStore.setState({
                  dragging: false
                });
              }}
              style={{
                width: "100%"
              }}
              type="accent"
              testID="check"
              title={strings.done()}
              icon={"check"}
              iconSize={AppFontSize.lg - 2}
            />
          ) : (
            <>
              <View
                style={{
                  flexDirection: "row",
                  gap: DefaultAppStyles.GAP_SMALL
                }}
              >
                <Pressable
                  testID="tab-home"
                  accessibilityLabel={strings.home()}
                  onPress={() => props.jumpTo("home")}
                  style={{ borderRadius: 10, width: 40, height: 40 }}
                  type={isTags ? "plain" : "selected"}
                >
                  <Icon
                    name="home-outline"
                    color={isTags ? colors.primary.icon : colors.selected.icon}
                    size={AppFontSize.lg}
                  />
                </Pressable>
                <Pressable
                  testID="tab-tags"
                  accessibilityLabel={strings.tags()}
                  onPress={() => {
                    props.jumpTo("tags");
                    Navigation.routeNeedsUpdate(
                      "Tags",
                      Navigation.routeUpdateFunctions.Tags
                    );
                  }}
                  style={{ borderRadius: 10, width: 40, height: 40 }}
                  type={isTags ? "selected" : "plain"}
                >
                  <Icon
                    name="pound"
                    color={isTags ? colors.selected.icon : colors.primary.icon}
                    size={AppFontSize.lg}
                  />
                </Pressable>
                <IconButton
                  name="notebook-plus"
                  testID="sidebar-create-notebook"
                  accessibilityLabel={strings.addNotebook()}
                  onPress={presentAddNotebook}
                  size={AppFontSize.lg}
                  style={{ borderRadius: 10, width: 40, height: 40 }}
                  top={0}
                  bottom={0}
                  left={0}
                  right={0}
                />
                <Pressable
                  testID="sidebar-ai"
                  accessibilityLabel="Lume AI"
                  accessibilityRole="button"
                  onPress={openAssistant}
                  style={{ borderRadius: 10, width: 40, height: 40 }}
                  type="plain"
                >
                  <AIIcon color={colors.primary.accent} size={AppFontSize.lg} />
                </Pressable>
                <Pressable
                  testID="sidebar-clipboard"
                  accessibilityLabel="跨端剪贴板"
                  accessibilityRole="button"
                  onPress={Navigation.openClipboard}
                  style={{ borderRadius: 10, width: 40, height: 40 }}
                  type="plain"
                >
                  <Svg width={AppFontSize.lg} height={AppFontSize.lg} viewBox="0 0 24 24" accessible={false}>
                    <Path fill={colors.primary.icon} d={mdiClipboardTextOutline} />
                  </Svg>
                </Pressable>
              </View>

              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  marginLeft: "auto",
                  gap: DefaultAppStyles.GAP_SMALL
                }}
              >
                {isTags ? (
                  <IconButton
                    name="plus"
                    testID="sidebar-add-button"
                    size={AppFontSize.lg - 2}
                    top={10}
                    color={colors.primary.icon}
                    onPress={async () => {
                      const tagsFeature = await isFeatureAvailable("tags");
                      if (!tagsFeature.isAllowed) {
                        showFeatureUnavailable(tagsFeature);
                        return;
                      }
                      presentDialog({
                        title: strings.addTag(),
                        paragraph: strings.addTagDesc(),
                        input: true,
                        positiveText: strings.add(),
                        positivePress: async (tag) => {
                          if (tag) {
                            await db.tags.add({ title: tag });
                            useTagStore.getState().refresh();
                            return true;
                          }
                          ToastManager.show({
                            context: "local",
                            type: "error",
                            message: strings.allFieldsRequired()
                          });
                          return false;
                        }
                      });
                    }}
                    style={{ width: 35, height: 35 }}
                  />
                ) : null}
                <IconButton
                  name={
                    groupOptions?.sortDirection === "asc"
                      ? "sort-ascending"
                      : "sort-descending"
                  }
                  top={10}
                  testID="sidebar-sort-button"
                  color={colors.primary.icon}
                  onPress={() => {
                    presentSheet({
                      component: (
                        <Sort
                          dataType={isTags ? "tag" : "notebook"}
                          group={isTags ? "tags" : "notebooks"}
                          hideGroupOptions
                        />
                      )
                    });
                  }}
                  style={{ width: 35, height: 35 }}
                  size={AppFontSize.lg - 2}
                />

                {!isTags ? (
                  <>
                    <IconButton
                      onPress={() => {
                        SettingsService.set({
                          useSystemTheme: false
                        });
                        useThemeStore.getState().setColorScheme();
                      }}
                      style={{
                        width: 28,
                        height: 28
                      }}
                      top={10}
                      testID="sidebar-theme-button"
                      color={colors.primary.icon}
                      name={isDark ? "weather-night" : "weather-sunny"}
                      size={AppFontSize.lg - 2}
                    />
                  </>
                ) : null}
              </View>
            </>
          )}
        </>
      )}
    </View>
  );
};

export default SideMenu;
