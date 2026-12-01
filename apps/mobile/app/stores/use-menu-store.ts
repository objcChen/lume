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
  Color,
  Notebook,
  SideBarHideableSection,
  SideBarSection,
  Tag
} from "@notesnook/core";
import { create } from "zustand";
import { db } from "../common/database";

type MenuOrderSection = Exclude<SideBarSection, "notebooks">;

export interface MenuStore {
  menuPins: (Notebook | Tag)[];
  colorNotes: Color[];
  setMenuPins: () => void;
  setColorNotes: () => void;
  clearAll: () => void;
  loadingShortcuts: boolean;
  loadingColors: boolean;
  order: Record<MenuOrderSection, string[]>;
  hiddenItems: Record<SideBarHideableSection, string[]>;
}

export const useMenuStore = create<MenuStore>((set, get) => ({
  menuPins: [],
  colorNotes: [],
  loadingShortcuts: true,
  loadingColors: true,
  order: {
    colors: [],
    shortcuts: [],
    routes: []
  },
  hiddenItems: {
    colors: [],
    routes: []
  },
  setMenuPins: () => {
    db.shortcuts.resolved().then((shortcuts) => {
      set({ menuPins: [...(shortcuts as [])], loadingShortcuts: false });
    });
    const sections: MenuOrderSection[] = ["colors", "shortcuts", "routes"];
    const order: Record<MenuOrderSection, string[]> = {
      colors: [],
      shortcuts: [],
      routes: []
    };
    const hiddenItems: Record<SideBarHideableSection, string[]> = {
      colors: [],
      routes: []
    };
    for (const section of sections) {
      order[section] = db.settings.getSideBarOrder(section);
      if (section !== "shortcuts")
        hiddenItems[section] = db.settings.getSideBarHiddenItems(section);
    }

    if (
      JSON.stringify(get().order || {}) !== JSON.stringify(order || {}) ||
      JSON.stringify(get().hiddenItems || {}) !==
        JSON.stringify(hiddenItems || {})
    ) {
      set({
        order: order,
        hiddenItems: hiddenItems
      });
    }
  },
  setColorNotes: () => {
    db.colors?.all
      .items(undefined, {
        sortBy: "dateCreated",
        sortDirection: "asc"
      })
      .then((colors) => {
        set({
          colorNotes: colors,
          loadingColors: false
        });
      });
  },
  clearAll: () => set({ menuPins: [], colorNotes: [] })
}));
