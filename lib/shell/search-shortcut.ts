/** Whether a key press is meant for the top-bar search. Pure: the component reads the page and passes it in. */
export type ShortcutKey = { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean; defaultPrevented: boolean; repeat: boolean }
export type ShortcutContext = {
  /** Tag name of the focused element. */
  tag: string
  /** The focus is in an editor that may use Ctrl-K itself (rich text, code editor, or marked `data-own-ctrl-k`). */
  editor: boolean
  /** A dialog is open: it holds the focus, so the search must not take it. */
  dialogOpen: boolean
  mac: boolean
}

export function isSearchShortcut(e: ShortcutKey, context: ShortcutContext): boolean {
  if (e.defaultPrevented || e.repeat || e.altKey || context.editor || context.dialogOpen) return false
  const typing = context.tag === 'INPUT' || context.tag === 'TEXTAREA' || context.tag === 'SELECT'
  if (e.key === '/') return !e.ctrlKey && !e.metaKey && !typing
  if (e.key.toLowerCase() !== 'k' || e.shiftKey || e.ctrlKey === e.metaKey) return false
  if (context.tag === 'TEXTAREA') return false
  // On a Mac, Ctrl-K in a text field deletes to the end of the line; only Cmd-K is ours there.
  return !(context.mac && e.ctrlKey && typing)
}
