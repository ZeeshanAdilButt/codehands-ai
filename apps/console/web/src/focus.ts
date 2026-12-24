/** Content that goes away takes the focus with it, to the page body: a dialog takes it back, so keys still reach it. */
export function takeFocusBack(dialog: { focus: (o?: FocusOptions) => void }, active: unknown, body: unknown) {
  if (!active || active === body) dialog.focus({ preventScroll: true })
}
