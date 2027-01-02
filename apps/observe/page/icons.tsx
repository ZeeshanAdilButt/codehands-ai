const PATHS = {
  traces: 'M3 16l4-6 4 4 4-8 3 5h3', inbox: 'M3 13l3-8h12l3 8v6H3v-6h5l1.5 3h5L16 13h5', plug: 'M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0V8zM12 17v4',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l5 5', close: 'M5 5l14 14M19 5L5 19', flag: 'M5 21V4h13l-3 4.5L18 13H5', upload: 'M12 16V4M7 9l5-5 5 5M4 16v4h16v-4',
  flask: 'M9 3h6M10 3v6L4.5 19a1.5 1.5 0 0 0 1.4 2h12.2a1.5 1.5 0 0 0 1.4-2L14 9V3M7.5 15h9', plus: 'M12 5v14M5 12h14', copy: 'M9 9h11v11H9zM5 15H4V4h11v1', down: 'M6 9l6 6 6-6', right: 'M9 6l6 6-6 6',
} as const
export type IconName = keyof typeof PATHS
export const Icon = ({ name, size = 18 }: { name: IconName; size?: number }) => (
  <svg className="ico" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={PATHS[name]} /></svg>
)
