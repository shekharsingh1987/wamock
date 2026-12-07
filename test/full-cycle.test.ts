import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { WamockEngine } from '../src/core/engine.js'
import { createServer } from '../src/server.js'
import { verifySignature } from '../src/webhooks/signature.js'
import { inProcessTransport } from '../src/webhooks/transport.js'
import type { FastifyInstance, LightMyRequestResponse } from 'fastify'

/**
 * Spec §13.3 — the acceptance criterion for v1, end to end, with no network:
 *
 *   inbound → app replies → statuses → window expires → free-form text is
 *   refused with 131047 → an approved template gets through.
 *
 * If this test passes, the mock does the thing it exists to do. Everything
 * else is detail.
 */

const EPOCH = 1_750_000_000_000
const HOUR = 60 * 60 * 1000
const SECRET = 'app-secret'
const CUSTOMER = '5215555000001'

let engine: WamockEngine
let app: FastifyInstance
/** What the integration under test would have received. */
let inbox: Array<{ body: string; signature: string | undefined }>

beforeEach(async () => {
  inbox = []
  engine = new WamockEngine({
    appSecret: SECRET,
    mode: 'frozen',
    start: EPOCH,
    transport: async (d) => {
      inbox.push({ body: d.body, signature: d.signature })
    },
  })
  app = createServer(engine)
  await app.ready()
})

afterEach(async () => {
  await app.close()
})

const post = async (url: string, payload: unknown): Promise<LightMyRequestResponse> =>
  app.inject({
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify(payload),
  })

const advance = async (ms: number) => {
  await post('/__mock/time/advance', { ms })
  await engine.settle()
}

/** Parse a delivered webhook the way the integration would. */
const valueOf = (raw: { body: string }) => JSON.parse(raw.body).entry[0].changes[0].value

