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
import React, { useEffect } from "react";
import { Header } from "../../components/header";
import List from "../../components/list";
import SelectionHeader from "../../components/selection-header";
import { useNavigationFocus } from "../../hooks/use-navigation-focus";
import { getLumeSharedNotes, useLumeSharing } from "../../services/lume-sharing";
import Navigation, { NavigationProps } from "../../services/navigation";
import useNavigationStore from "../../stores/use-navigation-store";
import { useSettingStore } from "../../stores/use-setting-store";
import { useSharedNotes } from "../../stores/use-shared-notes-store";

const title = "共享";

export default function SharedNotes({
  navigation,
  route
}: NavigationProps<"SharedNotes">) {
  const [notes, loading, refresh] = useSharedNotes();
  const noteIds = useLumeSharing((state) => state.noteIds);
  const isAppLoading = useSettingStore((state) => state.isAppLoading);

  useEffect(() => {
    if (!isAppLoading) void refresh();
  }, [isAppLoading, noteIds, refresh]);

  useNavigationFocus(navigation, {
    onFocus: () => {
      Navigation.routeNeedsUpdate(route.name, refresh);
      useNavigationStore.getState().setFocusedRouteId(route.name);
      return false;
    },
    onBlur: () => false
  });

  return (
    <>
      <Header
        renderedInRoute={route.name}
        title={title}
        canGoBack={false}
        hasSearch
        id={route.name}
        onSearch={() => {
          Navigation.push("Search", {
            placeholder: strings.searchInRoute(title),
            type: "note",
            title,
            route: route.name,
            items: getLumeSharedNotes()
          });
        }}
      />
      <List
        data={notes}
        dataType="note"
        groupType="notes"
        renderedInRoute={route.name}
        loading={loading}
        onRefresh={refresh}
        headerTitle={title}
        placeholder={{
          title: "暂无共享笔记",
          paragraph: "你共享的和别人共享给你的笔记会显示在这里。",
          loading: "正在加载共享笔记…"
        }}
      />
      <SelectionHeader
        id={route.name}
        items={notes}
        type="note"
        renderedInRoute={route.name}
      />
    </>
  );
}
