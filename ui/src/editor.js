/**
 * editor.js — CodeMirror 6 wrapper for FDE Workbench v1.3
 * Features:
 *  - Auto language detection (JS/TS/JSX/TSX, Vue, HTML/WXML, CSS/SCSS/WXSS, JSON, Python, Markdown)
 *  - Auto Light / Dark theme switching via Compartment
 *  - Read-only protection for truncated large files
 *  - Ctrl+S save keymap, Ctrl+F native search/replace, code folding, bracket matching, undo/redo
 *  - Real-time selection coordinates callback for Cursor-style floating "Add to Chat" popover
 */
import { basicSetup } from "codemirror";
import { EditorState, Compartment } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { javascript } from "@codemirror/lang-javascript";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { json } from "@codemirror/lang-json";
import { python } from "@codemirror/lang-python";
import { vue } from "@codemirror/lang-vue";
import { markdown } from "@codemirror/lang-markdown";
import { oneDark } from "@codemirror/theme-one-dark";

const lightTheme = EditorView.theme(
  {
    "&": {
      backgroundColor: "var(--bg-0)",
      color: "var(--fg-0)",
      height: "100%",
      fontSize: "12.5px",
      fontFamily: "var(--mono)"
    },
    ".cm-scroller": { overflow: "auto", fontFamily: "var(--mono)" },
    ".cm-gutters": {
      backgroundColor: "var(--bg-1)",
      color: "var(--fg-2)",
      borderRight: "1px solid var(--bd-1)"
    },
    ".cm-activeLineGutter": { backgroundColor: "var(--bg-2)" },
    ".cm-activeLine": { backgroundColor: "rgba(9, 105, 218, 0.05)" }
  },
  { dark: false }
);

const darkBaseTheme = EditorView.theme(
  {
    "&": {
      height: "100%",
      fontSize: "12.5px",
      fontFamily: "var(--mono)"
    },
    ".cm-scroller": { overflow: "auto", fontFamily: "var(--mono)" }
  },
  { dark: true }
);

function languageExtension(filename = "") {
  const ext = filename.includes(".") ? filename.split(".").pop().toLowerCase() : "";
  switch (ext) {
    case "js":
    case "mjs":
    case "cjs":
      return javascript();
    case "jsx":
      return javascript({ jsx: true });
    case "ts":
    case "mts":
    case "cts":
      return javascript({ typescript: true });
    case "tsx":
      return javascript({ jsx: true, typescript: true });
    case "vue":
      return vue();
    case "html":
    case "htm":
    case "wxml":
    case "xml":
    case "svg":
      return html();
    case "css":
    case "scss":
    case "less":
    case "wxss":
      return css();
    case "json":
    case "jsonc":
      return json();
    case "py":
    case "pyi":
      return python();
    case "md":
    case "markdown":
      return markdown();
    default:
      return [];
  }
}

export function createCodeEditor({
  parent,
  docText,
  filename,
  readOnly = false,
  isDark = false,
  onDocChange,
  onSave,
  onSelectionChange,
  onScroll
}) {
  const themeCompartment = new Compartment();
  const readOnlyCompartment = new Compartment();

  const emitSelection = (view) => {
    const main = view.state.selection.main;
    if (main.empty) {
      onSelectionChange?.(null);
      return;
    }
    const text = view.state.sliceDoc(main.from, main.to);
    if (!text.trim()) {
      onSelectionChange?.(null);
      return;
    }
    const startLine = view.state.doc.lineAt(main.from).number;
    const endLine = view.state.doc.lineAt(main.to).number;
    const coords = view.coordsAtPos(main.from) || view.coordsAtPos(main.to);
    if (!coords) return;
    onSelectionChange?.({
      startLine,
      endLine,
      text,
      rect: { top: coords.top, bottom: coords.bottom, left: coords.left, right: coords.right }
    });
  };

  const state = EditorState.create({
    doc: docText,
    extensions: [
      basicSetup,
      languageExtension(filename),
      themeCompartment.of(isDark ? [oneDark, darkBaseTheme] : [lightTheme]),
      readOnlyCompartment.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
      keymap.of([
        {
          key: "Mod-s",
          run: () => {
            onSave?.();
            return true;
          }
        }
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          onDocChange?.(update.state.doc.toString());
        }
        if (update.selectionSet || update.geometryChanged) {
          emitSelection(update.view);
        }
      })
    ]
  });

  const view = new EditorView({ state, parent });

  const scroller = view.scrollDOM;
  const scrollHandler = () => {
    onScroll?.(scroller.scrollTop);
    if (!view.state.selection.main.empty) emitSelection(view);
  };
  scroller.addEventListener("scroll", scrollHandler, { passive: true });

  return {
    view,
    setTheme(dark) {
      view.dispatch({
        effects: themeCompartment.reconfigure(dark ? [oneDark, darkBaseTheme] : [lightTheme])
      });
    },
    setReadOnly(ro) {
      view.dispatch({
        effects: readOnlyCompartment.reconfigure([EditorState.readOnly.of(ro), EditorView.editable.of(!ro)])
      });
    },
    setContent(nextText) {
      const cur = view.state.doc.toString();
      if (cur === nextText) return;
      view.dispatch({
        changes: { from: 0, to: cur.length, insert: nextText }
      });
    },
    scrollToLine(lineNo) {
      if (!lineNo || lineNo < 1) return;
      const clamped = Math.min(lineNo, view.state.doc.lines);
      const line = view.state.doc.line(clamped);
      view.dispatch({
        selection: { anchor: line.from },
        effects: EditorView.scrollIntoView(line.from, { y: "center" })
      });
    },
    setScrollTop(top) {
      if (typeof top === "number" && top > 0) scroller.scrollTop = top;
    },
    destroy() {
      scroller.removeEventListener("scroll", scrollHandler);
      view.destroy();
    }
  };
}
