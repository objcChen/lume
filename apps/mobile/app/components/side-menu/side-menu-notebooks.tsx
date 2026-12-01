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
import { isFeatureAvailable } from "@notesnook/common";
import {
  EVENTS,
  moveSidebarItem,
  Notebook,
  orderSidebarItems
} from "@notesnook/core";
import { strings } from "@notesnook/intl";
import React, { useEffect } from "react";
import { View } from "react-native";
import { db } from "../../common/database";
import NotebookScreen from "../../screens/notebook";
import { hideSheet, ToastManager } from "../../services/event-manager";
import Navigation from "../../services/navigation";
import { TreeItem } from "../../stores/create-notebook-tree-stores";
import useNavigationStore from "../../stores/use-navigation-store";
import { useNotebooks } from "../../stores/use-notebook-store";
import { useRelationStore } from "../../stores/use-relation-store";
import { DefaultAppStyles } from "../../utils/styles";
import { Properties } from "../properties";
import { AddNotebookSheet } from "../sheets/add-notebook";
import { Button } from "../ui/button";
import { NotebookItem } from "./notebook-item";
import {
  useSideMenuNotebookExpandedStore,
  useSideMenuNotebookSelectionStore,
  useSideMenuNotebookTreeStore
} from "./stores";

useSideMenuNotebookSelectionStore.setState({
  multiSelect: true
});

export async function presentAddNotebook() {
  const feature = await isFeatureAvailable("notebooks");
  if (!feature.isAllowed) {
    showFeatureUnavailable(feature);
    return;
  }
  AddNotebookSheet.present();
}

export const SideMenuNotebooks = () => {
  const tree = useSideMenuNotebookTreeStore((state) => state.tree);
  const [notebooks, loading] = useNotebooks();
  const [order, setOrder] = React.useState(() =>
    db.settings.getSideBarOrder("notebooks")
  );
  useEffect(() => {
    const refresh = () => setOrder(db.settings.getSideBarOrder("notebooks"));
    const updates = db.eventManager.subscribe(
      EVENTS.databaseUpdated,
      ({ collection }) => {
        if (collection === "settings") refresh();
      }
    );
    const sync = db.eventManager.subscribe(EVENTS.syncCompleted, refresh);
    refresh();
    return () => {
      updates.unsubscribe();
      sync.unsubscribe();
    };
  }, [notebooks]);

  const siblingsByParent = React.useMemo(() => {
    const groups = new Map<string, (TreeItem & { id: string })[]>();
    for (const item of tree) {
      const siblings = groups.get(item.parentId) ?? [];
      siblings.push({ ...item, id: item.notebook.id });
      groups.set(item.parentId, siblings);
    }
    for (const [id, siblings] of groups)
      groups.set(id, orderSidebarItems(siblings, order));
    return groups;
  }, [tree, order]);
  const relationUpdater = useRelationStore((state) => state.updater);

  useEffect(() => {
    if (loading || !notebooks) return;
    if (notebooks.placeholders.length === 0) {
      useSideMenuNotebookTreeStore.getState().setTree([]);
      return;
    }

    let active = true;
    async function loadRootNotebooks() {
      if (!notebooks) return;
      const roots: Notebook[] = [];
      for (let index = 0; index < notebooks.placeholders.length; index++) {
        const { item } = await notebooks.item(index);
        if (item) roots.push(item);
      }
      const store = useSideMenuNotebookTreeStore.getState();
      const items = await store.addNotebooks("root", roots, 0, []);
      if (active) store.setTree(items);
    }
    loadRootNotebooks().catch((error) => {
      if (active) ToastManager.error(error, "Failed to load notebooks");
    });
    return () => {
      active = false;
    };
  }, [loading, notebooks, relationUpdater]);

  useEffect(() => {
    useSideMenuNotebookSelectionStore.setState({
      selectAll: async () => {
        const allNotebooks = await db.notebooks.all.items();
        const allSelected = allNotebooks.every((notebook) => {
          return (
            useSideMenuNotebookSelectionStore.getState().selection[
              notebook.id
            ] === "selected"
          );
        });

        if (allSelected) {
          useSideMenuNotebookSelectionStore.setState({
            selection: {}
          });
          return;
        }

        useSideMenuNotebookSelectionStore.setState({
          selection: allNotebooks.reduce((acc: any, item) => {
            acc[item.id] = "selected";
            return acc;
          }, {})
        });
      }
    });
  }, []);

  if (loading || !notebooks) return null;

  if (notebooks.placeholders.length === 0) {
    return (
      <Button
        title={strings.addNotebook()}
        icon="notebook-plus"
        type="secondary"
        testID="sidebar-create-first-notebook"
        onPress={presentAddNotebook}
        style={{ marginBottom: DefaultAppStyles.GAP_VERTICAL }}
      />
    );
  }

  let index = 0;
  function renderBranch(
    parentId: string,
    ancestors: string[] = []
  ): React.ReactNode {
    const siblings = (siblingsByParent.get(parentId) ?? []).filter(
      ({ id }) => !ancestors.includes(id)
    );
    const ids = siblings.map((sibling) => sibling.id);
    return siblings.map((item, position) => (
      <React.Fragment key={`${parentId}-${item.id}`}>
        <NotebookItemWrapper
          index={index++}
          item={item}
          previous={ids[position - 1]}
          next={ids[position + 1]}
          move={async (target) => {
            const saved = db.settings.getSideBarOrder("notebooks");
            try {
              await db.settings.setSideBarOrder(
                "notebooks",
                moveSidebarItem(saved, ids, item.id, target)
              );
              setOrder(db.settings.getSideBarOrder("notebooks"));
            } catch (error) {
              ToastManager.error(error as Error, "无法调整笔记本顺序");
            }
          }}
        />
        {renderBranch(item.id, [...ancestors, item.id])}
      </React.Fragment>
    ));
  }
  return <>{renderBranch("root")}</>;
};

