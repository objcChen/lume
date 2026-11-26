import type { FamilyNoteAccess } from "@notesnook/common";
import React, { useState } from "react";
import { ToolButton } from "../../components/tool-button.js";
import type { ToolProps } from "../../types.js";
import { RewritePanel } from "./panel.js";
import { captureSelection, type RewriteSelection } from "./rewrite.js";

export function FamilyRewrite({ editor, icon, title, variant, familyNotes }: ToolProps & {familyNotes?: FamilyNoteAccess}) {
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<RewriteSelection>();
  return (
    <>
      <ToolButton
        id="family-rewrite"
        icon={icon}
        title={title}
        variant={variant}
        onClick={() => {
          setSelection(captureSelection(editor));
          setOpen(true);
        }}
      />
      {open && (
        <RewritePanel
          editor={editor} familyNotes={familyNotes}
          selection={selection}
          onClose={() => {
            setOpen(false);
            setSelection(undefined);
          }}
        />
      )}
    </>
  );
}
