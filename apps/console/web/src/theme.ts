export type Theme = 'light' | 'dark' | 'auto'

export function getTheme(): Theme {
  try {
    const t = localStorage.getItem('jiffy-theme')
    return t === 'light' || t === 'dark' ? t : 'auto'
  } catch {
    return 'auto'
  }
}

export function showTheme(theme: Theme): void {
  const r = document.documentElement
  if (theme === 'auto') r.removeAttribute('data-theme')
  else r.setAttribute('data-theme', theme)
}
