import { describe, it, expect } from 'vitest'
import * as connectors from '@ap/connectors'

describe('code that nothing ran is gone', () => {
  it('@ap/connectors offers no dispatcher, email channel or WhatsApp channel', () => {
    for (const name of ['ReviewDispatcher', 'EmailChannel', 'WhatsAppChannel', 'handleWhatsAppWebhook', 'verifyWhatsAppSignature', 'handleSlackInteraction']) expect(Object.keys(connectors), name).not.toContain(name)
    expect(Object.keys(connectors)).toContain('whatsappDriver')
  })
})
