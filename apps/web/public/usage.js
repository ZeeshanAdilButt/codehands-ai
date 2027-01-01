// Opaque sandbox. Never run a tag if somebody opens this URL directly.
if (window.parent !== window && window.origin === 'null') {
  window.addEventListener('message', function start(event) {
    if (event.source !== parent || event.origin !== location.origin || event.data !== 'enable-usage') return
    window.removeEventListener('message', start)
    window.dataLayer = []
    function gtag() { window.dataLayer.push(arguments) }
    gtag('consent', 'default', {
      analytics_storage: 'granted', ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied',
    })
    gtag('set', { page_location: 'https://app.codehandsai.com/', page_referrer: '', allow_google_signals: false })
    window.dataLayer.push({ 'gtm.start': Date.now(), event: 'gtm.js' })
    const tag = document.createElement('script')
    tag.async = true
    tag.src = 'https://www.googletagmanager.com/gtm.js?id=GTM-WB3DC84X'
    document.head.append(tag)
  })
}
