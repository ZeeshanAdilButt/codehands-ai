import type { ReactNode, SVGProps } from 'react'

/**
 * One small inline icon set, drawn on a 24 by 24 grid with a 1.75 stroke, so every icon in the console looks like it
 * belongs with the others and no icon library is shipped. Use `<Icon name="play" />`. Icons are decorative by default
 * (`aria-hidden`); pass `label` when an icon stands alone.
 */
const c = (x: number, y: number, r: number) => <circle cx={x} cy={y} r={r} />
const p = (d: string) => <path d={d} />

export const ICON_SET = {
  home: p('M3 10.5L12 3l9 7.5V20a1 1 0 01-1 1h-5v-6H9v6H4a1 1 0 01-1-1z'),
  folder: p('M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z'),
  sparkles: <><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" /><path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z" /></>,
  layout: p('M4 4h16v6H4zM4 14h7v6H4zM15 14h5v6h-5z'),
  workflow: <>{p('M6 3v12M18 9a9 9 0 01-9 9')}{c(6, 18, 3)}{c(18, 6, 3)}</>,
  play: p('M7 4.5v15l12-7.5z'),
  stop: p('M6 6h12v12H6z'),
  mic: p('M12 3a3 3 0 00-3 3v6a3 3 0 006 0V6a3 3 0 00-3-3zM5 11a7 7 0 0014 0M12 18v3'),
  inbox: p('M22 12h-6l-2 3h-4l-2-3H2M5.5 5h13L22 12v6a2 2 0 01-2 2H4a2 2 0 01-2-2v-6z'),
  flask: p('M9 3h6M10 3v6L4.5 19a1.5 1.5 0 001.3 2.2h12.4a1.5 1.5 0 001.3-2.2L14 9V3M7.5 15h9'),
  rocket: p('M5 15c-1.5 1-2 4-2 6 2 0 5-.5 6-2M12 15l-3-3a22 22 0 012-4 12 12 0 019-5c0 3-1.5 8-5 11a22 22 0 01-3 1zM15 9h.01'),
  clock: <>{c(12, 12, 9)}{p('M12 7v5l3 2')}</>,
  bell: p('M6 8a6 6 0 0112 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.9 1.9 0 003.4 0'),
  coins: <>{c(12, 12, 9)}{p('M12 7v10M15 9.5c0-1-1.3-1.7-3-1.7s-3 .8-3 2 1.3 1.7 3 2 3 .9 3 2-1.3 2-3 2-3-.7-3-1.7')}</>,
  gauge: p('M4 18a9 9 0 1116 0M12 14l4-4'),
  plug: p('M9 2v6M15 2v6M6 8h12v3a6 6 0 01-12 0zM12 17v5'),
  cpu: <><rect x="6" y="6" width="12" height="12" rx="2" />{p('M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4')}<rect x="10" y="10" width="4" height="4" /></>,
  database: p('M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3zM4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6'),
  server: <><rect x="3" y="4" width="18" height="7" rx="2" /><rect x="3" y="13" width="18" height="7" rx="2" />{p('M7 7.5h.01M7 16.5h.01')}</>,
  users: <>{c(9, 8, 3.5)}{p('M2.5 20a6.5 6.5 0 0113 0')}{c(17, 9.5, 2.5)}{p('M17 14.5a5 5 0 014.5 5')}</>,
  user: <>{c(12, 8, 4)}{p('M4 21a8 8 0 0116 0')}</>,
  settings: <>{p('M4 7h10M18 7h2M4 17h2M10 17h10')}{c(16, 7, 2)}{c(8, 17, 2)}</>,
  search: <>{c(11, 11, 6.5)}{p('M20 20l-4-4')}</>,
  plus: p('M12 5v14M5 12h14'),
  minus: p('M5 12h14'),
  chevronDown: p('M6 9l6 6 6-6'),
  chevronUp: p('M6 15l6-6 6 6'),
  chevronRight: p('M9 6l6 6-6 6'),
  chevronLeft: p('M15 6l-6 6 6 6'),
  chevronsUpDown: p('M8 9l4-4 4 4M8 15l4 4 4-4'),
  x: p('M6 6l12 12M18 6L6 18'),
  check: p('M5 12.5l4.5 4.5L19 7.5'),
  alertTriangle: p('M12 3.5L22 20H2zM12 10v4.5M12 17.5h.01'),
  alertCircle: <>{c(12, 12, 9)}{p('M12 7.5v5M12 16h.01')}</>,
  info: <>{c(12, 12, 9)}{p('M12 11v5.5M12 7.5h.01')}</>,
  checkCircle: <>{c(12, 12, 9)}{p('M8 12.5l3 3 5-6')}</>,
  xCircle: <>{c(12, 12, 9)}{p('M9 9l6 6M15 9l-6 6')}</>,
  help: <>{c(12, 12, 9)}{p('M9.5 9.5a2.5 2.5 0 113.5 2.3c-.7.3-1 .8-1 1.7M12 16.5h.01')}</>,
  copy: <><rect x="9" y="9" width="11" height="11" rx="2" />{p('M5 15V6a2 2 0 012-2h9')}</>,
  trash: p('M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3'),
  undo: p('M9 14L4 9l5-5M4 9h10a6 6 0 010 12h-3'),
  redo: p('M15 14l5-5-5-5M20 9H10a6 6 0 000 12h3'),
  fit: p('M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5'),
  expand: p('M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7'),
  shrink: p('M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7'),
  tidy: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>,
  sun: <>{c(12, 12, 4)}{p('M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4')}</>,
  moon: p('M21 13A9 9 0 1111 3a7 7 0 0010 10z'),
  monitor: <><rect x="3" y="4" width="18" height="12" rx="2" />{p('M8 20h8M12 16v4')}</>,
  menu: p('M4 6h16M4 12h16M4 18h16'),
  more: <>{c(5, 12, 1.2)}{c(12, 12, 1.2)}{c(19, 12, 1.2)}</>,
  external: p('M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V7a1 1 0 011-1h5'),
  arrowRight: p('M5 12h14M13 6l6 6-6 6'),
  arrowUp: p('M12 19V5M6 11l6-6 6 6'),
  key: <>{c(8, 15, 4)}{p('M11 12l9-9M16 7l3 3M14 9l2 2')}</>,
  gitCommit: <>{c(12, 12, 3)}{p('M3 12h6M15 12h6')}</>,
  gitBranch: <>{p('M6 3v12M18 9a9 9 0 01-9 9')}{c(6, 18, 3)}{c(18, 6, 3)}</>,
  refresh: p('M20 11a8 8 0 00-14-4M4 4v4h4M4 13a8 8 0 0014 4M20 20v-4h-4'),
  command: p('M9 6a3 3 0 10-3 3h12a3 3 0 10-3-3v12a3 3 0 103-3H6a3 3 0 103 3z'),
  keyboard: <><rect x="2" y="6" width="20" height="12" rx="2" />{p('M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10')}</>,
  send: p('M21 3L10 14M21 3l-7 18-4-8-8-4z'),
  skip: p('M5 5l10 7-10 7zM19 5v14'),
  file: p('M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8zM14 3v5h5'),
  code: p('M8 8l-4 4 4 4M16 8l4 4-4 4M13.5 6l-3 12'),
  lock: <><rect x="5" y="11" width="14" height="10" rx="2" />{p('M8 11V8a4 4 0 018 0v3')}</>,
  unlock: <><rect x="5" y="11" width="14" height="10" rx="2" />{p('M8 11V8a4 4 0 017.6-1.7')}</>,
  eye: <>{p('M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z')}{c(12, 12, 3)}</>,
  pencil: p('M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4'),
  panelLeft: <><rect x="3" y="4" width="18" height="16" rx="2" />{p('M9 4v16')}</>,
  logout: p('M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9'),
  magnet: p('M6 15a6 6 0 0012 0V3h-4v12a2 2 0 01-4 0V3H6zM6 8h4M14 8h4'),
  alignLeft: p('M4 3v18M8 7h12M8 14h8'),
  alignTop: p('M3 4h18M7 8v12M14 8v8'),
  alignCenter: p('M12 3v18M5 7h14M8 14h8'),
  list: p('M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01'),
  github: p('M9 19c-4.3 1.4-4.3-2.5-6-3m12 5v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 00-1.3-3.2 4.2 4.2 0 00-.1-3.2s-1.1-.3-3.5 1.3a12.3 12.3 0 00-6.2 0C6.5 2.8 5.4 3.1 5.4 3.1a4.2 4.2 0 00-.1 3.2A4.6 4.6 0 004 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V21'),
  terminal: p('M4 17l6-5-6-5M12 19h8'),
  bolt: p('M13 3L5 14h6l-1 7 8-11h-6z'),
  star: p('M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z'),
  filter: p('M4 5h16l-6 8v6l-4-2v-4z'),
  sortAsc: p('M12 19V5M6 11l6-6 6 6'),
  sortDesc: p('M12 5v14M6 13l6 6 6-6'),
} satisfies Record<string, ReactNode>

export type IconName = keyof typeof ICON_SET

export function Icon({ name, size = 16, label, ...rest }: { name: IconName; size?: number; label?: string } & Omit<SVGProps<SVGSVGElement>, 'name'>) {
  return (
    <svg
      className="ico" viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round"
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true, focusable: false })} {...rest}
    >
      {ICON_SET[name]}
    </svg>
  )
}
