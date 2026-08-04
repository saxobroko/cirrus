import { useEffect, useState } from 'react'
import { IconPlus, IconX } from './Icons'

/** BeforeInstallPromptEvent is Chromium-only */
interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

function isIos(): boolean {
  if (typeof navigator === 'undefined') return false
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  )
}

function isStandalone(): boolean {
  if (typeof window === 'undefined') return false
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    // iOS Safari
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone)
  )
}

const DISMISS_KEY = 'cirrus-install-dismissed'

/**
 * Helps users install Cirrus as a home-screen app (PWA).
 * - Android/Chrome: native install prompt
 * - iOS Safari: instructions (Share → Add to Home Screen)
 */
export function InstallPrompt() {
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(null)
  const [showIos, setShowIos] = useState(false)
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    if (isStandalone()) return
    if (localStorage.getItem(DISMISS_KEY) === '1') return

    const onBip = (e: Event) => {
      e.preventDefault()
      setDeferred(e as BeforeInstallPromptEvent)
      setVisible(true)
    }
    window.addEventListener('beforeinstallprompt', onBip)

    // iOS: show tip after a short delay
    if (isIos()) {
      const t = window.setTimeout(() => {
        setShowIos(true)
        setVisible(true)
      }, 2500)
      return () => {
        window.removeEventListener('beforeinstallprompt', onBip)
        window.clearTimeout(t)
      }
    }

    return () => window.removeEventListener('beforeinstallprompt', onBip)
  }, [])

  if (!visible || isStandalone()) return null

  const dismiss = () => {
    setVisible(false)
    localStorage.setItem(DISMISS_KEY, '1')
  }

  const install = async () => {
    if (!deferred) return
    await deferred.prompt()
    await deferred.userChoice
    setDeferred(null)
    dismiss()
  }

  return (
    <div className="install-banner" role="dialog" aria-label="Install Cirrus">
      <div className="install-banner-icon">
        <IconPlus size={18} />
      </div>
      <div className="install-banner-body">
        {showIos && !deferred ? (
          <>
            <strong>Add Cirrus to your Home Screen</strong>
            <span>
              Tap <span className="install-share">Share</span> then{' '}
              <strong>Add to Home Screen</strong> for a full-screen app experience.
            </span>
          </>
        ) : (
          <>
            <strong>Install Cirrus</strong>
            <span>Use it like an app — full screen, home screen icon, works offline for the UI.</span>
          </>
        )}
      </div>
      <div className="install-banner-actions">
        {deferred && (
          <button type="button" className="btn btn-primary btn-sm" onClick={install}>
            Install
          </button>
        )}
        <button type="button" className="icon-btn" onClick={dismiss} title="Dismiss">
          <IconX size={16} />
        </button>
      </div>
    </div>
  )
}
