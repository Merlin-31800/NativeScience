// GenOffice Docs 0688a850 (Apache-2.0), adapted for the local references ribbon.
import { useState } from "react";
import type { Editor } from "@tiptap/core";
import type { Block } from "@genoffice/docx-engine";
import { authorityAt, placeAuthorities } from "../editor/authorities";
import { authorityLabels } from "./toa-labels";
import { useI18n } from "../i18n/locale";
import { IconIndex, IconRefresh } from "./icons";
import { useModalKeys } from "./modal-keys";

type Props = {
  editor: Editor;
  blocks: Block[];
  enabled: boolean;
  pagesOf?: (positions?: number[]) => number[] | null;
};

function Options({
  onClose,
  onInsert,
}: {
  onClose: () => void;
  onInsert: (instr: string, leader: string) => void;
}) {
  const { t } = useI18n();
  const labels = authorityLabels();
  const [category, setCategory] = useState(0);
  const [passim, setPassim] = useState(true);
  const [leader, setLeader] = useState("dot");
  const keys = useModalKeys(onClose);
  return (
    <div
      className="modal-backdrop"
      ref={keys.ref}
      onKeyDown={keys.onKeyDown}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form
        className="modal gs-form tco-dialog index-tables-dialog"
        onSubmit={(e) => {
          e.preventDefault();
          const instr =
            " TOA \\h" +
            (passim ? " \\p" : "") +
            (category ? ' \\c "' + category + '"' : "") +
            " ";
          onClose();
          onInsert(instr, leader);
        }}
      >
        <h2>{labels.title}</h2>
        <div className="modal-row margin-row">
          <label>
            {labels.category}
            <select
              autoFocus
              data-it="category"
              value={category}
              onChange={(e) => setCategory(+e.target.value)}
            >
              <option value={0}>{labels.all}</option>
              {labels.categories.map((name, i) => (
                <option key={i} value={i + 1}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="modal-row">
          <label>
            <input
              type="checkbox"
              checked={passim}
              onChange={(e) => setPassim(e.target.checked)}
            />
            {labels.passim}
          </label>
        </div>
        <div className="modal-row margin-row">
          <label>
            {labels.leader}
            <select
              data-it="leader"
              value={leader}
              onChange={(e) => setLeader(e.target.value)}
            >
              <option value="none">{t("ribbonNone")}</option>
              <option value="dot">..........</option>
              <option value="hyphen">----------</option>
              <option value="underscore">__________</option>
            </select>
          </label>
        </div>
        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            {t("ribbonCancel")}
          </button>
          <button type="submit" className="primary">
            {t("ribbonOk")}
          </button>
        </div>
      </form>
    </div>
  );
}

export function AuthorityTools({ editor, blocks, enabled, pagesOf }: Props) {
  const [open, setOpen] = useState(false);
  const labels = authorityLabels();
  const { t } = useI18n();
  const execute = (instr: string, leader: string, update = false) => {
    if (!enabled || !editor.isEditable) return;
    const table = authorityAt(editor, blocks);
    const pos = editor.state.selection.from;
    const replace =
      table && (update || (table.from <= pos && pos < table.to))
        ? table
        : undefined;
    if (update && !replace) return window.alert(labels.missing);
    if (replace?.locked) return window.alert(labels.locked);
    if (
      !placeAuthorities(
        editor,
        pagesOf,
        labels.categories,
        labels.title,
        update ? replace!.instr : instr,
        update ? replace!.leader : leader,
        replace,
      )
    )
      window.alert(labels.none);
  };
  return (
    <div className="ribbon-group" data-authorities="">
      <div className="ribbon-group-items">
        <div className="rb-col rb-pair">
          <button
            className="rb-small"
            disabled={!enabled}
            data-tip={labels.insert}
            onClick={() => setOpen(true)}
          >
            <IconIndex size={14} />
            <span>{labels.insert}</span>
          </button>
          <button
            className="rb-small"
            disabled={!enabled}
            data-tip={t("ribbonTocUpdate")}
            onClick={() => execute("", "", true)}
          >
            <IconRefresh size={14} />
            <span>{t("ribbonTocUpdate")}</span>
          </button>
        </div>
      </div>
      <div className="ribbon-group-label">{labels.title}</div>
      {open && <Options onClose={() => setOpen(false)} onInsert={execute} />}
    </div>
  );
}
