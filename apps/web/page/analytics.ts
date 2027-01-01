/// <reference types="vite/client" />
import { configured, ingestion } from '../csp.ts'
import './analytics.css'

const token = import.meta.env.VITE_PUBLIC_POSTHOG_TOKEN
const google = import.meta.env.VITE_PUBLIC_GTM_ID === 'GTM-WB3DC84X'
const preference = 'codehands-usage-analytics-v2'
const actions = [
  '$pageview', '$pageleave', 'demo_started', 'demo_replayed',
  'demo_approved', 'demo_rejected', 'example_selected', 'browser_app_clicked',
  'windows_download_clicked', 'sample_clicked', 'workflow_test_started', 'review_answered',
  'knowledge_base_created', 'knowledge_document_added', 'knowledge_searched',
] as const
type Action = typeof actions[number]
type Surface = 'site' | 'browser'
const screens = new Set(['workflow', 'workflows', 'review', 'knowledge', 'ask', 'runs', 'settings', 'blueprints', 'data', 'tests'])
let client: Promise<typeof import('posthog-js/dist/module.no-external').default> | undefined

function choice() {
  try { return localStorage.getItem(preference) } catch { return 'no' }
}
const allowed = () => choice() === 'yes'

function page(surface: Surface) {
  const name = location.hash.split(/[/?]/)[1]
  return surface === 'site' || !name ? '/' : screens.has(name) ? '/' + name : '/other'
}

// Allow only known referring sites. Never copy a private hostname, query, fragment or route ID.
function source() {
  try {
    const host = new URL(document.referrer).hostname.replace(/^www\./, '')
    if (['codehandsai.com', 'app.codehandsai.com', 'github.com', 'google.com', 'linkedin.com',
      'instagram.com', 'x.com', 't.co', 'facebook.com', 'youtube.com', 'tiktok.com'].includes(host)) return host
    return 'other'
  } catch { return '$direct' }
}

async function connect(surface: Surface) {
  const { default: posthog } = await import('posthog-js/dist/module.no-external')
  if (!allowed()) throw new Error('Analytics disabled')
  const host = surface === 'site' ? 'codehandsai.com' : 'app.codehandsai.com'
  posthog.init(token, {
    api_host: ingestion, persistence: 'memory', person_profiles: 'never', ip: false,
    autocapture: false, capture_pageview: false, capture_pageleave: true, capture_dead_clicks: false,
    capture_exceptions: false, capture_performance: false, disable_session_recording: true,
    disable_external_dependency_loading: true, advanced_disable_flags: true, disable_surveys: true,
    request_batching: false, disable_compression: true,
    before_send(data) {
      if (!allowed() || !actions.some(a => a === data.event)) return null
      const p = data.properties
      const pathname = page(surface)
      // Reconstruct the envelope. SDK defaults can include raw URLs, campaign parameters and $set.
      return {
        event: data.event, uuid: data.uuid, timestamp: data.timestamp,
        properties: {
          token, surface, distinct_id: p.distinct_id, $session_id: p.$session_id, $window_id: p.$window_id,
          $process_person_profile: false, $geoip_disable: true, $browser: p.$browser, $device_type: p.$device_type,
          $host: host, $pathname: pathname, $current_url: 'https://' + host + pathname, $referring_domain: source(),
        },
      }
    },
  })
  return posthog
}

export function capture(event: Action) {
  if (!client || !allowed()) return
  void client.then(sdk => { if (allowed()) sdk.capture(event) }).catch(() => {})
}

export function startAnalytics(surface: Surface) {
  if (!configured(token)) {
    if (import.meta.env.DEV) console.warn('VITE_PUBLIC_POSTHOG_TOKEN is missing or unconfigured. Optional analytics is disabled.')
    return
  }
  let frame: HTMLIFrameElement | undefined
  function sync() {
    if (!allowed()) {
      frame?.remove()
      frame = undefined
      return
    }
    if (surface === 'browser' && google && !frame) {
      const template = document.querySelector<HTMLTemplateElement>('#usage-frame')
      const el = template?.content.querySelector('iframe')?.cloneNode() as HTMLIFrameElement | undefined
      if (el) {
        frame = el
        el.addEventListener('load', () => {
          // An opaque origin requires "*". No identifiers or app data cross this boundary.
          if (frame === el && allowed()) el.contentWindow?.postMessage('enable-usage', '*')
        }, { once: true })
        document.body.append(el)
      }
    }
    if (client) return
    client = connect(surface)
    capture('$pageview')
  }
  sync()
  if (surface === 'browser') {
    let last = page(surface)
    window.addEventListener('hashchange', () => {
      const next = page(surface)
      if (next !== last) capture('$pageview')
      last = next
    })
    document.addEventListener('click', e => {
      if (e.target instanceof Element && e.target.closest('a[href="#/workflow/order-intake?test=1&stops=1"]')) capture('sample_clicked')
    })
  }
  const dialog = document.createElement('dialog')
  dialog.className = 'usage-choice'
  dialog.setAttribute('aria-label', 'Optional analytics')
  const title = document.createElement('strong')
  title.textContent = 'Help improve Code Hands AI?'
  const info = document.createElement('p')
  const scope = surface === 'site' ? 'page views and demo clicks' : 'screen views and feature usage'
  const providers = surface === 'browser' && google ? 'PostHog US and Google Analytics' : 'PostHog US'
  info.textContent = `Share ${scope} with ${providers}. No recordings or work content. You can change this in ${surface === 'site' ? 'the footer' : 'AI settings'}. `
  const link = document.createElement('a')
  link.href = 'https://codehandsai.com/privacy'
  link.target = '_blank'
  link.rel = 'noreferrer'
  link.textContent = 'Privacy'
  info.append(link)
  dialog.append(title, info)
  for (const value of ['no', 'yes']) {
    const button = document.createElement('button')
    button.textContent = value === 'yes' ? 'Allow' : 'Decline'
    button.onclick = () => {
      try { localStorage.setItem(preference, value) } catch {
        info.textContent = 'Could not save your choice. Check your browser storage settings.'
        return
      }
      sync()
      dialog.close()
    }
    dialog.append(button)
  }
  document.body.append(dialog)
  if (choice() === null) dialog.show()
  window.addEventListener('storage', e => {
    if (e.key !== preference && e.key !== null) return
    sync()
    dialog.close()
  })
  return { show() {
    title.textContent = allowed() ? 'Optional analytics is on' : 'Optional analytics is off'
    if (!dialog.open) dialog.show()
    dialog.querySelector('button')?.focus()
  } }
}

export function successfulPost(path: string) {
  if (/^\/api\/workflows\/[^/]+\/test-run$/.test(path)) capture('workflow_test_started')
  if (/^\/v1\/reviews\/[^/]+\/answer$/.test(path)) capture('review_answered')
  if (path === '/v1/knowledge') capture('knowledge_base_created')
  if (/^\/v1\/knowledge\/[^/]+\/documents$/.test(path)) capture('knowledge_document_added')
  if (/^\/v1\/knowledge\/[^/]+\/search$/.test(path)) capture('knowledge_searched')
}
