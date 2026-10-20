/**
 * Bridge to OnDeviceAIPlugin — Apple Intelligence → smart-playlist rules.
 * Free / on-device; requires iOS 26+ with Apple Intelligence enabled.
 */
import { Capacitor, registerPlugin } from '@capacitor/core'
import type { SmartRules } from '../api/navidrome'
import { validateAiSmartRules } from './smart-rules'

export type OnDeviceAiStatus = 'ready' | 'unavailable' | 'preparing'

export type OnDeviceAiAvailability = {
  status: OnDeviceAiStatus
  reason: string
}

type NativePlugin = {
  availability: () => Promise<OnDeviceAiAvailability>
  generateSmartPlaylist: (opts: { prompt: string }) => Promise<{
    name: string
    comment?: string
    rulesJson: string
  }>
}

const Native = registerPlugin<NativePlugin>('OnDeviceAI')

export function onDeviceAiSupported(): boolean {
  try {
    return Capacitor.getPlatform() === 'ios' && Capacitor.isPluginAvailable('OnDeviceAI')
  } catch {
    return false
  }
}

export async function getOnDeviceAiAvailability(): Promise<OnDeviceAiAvailability> {
  if (!onDeviceAiSupported()) {
    return {
      status: 'unavailable',
      reason: 'Describe needs the iOS app with Apple Intelligence',
    }
  }
  try {
    const r = await Native.availability()
    return {
      status: (r.status as OnDeviceAiStatus) || 'unavailable',
      reason: r.reason || '',
    }
  } catch (err) {
    return {
      status: 'unavailable',
      reason: err instanceof Error ? err.message : String(err),
    }
  }
}

export type GeneratedSmartPlaylist = {
  name: string
  comment: string
  rules: SmartRules
}

export async function generateSmartPlaylistFromPrompt(
  prompt: string,
): Promise<GeneratedSmartPlaylist> {
  const trimmed = prompt.trim()
  if (!trimmed) throw new Error('Describe the playlist first')
  if (!onDeviceAiSupported()) {
    throw new Error('Describe needs the iOS app with Apple Intelligence')
  }
  const raw = await Native.generateSmartPlaylist({ prompt: trimmed })
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.rulesJson || '{}')
  } catch {
    throw new Error('Apple Intelligence returned invalid rules — try again')
  }
  const rules = validateAiSmartRules(parsed)
  const name = (raw.name || '').trim() || 'Smart playlist'
  return {
    name,
    comment: (raw.comment || '').trim(),
    rules,
  }
}
