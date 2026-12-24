import qrcode from 'qrcode-generator'

/** The quiet zone a scanner needs around the code, in squares. */
const MARGIN = 4

/** A QR code as one SVG path of dark squares, drawn here in the browser: the text is never sent anywhere. */
export function qrPath(text: string): { size: number; path: string } {
  const code = qrcode(0, 'M')
  code.addData(text)
  code.make()
  const n = code.getModuleCount()
  let path = ''
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (code.isDark(y, x)) path += `M${x + MARGIN} ${y + MARGIN}h1v1h-1z`
  return { size: n + 2 * MARGIN, path }
}
