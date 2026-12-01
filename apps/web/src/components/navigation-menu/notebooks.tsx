import { usePromise } from "@notesnook/common";
import {
  EVENTS,
  moveSidebarItem,
  Notebook,
  orderSidebarItems
} from "@notesnook/core";
import { Button, Flex, Text } from "@theme-ui/components";
import { useEffect, useState } from "react";
import { db } from "../../common/db";
import useLocation from "../../hooks/use-location";
import { Menu } from "../../hooks/use-menu";
import { navigate } from "../../navigation";
import { useStore as useAppStore } from "../../stores/app-store";
import { useStore as useNoteStore } from "../../stores/note-store";
import { useStore as useNotebookStore } from "../../stores/notebook-store";
import { useStore as useUserStore } from "../../stores/user-store";
import { showToast } from "../../utils/toast";
import { CREATE_BUTTON_MAP } from "../../common";
import { MoreHorizontal, Notebook2, Plus } from "../icons";
import { SharePeople, sharingAction } from "../shared-notes/actions";
import { SharedNotes } from "../shared-notes";
import { useSharedNotes } from "../shared-notes/service";
import { SortableNavigationItem } from "./navigation-item";

export function SidebarNotebooks({ collapse }: { collapse: () => void }) {
  const account = useUserStore((state) => state.user?.id);
  const revision = useNotebookStore((state) => state.notebooks);
  const incoming = useSharedNotes((state) => state.incomingNotebooks);
  const [openedNotebook, setOpenedNotebook] = useState<string>();
  const [order, setOrder] = useState(() =>
    db.settings.getSideBarOrder("notebooks")
  );
  useEffect(() => {
    const refresh = () => setOrder(db.settings.getSideBarOrder("notebooks"));
    const sync = db.eventManager.subscribe(EVENTS.syncCompleted, refresh);
    refresh();
    return () => {
      sync.unsubscribe();
    };
  }, [account]);
  const result = usePromise(
    async () => ({
      account,
      notebooks: await db.notebooks.roots.items(
        undefined,
        db.settings.getGroupOptions("notebooks")
      )
    }),
    [account, revision]
  );
  if (result.status !== "fulfilled" || result.value.account !== account)
    return null;
  const notebooks: SidebarNotebook[] = [
    ...result.value.notebooks,
    ...Object.entries(incoming).map(([shareId, title]) => ({
      id: `lume-${shareId}`,
      shareId,
      title
    }))
  ];
  return (
    <>
      {notebooks.length === 0 ? (
        <Button
          variant="secondary"
          onClick={CREATE_BUTTON_MAP.notebooks.onClick}
        >
          <Plus size={15} /> {CREATE_BUTTON_MAP.notebooks.title}
        </Button>
      ) : (
        <NotebookBranch
          notebooks={notebooks}
          ancestors={[]}
          order={order}
          setOrder={setOrder}
          collapse={collapse}
          openSharedNotebook={setOpenedNotebook}
        />
      )}
      {account && openedNotebook && incoming[openedNotebook] && (
        <SharedNotes
          account={account}
          notebookId={openedNotebook}
          close={() => setOpenedNotebook(undefined)}
        />
      )}
    </>
  );
}

type SidebarNotebook =
  | Notebook
  | { id: string; shareId: string; title: string };
type MoveAction = {
  type: "button";
  key: string;
  title: string;
  onClick: () => Promise<void>;
};

