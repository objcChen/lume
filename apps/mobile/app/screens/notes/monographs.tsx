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
import React, { useState } from "react";
import { View } from "react-native";
import NotesPage from ".";
import { db } from "../../common/database";
import { Button } from "../../components/ui/button";
import Navigation, { NavigationProps } from "../../services/navigation";
import { NotesScreenParams } from "../../stores/use-navigation-store";
import { useSelectionStore } from "../../stores/use-selection-store";
import {
  getPlaceholderData,
  openEditor,
  openMonographsWebpage
} from "./common";

export const getMonographPlaceholderData = () => ({
  title: strings.yourMonographs(),
  paragraph: strings.monographsEmpty(),
  button: strings.learnMoreMonographs(),
  action: openMonographsWebpage,
  loading: strings.loadingMonographs(),
  type: "monograph",
  buttonIcon: "information-outline"
});

export const Monographs = ({
  navigation,
  route
}: NavigationProps<"Monographs">) => {
  const [published, setPublished] = useState(false);
  const selectionMode = useSelectionStore((state) => state.selectionMode);

  return (
    <NotesPage
      key={published ? "published" : "unfiled"}
      navigation={navigation}
      route={route}
      get={published ? getPublishedNotes : Monographs.get}
      title={published ? "已发布" : strings.routes.Monographs()}
      searchItems={published ? publishedNotes : unfiledNotes}
      placeholder={
        published
          ? getMonographPlaceholderData()
          : {
              ...getPlaceholderData(),
              title: "未归入笔记本",
              paragraph: "没有关联笔记本的笔记会显示在这里。"
            }
      }
      onPressFloatingButton={published ? openMonographsWebpage : openEditor}
      publishedOnly={published}
      listControls={
        !selectionMode && (
          <View style={{ flexDirection: "row", paddingHorizontal: 12 }}>
            <Button
              style={{ flex: 1 }}
              type={published ? "transparent" : "selected"}
              bold={!published}
              accessibilityRole="tab"
              accessibilityState={{ selected: !published }}
              title="未归入笔记本"
              onPress={() => setPublished(false)}
            />
            <Button
              style={{ flex: 1 }}
              type={published ? "selected" : "transparent"}
              bold={published}
              accessibilityRole="tab"
              accessibilityState={{ selected: published }}
              title="已发布"
              onPress={() => setPublished(true)}
            />
          </View>
        )
      }
      canGoBack={route.params?.canGoBack}
      focusControl={true}
    />
  );
};

const unfiledNotes = () => db.notes.unfiled;
const publishedNotes = () => db.monographs.all;

Monographs.get = async (params?: NotesScreenParams, grouped = true) => {
  const notes = unfiledNotes();
  return grouped
    ? notes.grouped(db.settings.getGroupOptions("notes"))
    : notes.items();
};

const getPublishedNotes = async (
  params?: NotesScreenParams,
  grouped = true
) => {
  const notes = publishedNotes();
  return grouped
    ? notes.grouped(db.settings.getGroupOptions("notes"))
    : notes.items();
};

Monographs.navigate = (canGoBack?: boolean) => {
  Navigation.navigate<"Monographs">("Monographs", {
    type: "monograph",
    id: "Monographs",
    canGoBack: canGoBack as boolean
  });
};
export default Monographs;
