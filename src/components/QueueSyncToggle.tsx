import { IconCloud, IconCloudOff } from './Icons'
import { useLongPress } from '../lib/use-long-press'
import { isDirectMode } from '../lib/connection-mode'
import { setQueueSyncEnabled } from '../lib/queue-sync'
import { useAuthStore } from '../stores/auth'
import { usePrefsStore } from '../stores/prefs'
import { useToastStore } from '../stores/toast'

/** Cloud / local queue sync control — tap toggles, hold explains. */
export function QueueSyncToggle({
  className = 'icon-btn',
  size = 18,
}: {
  className?: string
  size?: number
}) {
  const signedIn = useAuthStore((s) => Boolean(s.user))
  const queueSyncEnabled = usePrefsStore((s) => s.queueSyncEnabled)
  const toast = useToastStore((s) => s.show)
  const press = useLongPress<null>(() => {
    toast('Sync queue to server', 2200)
  })

  if (!signedIn || isDirectMode()) return null

  return (
    <button
      type="button"
      className={`${className}${queueSyncEnabled ? ' active' : ''}`}
      title={queueSyncEnabled ? 'Sync queue to server' : 'Queue is local only'}
      aria-label={
        queueSyncEnabled
          ? 'Sync queue to server (on)'
          : 'Sync queue to server (off)'
      }
      aria-pressed={queueSyncEnabled}
      {...press(null)}
      onClick={() => {
        const next = !queueSyncEnabled
        void setQueueSyncEnabled(next)
        toast(
          next
            ? 'Queue sync on — shared across devices'
            : 'Queue sync off — this device only',
        )
      }}
    >
      {queueSyncEnabled ? <IconCloud size={size} /> : <IconCloudOff size={size} />}
    </button>
  )
}
