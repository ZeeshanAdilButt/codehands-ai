import { capture, startAnalytics } from './analytics.ts'

const usage = startAnalytics('site')
if (usage) {
  const button = document.createElement('button')
  button.className = 'usage-settings'
  button.textContent = 'Analytics choices'
  button.onclick = usage.show
  document.querySelector('footer p:last-child')?.append(button)
}

document.addEventListener('click', e => {
  if (!(e.target instanceof Element)) return
  const el = e.target.closest('a, button')
  if (!el) return
  if (el.matches('#show[aria-expanded="true"]')) capture('receipt_line_revealed')
  if (el.matches('.guess button[aria-pressed="true"]')) capture('receipt_guess_clicked')
  if (el.matches('#picks button')) capture('example_selected')
  if (el.matches('#reject') && document.querySelector('#status.no')) capture('receipt_rejected')
  if (el instanceof HTMLAnchorElement) {
    if (el.origin === 'https://app.codehandsai.com') capture('browser_app_clicked')
    if (el.hostname === 'github.com' && el.pathname.endsWith('/CodeHandsAI-win-x64.zip')) capture('windows_download_clicked')
  }
})
document.addEventListener('submit', e => {
  if (e.target instanceof Element && e.target.id === 'review' && document.querySelector('#status.ok')) capture('receipt_approved')
})