function NotebookItemWrapper({
  item,
  index,
  previous,
  next,
  move
}: {
  item: TreeItem;
  index: number;
  previous?: string;
  next?: string;
  move: (target: string) => Promise<void>;
}) {
  const expanded = useSideMenuNotebookExpandedStore(
    (state) => state.expanded[item.notebook.id]
  );
  const selectionEnabled = useSideMenuNotebookSelectionStore(
    (state) => state.enabled
  );
  const selected = useSideMenuNotebookSelectionStore(
    (state) => state.selection[item.notebook.id] === "selected"
  );
  const focused = useNavigationStore(
    (state) => state.focusedRouteId === item.notebook.id
  );

  const onItemUpdate = React.useCallback(async () => {
    const notebook = await db.notebooks.notebook(item.notebook.id);
    if (notebook) {
      useSideMenuNotebookTreeStore
        .getState()
        .updateItem(item.notebook.id, notebook);
      if (expanded) {
        useSideMenuNotebookTreeStore
          .getState()
          .setTree(
            await useSideMenuNotebookTreeStore
              .getState()
              .fetchAndAdd(item.notebook.id, item.depth + 1)
          );
      }
    } else {
      useSideMenuNotebookTreeStore.getState().removeItem(item.notebook.id);
    }
  }, [expanded, item.depth, item.notebook.id]);

  return (
    <View
      style={{
        marginBottom: DefaultAppStyles.GAP_VERTICAL_SMALL
      }}
    >
      <NotebookItem
        item={item}
        index={index}
        expanded={expanded}
        onToggleExpanded={async () => {
          useSideMenuNotebookExpandedStore
            .getState()
            .setExpanded(item.notebook.id);
          if (!expanded) {
            useSideMenuNotebookTreeStore
              .getState()
              .setTree(
                await useSideMenuNotebookTreeStore
                  .getState()
                  .fetchAndAdd(item.notebook.id, item.depth + 1)
              );
          } else {
            useSideMenuNotebookTreeStore
              .getState()
              .removeChildren(item.notebook.id);
          }
        }}
        selected={selected}
        selectionEnabled={selectionEnabled}
        selectionStore={useSideMenuNotebookSelectionStore}
        onItemUpdate={onItemUpdate}
        focused={focused}
        onPress={() => {
          NotebookScreen.navigate(item.notebook, false);
          Navigation.closeDrawer();
        }}
        onLongPress={() => {
          Properties.present(item.notebook, false, [
            ...(previous
              ? [
                  {
                    id: "move-up",
                    title: "上移",
                    icon: "arrow-up",
                    onPress: () => {
                      hideSheet();
                      void move(previous);
                    }
                  }
                ]
              : []),
            ...(next
              ? [
                  {
                    id: "move-down",
                    title: "下移",
                    icon: "arrow-down",
                    onPress: () => {
                      hideSheet();
                      void move(next);
                    }
                  }
                ]
              : []),
            {
              id: "select",
              title: strings.select() + " " + strings.dataTypes["notebook"](),
              icon: "checkbox-outline",
              onPress: () => {
                const store = useSideMenuNotebookSelectionStore;
                store.setState({
                  enabled: true,
                  selection: {}
                });
                store.getState().markAs(item.notebook, "selected");
              }
            }
          ]);
        }}
      />
    </View>
  );
}