describe('the full lifecycle, with no network', () => {
  it('walks inbound → reply → statuses → expiry → 131047 → template → OK', async () => {
    const pnid = engine.state.defaultPhoneNumberId
    const waba = engine.state.defaultWabaId

    // 1. A template is submitted and approved ahead of time — the escape hatch
    //    for later, once the window has closed.
    await post(`/v19.0/${waba}/message_templates`, {
      name: 'order_update',
      language: 'es_MX',
      category: 'UTILITY',
      components: [{ type: 'BODY', text: 'Hola {{1}}, tu pedido va en camino.' }],
    })
    await post('/__mock/templates/order_update/es_MX/transition', { to: 'APPROVED' })

    // 2. The customer writes. This is what opens the 24h window.
    await post('/__mock/inbound', { from: CUSTOMER, text: 'hola', name: 'Ana' })
    await advance(0)

    // Select by content, not by index: the approval in step 1 emits its own
    // `message_template_status_update` webhook, and asserting on inbox[0]
    // would silently depend on delivery order.
    const inboundDelivery = inbox.find((raw) => valueOf(raw).messages)!
    expect(verifySignature({ appSecret: SECRET, body: inboundDelivery.body, header: inboundDelivery.signature })).toBe(true)
    expect(valueOf(inboundDelivery).messages[0].from).toBe(CUSTOMER)
    expect(valueOf(inboundDelivery).messages[0].from).not.toContain('+')

    // 3. The app replies with free-form text. Allowed: the window is open.
    inbox.length = 0
    const reply = await post(`/v19.0/${pnid}/messages`, {
      messaging_product: 'whatsapp',
      to: CUSTOMER,
      type: 'text',
      text: { body: 'Gracias Ana, lo reviso.' },
    })
    expect(reply.statusCode).toBe(200)
    const replyWamid = reply.json().messages[0].id

    // 4. Delivery statuses come back, each in a webhook with no `messages` key.
    await advance(60_000)
    const statuses = inbox.map(valueOf).filter((v) => v.statuses)
    expect(statuses.map((v) => v.statuses[0].status)).toEqual(['sent', 'delivered'])
    expect(statuses[0].statuses[0].id).toBe(replyWamid)
    expect(statuses.every((v) => !('messages' in v))).toBe(true)

    // 5. A day goes by. The window closes.
    await advance(25 * HOUR)

    // 6. Free-form text is now refused — permanently, with 131047.
    const refused = await post(`/v19.0/${pnid}/messages`, {
      messaging_product: 'whatsapp',
      to: CUSTOMER,
      type: 'text',
      text: { body: '¿sigues ahí?' },
    })
    expect(refused.statusCode).toBe(400)
    expect(refused.json().error.code).toBe(131047)

    // 7. The approved template gets through, which is the entire point of
    //    templates and the reason 131047 is not worth retrying.
    const templated = await post(`/v19.0/${pnid}/messages`, {
      messaging_product: 'whatsapp',
      to: CUSTOMER,
      type: 'template',
      template: {
        name: 'order_update',
        language: { code: 'es_MX' },
        components: [{ type: 'body', parameters: [{ type: 'text', text: 'Ana' }] }],
      },
    })
    expect(templated.statusCode).toBe(200)
    expect(templated.json().messages[0].id).toMatch(/^wamid\./)
  })

  it('refuses the same template in a language that was never approved', async () => {
    // The per-language trap, end to end: es_MX is live, en_US is not, and
    // nothing about the es_MX approval hints at that.
    const pnid = engine.state.defaultPhoneNumberId
    const waba = engine.state.defaultWabaId

    await post(`/v19.0/${waba}/message_templates`, {
      name: 'order_update',
      language: 'es_MX',
      category: 'UTILITY',
      components: [],
    })
    await post('/__mock/templates/order_update/es_MX/transition', { to: 'APPROVED' })

    const res = await post(`/v19.0/${pnid}/messages`, {
      messaging_product: 'whatsapp',
      to: CUSTOMER,
      type: 'template',
      template: { name: 'order_update', language: { code: 'en_US' }, components: [] },
    })

    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe(132001)
  })

  it('replays identically after a reset', async () => {
    // Determinism is a feature: the same script produces the same wamids, so
    // assertions on ids do not rot between runs.
    const pnid = engine.state.defaultPhoneNumberId

    const run = async () => {
      await post('/__mock/inbound', { from: CUSTOMER, text: 'hola' })
      const res = await post(`/v19.0/${pnid}/messages`, {
        messaging_product: 'whatsapp',
        to: CUSTOMER,
        type: 'text',
        text: { body: 'hi' },
      })
      return res.json<{ messages: Array<{ id: string }> }>().messages[0]!.id
    }

    const first = await run()
    await post('/__mock/reset', {})
    const second = await run()

    expect(second).toBe(first)
  })

  it('walks Flow submit → bot reply → outbound text', async () => {
    const pnid = engine.state.defaultPhoneNumberId
    engine.deliverer.setTransport(inProcessTransport(async (delivery) => {
      const value = delivery.payload.entry[0]!.changes[0]!.value
      const firstMessage =
        'messages' in value && Array.isArray(value['messages']) ? value['messages'][0] : undefined
      if (
        firstMessage !== undefined &&
        firstMessage !== null &&
        typeof firstMessage === 'object' &&
        'interactive' in firstMessage
      ) {
        engine.sendMessage(pnid, {
          messaging_product: 'whatsapp',
          to: CUSTOMER,
          type: 'text',
          text: { body: 'Check-out details recorded.' },
        })
      }
      inbox.push({ body: delivery.body, signature: delivery.signature })
    }))

    const submitted = await post('/__mock/inbound', {
      from: CUSTOMER,
      nfm_reply: {
        response_json:
          '{"flow_token":"attendance_check-out_123","km_travelled":"42","night_halt":"yes"}',
      },
      context_id: 'wamid.FLOW',
    })
    expect(submitted.statusCode).toBe(200)

    expect(engine.state.outbound()).toHaveLength(1)
    expect(engine.state.outbound()[0]).toMatchObject({
      type: 'text',
      payload: { text: { body: 'Check-out details recorded.' } },
    })
  })

  it('accepts both new interactive sends through the real Graph HTTP route', async () => {
    const pnid = engine.state.defaultPhoneNumberId
    await post('/__mock/inbound', { from: CUSTOMER, text: 'hola' })

    const payloads = [
      {
        type: 'location_request_message',
        body: { text: 'Check-in recorded. Please share your current location.' },
        action: { name: 'send_location' },
      },
      {
        type: 'flow',
        body: { text: 'Submit your distance travelled and night halt details.' },
        action: {
          name: 'flow',
          parameters: {
            flow_message_version: '3',
            flow_id: '123456789',
            flow_cta: 'Open form',
            flow_token: 'attendance_check-out_123',
            flow_action: 'navigate',
            flow_action_payload: { screen: 'CHECKOUT', data: { optional: 'initial data' } },
          },
        },
      },
    ]

    const responses: LightMyRequestResponse[] = []
    for (const interactive of payloads) {
      responses.push(await post(`/v19.0/${pnid}/messages`, {
        messaging_product: 'whatsapp',
        to: CUSTOMER,
        type: 'interactive',
        interactive,
      }))
    }

    expect(responses.map((response) => response.statusCode)).toEqual([200, 200])
    const sentIds = responses.map((response) =>
      response.json<{ messages: Array<{ id: string }> }>().messages[0]!.id,
    )
    const messages = await app.inject({ method: 'GET', url: '/__mock/messages' })
    const outbound = messages.json().messages
    expect(outbound.map((message: { id: string }) => message.id)).toEqual(sentIds)
    expect(outbound.map((message: { payload: Record<string, unknown> }) => message.payload['interactive']))
      .toEqual(payloads)

    await advance(1000)
    const statusPayloads = inbox.map(valueOf).filter((value) => value.statuses)
    expect(statusPayloads).toHaveLength(4)
    expect(statusPayloads.map((value) => value.statuses[0].status))
      .toEqual(['sent', 'sent', 'delivered', 'delivered'])
  })
})