function NotebookBranch({
  notebooks,
  ancestors,
  order,
  setOrder,
  collapse,
  openSharedNotebook
}: {
  notebooks: SidebarNotebook[];
  ancestors: string[];
  order: string[];
  setOrder: (order: string[]) => void;
  collapse: () => void;
  openSharedNotebook?: (id: string) => void;
}) {
  const sorted = orderSidebarItems(
    notebooks.filter(({ id }) => !ancestors.includes(id)),
    order
  );
  const ids = sorted.map(({ id }) => id);
  return (
    <>
      {sorted.map((notebook, index) => {
        const moves: MoveAction[] = [
          { title: "上移", target: ids[index - 1] },
          { title: "下移", target: ids[index + 1] }
        ].flatMap(({ title, target }) =>
          target
            ? [
                {
                  type: "button" as const,
                  key: title,
                  title,
                  onClick: async () => {
                    const newOrder = moveSidebarItem(
                      db.settings.getSideBarOrder("notebooks"),
                      ids,
                      notebook.id,
                      target
                    );
                    try {
                      await db.settings.setSideBarOrder("notebooks", newOrder);
                      setOrder(newOrder);
                    } catch {
                      showToast("error", "无法调整笔记本顺序");
                    }
                  }
                }
              ]
            : []
        );
        return "shareId" in notebook ? (
          <SortableNavigationItem
            key={notebook.id}
            id={notebook.id}
            title={notebook.title}
            icon={SharePeople}
            menuItems={moves}
            onClick={() => openSharedNotebook?.(notebook.shareId)}
          />
        ) : (
          <NotebookRow
            key={notebook.id}
            notebook={notebook}
            ancestors={ancestors}
            order={order}
            setOrder={setOrder}
            collapse={collapse}
            moves={moves}
          />
        );
      })}
    </>
  );
}

function NotebookRow({
  notebook,
  ancestors,
  order,
  setOrder,
  collapse,
  moves
}: {
  notebook: Notebook;
  ancestors: string[];
  order: string[];
  setOrder: (order: string[]) => void;
  collapse: () => void;
  moves: MoveAction[];
}) {
  const [location] = useLocation();
  const [expanded, setExpanded] = useState(false);
  const revision = useNotebookStore((state) => state.notebooks);
  const path = `/notebooks/${notebook.id}`;
  const shared = useSharedNotes((state) => state.notebooks[notebook.id]);
  const children = usePromise(
    () =>
      expanded
        ? db.relations.from(notebook, "notebook").resolve()
        : Promise.resolve([]),
    [notebook.id, expanded, revision]
  );
  const notesRevision = useNoteStore((state) => state.notes);
  const noteCount = usePromise(
    async () => (await db.notebooks.totalNotes(notebook.id))[0],
    [notebook.id, revision, notesRevision]
  );
  const childrenCount = usePromise(
    () => db.relations.from(notebook, "notebook").count(),
    [notebook.id, revision]
  );
  return (
    <>
      <Flex
        sx={{
          alignItems: "center",
          minWidth: 0,
          pl: ancestors.length ? 1 : 0,
          ":hover .notebook-order-menu, :focus-within .notebook-order-menu": {
            opacity: 1
          }
        }}
      >
        <Flex sx={{ flex: 1, flexDirection: "column", minWidth: 0 }}>
          <SortableNavigationItem
            id={notebook.id}
            title={notebook.title}
            icon={shared ? SharePeople : Notebook2}
            selected={location === path}
            menuItems={[...sharingAction(notebook), ...moves]}
            onClick={() => {
              useAppStore.getState().toggleListPane(true);
              navigate(path);
              collapse();
            }}
          />
        </Flex>
        {moves.length > 0 && (
          <Button
            className="notebook-order-menu"
            variant="secondary"
            aria-label={`调整「${notebook.title}」的顺序`}
            aria-haspopup="menu"
            onClick={(event) =>
              Menu.openMenu(moves, {
                forceCustom: true,
                position: { target: event.currentTarget }
              })
            }
            sx={{ opacity: 0, bg: "transparent", p: 1 }}
          >
            <MoreHorizontal size={16} />
          </Button>
        )}
        {noteCount.status === "fulfilled" && (
          <Text as="span" variant="subBody" color="paragraph" sx={{ px: 1 }}>
            {noteCount.value}
          </Text>
        )}
        {childrenCount.status === "fulfilled" && childrenCount.value > 0 && (
          <Button
            variant="secondary"
            aria-label={expanded ? "收起笔记本" : "展开笔记本"}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            sx={{ bg: "transparent", p: 1 }}
          >
            {expanded ? "⌄" : "›"}
          </Button>
        )}
      </Flex>
      {expanded && children.status === "fulfilled" && (
        <Flex sx={{ flexDirection: "column", pl: 1 }}>
          <NotebookBranch
            notebooks={children.value}
            ancestors={[...ancestors, notebook.id]}
            order={order}
            setOrder={setOrder}
            collapse={collapse}
          />
        </Flex>
      )}
    </>
  );
}
