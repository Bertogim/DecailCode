// ---------------------------------------------------------------------------
// engine.js — the router: ONE engine that decides WHO answers.
//
// The backend is built with an engine (src/backend/index.js) and never asks
// again. So the default engine is this one: on every turn it looks at the state
// and routes:
//
//   provider 'decail' (or no key)   → the simulated engine (src/ai/fake.js)
//   provider 'nvidia' + a key      → the real one, over the network
//
// That way /connect does not need to touch the daemon that owns the turns: it
// only changes store.provider / store.model (which DO travel to it) and the
// router of the next turn picks the real one up. A real harness plugged in by
// hand (`new Backend({ engine })`) keeps working exactly as before.
// ---------------------------------------------------------------------------

import { runTurn as fakeRunTurn } from './fake.js'
import { apiKeyOf, providerById, streamChat, esModeloVision, modoPiensa } from './providers.js'
import { reasonPart } from '../state/chat.js'

/** Local provider: no key, no network: the simulated engine */
export const LOCAL_PROVIDER = 'decail'

/**
 * Abort token of a turn. Besides `aborted` (what the backend looks at) it
 * carries the AbortController that cuts the HTTP request in flight: esc does
 * not wait for the next chunk to notice.
 */
export class Token {
  constructor() {
    this.aborted = false
    this.ctrl = new AbortController()
  }
  abort() {
    this.aborted = true
    try {
      this.ctrl.abort()
    } catch {
      /* already aborted */
    }
  }
}

/**
 * The history of a chat as messages for the API (tools are not sent yet).
 * A user message with pasted images travels with them: the text plus a part
 * image_url per image, as the API of the vision models expects. If the model
 * in use does NOT see, the images are left out and it is said so (once), so
 * nothing is sent that the model cannot read.
 * @param {boolean} vision does the model in use accept images?
 */
function messagesOf(chat, vision = true) {
  const out = []
  for (const m of chat.messages) {
    const text = (m.parts || [])
      // a notice of the frontend (api:false) is for the user, not context
      .filter((p) => p.type === 'text' || (p.type === 'system' && p.api !== false))
      .map((p) => p.text || '')
      .join('\n')
      .trim()
    const imgs = Array.isArray(m.imgs) ? m.imgs : []
    if (!text && !imgs.length) continue
    const role = m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user'
    if (!imgs.length) {
      out.push({ role, content: text })
      continue
    }
    // con imágenes: el texto y una parte por imagen. Si el modelo NO ve, los
    // marcadores se limpian del texto y no se manda nada que no pueda leer: ni
    // la imagen ni una nota pidiendo perdón (que es lo que hacía el modelo
    // contestar "no puedo ver imágenes")
    if (!vision && imgs.length) {
      out.push({ role, content: text.replace(/\s*\[Image \d+\]/g, '').trim() })
      continue
    }
    const Partes = []
    if (text) Partes.push({ type: 'text', text })
    if (vision) {
      for (const img of imgs) Partes.push({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.data}` } })
    }
    out.push({ role, content: Partes.length ? Partes : text })
  }
  return out
}

/**
 * A real turn over the network: the answer streams into a text part of the
 * chat, chunk by chunk, exactly as the simulated engine does.
 *
 * An error (the API down, a dead key, the network) is NOT written in the chat:
 * it is THROWN so that the backend retries the turn on its own and, when it
 * gives up, says it with a toast. If the request failed at the door, the empty
 * answer message is dropped: a failed turn leaves the history as it was.
 */
async function providerTurn(chat, userText, ctx, token, { provider, key, model, imgs = [], think = 'none' }) {
  const name = `${provider}/${model}`
  ctx.setStatus(imgs.length ? `asking ${name} with an image…` : `asking ${name}…`, 'run')
  // the message goes in NOW, where the turn starts: it has to keep its place
  // in the history (if it waited for the first chunk, what is queued while
  // the API answers would land before the answer itself)
  const msg = chat.assistant('')
  const part = msg.parts[0]
  // a model that THINKS sends its reasoning apart: it goes in its own part,
  // dimmed, before the answer (only if it actually sends it). The part knows
  // how long it thought (ms), which is what the indicator shows at the end
  let razona = null
  let t0 = 0
  const cierraRazon = () => {
    if (razona && !razona.ms) razona.ms = Date.now() - t0
  }
  try {
    // the provider ALSO says how many tokens the request carried: the real
    // number (the footer used to show an estimate)
    const { usage } = await streamChat({
      provider,
      key,
      model,
      think,
      messages: messagesOf(chat, esModeloVision(model)),
      signal: token.ctrl.signal,
      onReasoning: (piece) => {
        if (!razona) {
          razona = reasonPart()
          msg.parts.splice(0, 0, razona) // el pensamiento va ANTES de la respuesta
          t0 = Date.now()
        }
        razona.text += piece
        ctx.emit()
      },
      onChunk: (piece) => {
        cierraRazon() // llegó la respuesta: el pensamiento acabó
        part.text += piece
        ctx.emit()
      },
    })
    cierraRazon() // o acabó el turno sin respuesta
    if (usage) ctx.setUsage(usage)
    if (!part.text && !token.aborted) part.text = '*(the model returned nothing)*'
    if (token.aborted) part.text += '\n\n*(interrupted)*'
    ctx.setStatus('ready', 'ok')
  } catch (err) {
    // interrupted by hand: it is NOT an error (nothing is retried nor reported)
    if (token.aborted) {
      part.text += '\n\n*(interrupted)*'
      return
    }
    // a request that failed at the door says nothing: the empty answer does
    // not stay in the history
    if (!part.text && !razona) chat.drop(msg)
    // a real error goes up, saying WHICH model failed: the backend retries it
    // on its own and, when it gives up, it says it with a toast (never a
    // message in the chat)
    throw new Error(`${name}: ${err.message}`)
  } finally {
    ctx.emit()
  }
}

/**
 * The router engine.
 * @param {object}   opts
 * @param {()=>object} [opts.getStore] where the provider/model live (the
 *   backend's store: the daemon reads the same one the frontends write)
 */
export function routerEngine({ getStore } = {}) {
  return {
    Token,
    async runTurn(chat, userText, ctx, token, imgs = []) {
      const st = getStore ? getStore() : null
      const provider = providerById(st?.provider)
      const key = provider && provider.ready ? apiKeyOf(provider.id) : null
      if (provider && key && provider.id !== LOCAL_PROVIDER) {
        return providerTurn(chat, userText, ctx, token, {
          provider: provider.id,
          key,
          model: st?.model,
          imgs,
          // cuánto piensa: solo si el modelo piensa (si no, nada)
          think: modoPiensa(st?.model) ? st?.think || 'none' : 'none',
        })
      }
      // no real one connected: the simulated engine answers, as always
      return fakeRunTurn(chat, userText, ctx, token, imgs)
    },
  }
}

export default routerEngine