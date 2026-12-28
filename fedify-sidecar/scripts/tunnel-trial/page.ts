import { harmIn, readOwnAi } from '../memoryweb/src/lib/ai/service'
import { warmTunnel } from '../memoryweb/src/lib/tunnel'
Object.assign(window, { warmTunnel, harm: async (key: string, text: string, ms = 15_000) => {
  const from = performance.now()
  const said = await harmIn(readOwnAi({ service: 'openai', key }), text, ms).then(kinds => ({ kinds }), error => ({ error: error.code }))
  return { ...said, ms: Math.round(performance.now() - from) }
} })
