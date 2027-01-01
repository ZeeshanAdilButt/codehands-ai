import { capture, startAnalytics } from './analytics.ts'

const usage = startAnalytics('site')
if (usage) {
  const button = document.createElement('button')
  button.className = 'usage-settings'
  button.textContent = 'Analytics choices'
  button.onclick = usage.show
  document.querySelector('footer nav')?.append(button)
}

document.addEventListener('click', e => {
  if (!(e.target instanceof Element)) return
  const el = e.target.closest('a, button')
  if (!el) return
  if (el.matches('#jobs .job')) capture('example_selected')
  if (el.matches('#runout .go, #cases button')) capture('demo_started')
  // Replay and decision buttons are replaced during the click handler.
  if (el.matches('.again')) capture('demo_replayed')
  if (el.matches('.dc-yes') && document.querySelector('#demo[data-state="approved"]')) capture('demo_approved')
  if (el.matches('.dc-no') && document.querySelector('#demo[data-state="rejected"]')) capture('demo_rejected')
  if (el instanceof HTMLAnchorElement) {
    if (el.origin === 'https://app.codehandsai.com') capture('browser_app_clicked')
    if (el.hostname === 'github.com' && el.pathname.endsWith('/CodeHandsAI-win-x64.zip')) capture('windows_download_clicked')
  }
})
