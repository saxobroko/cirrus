import type { SVGProps } from 'react'

type IconProps = SVGProps<SVGSVGElement> & { size?: number }

function base({ size = 20, ...props }: IconProps) {
  return {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.75,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    ...props,
  }
}

export function IconHome(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M3 10.5 12 3l9 7.5" />
      <path d="M5 10v10h14V10" />
    </svg>
  )
}

export function IconDisc(p: IconProps) {
  return (
    <svg {...base(p)}>
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="2.5" />
    </svg>
  )
}

export function IconUsers(p: IconProps) {
  return (
    <svg {...base(p)}>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M2.5 19c0-3.5 2.9-5.5 6.5-5.5s6.5 2 6.5 5.5" />
      <circle cx="17" cy="9" r="2.5" />
      <path d="M16 13.5c2.5.3 4.5 1.8 4.5 4.5" />
    </svg>
  )
}

export function IconList(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />
    </svg>
  )
}

export function IconChart(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M4 20h16" />
      <path d="M7 16v-5M12 16V6M17 16v-8" />
    </svg>
  )
}

export function IconStar(p: IconProps & { filled?: boolean }) {
  const { filled, ...rest } = p
  return (
    <svg {...base({ ...rest, fill: filled ? 'currentColor' : 'none' })}>
      <path d="m12 3 2.6 5.6L21 9.3l-4.5 4.2L17.7 21 12 17.8 6.3 21l1.2-7.5L3 9.3l6.4-.7L12 3z" />
    </svg>
  )
}

export function IconHeart(p: IconProps & { filled?: boolean }) {
  const { filled, ...rest } = p
  return (
    <svg
      {...base({
        ...rest,
        fill: filled ? 'currentColor' : 'none',
        stroke: 'currentColor',
      })}
    >
      <path d="M12 21s-6.5-4.35-9.33-8.13C.8 10.4 1.2 6.7 4.05 5.05A4.5 4.5 0 0 1 12 6.5a4.5 4.5 0 0 1 7.95-1.45c2.85 1.65 3.25 5.35 1.38 7.82C18.5 16.65 12 21 12 21z" />
    </svg>
  )
}

export function IconRadio(p: IconProps) {
  return (
    <svg {...base(p)}>
      <circle cx="12" cy="12" r="2" />
      <path d="M16.24 7.76a6 6 0 0 1 0 8.49M7.76 16.24a6 6 0 0 1 0-8.49M19.07 4.93a10 10 0 0 1 0 14.14M4.93 19.07a10 10 0 0 1 0-14.14" />
    </svg>
  )
}

export function IconSearch(p: IconProps) {
  return (
    <svg {...base(p)}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  )
}

export function IconSettings(p: IconProps) {
  return (
    <svg {...base(p)}>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2v2.5M12 19.5V22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M2 12h2.5M19.5 12H22M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8" />
    </svg>
  )
}

export function IconPlay(p: IconProps) {
  return (
    <svg {...base({ ...p, fill: 'currentColor', stroke: 'none' })}>
      <path d="M8 5.5v13l11-6.5L8 5.5z" />
    </svg>
  )
}

export function IconPause(p: IconProps) {
  return (
    <svg {...base({ ...p, fill: 'currentColor', stroke: 'none' })}>
      <rect x="6" y="5" width="4" height="14" rx="1" />
      <rect x="14" y="5" width="4" height="14" rx="1" />
    </svg>
  )
}

export function IconSkipBack(p: IconProps) {
  return (
    <svg {...base({ ...p, fill: 'currentColor', stroke: 'none' })}>
      <path d="M5 5v14h2V5H5zm3.5 7 10 6.5v-13L8.5 12z" />
    </svg>
  )
}

export function IconSkipForward(p: IconProps) {
  return (
    <svg {...base({ ...p, fill: 'currentColor', stroke: 'none' })}>
      <path d="M17 5v14h2V5h-2zM5.5 5.5v13L15.5 12 5.5 5.5z" />
    </svg>
  )
}

export function IconShuffle(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M16 3h5v5M4 20 19 5M21 16v5h-5M15 15l6 6M4 4l5 5" />
    </svg>
  )
}

export function IconRepeat(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="m17 1 4 4-4 4" />
      <path d="M3 11V9a4 4 0 0 1 4-4h14" />
      <path d="m7 23-4-4 4-4" />
      <path d="M21 13v2a4 4 0 0 1-4 4H3" />
    </svg>
  )
}

export function IconVolume(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M11 5 6 9H3v6h3l5 4V5z" />
      <path d="M15.5 8.5a5 5 0 0 1 0 7M18 5.5a9 9 0 0 1 0 13" />
    </svg>
  )
}

export function IconVolumeMute(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M11 5 6 9H3v6h3l5 4V5z" />
      <path d="m22 9-6 6M16 9l6 6" />
    </svg>
  )
}

export function IconQueue(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M4 6h16M4 12h10M4 18h10" />
      <path d="M17 14v6l5-3-5-3z" fill="currentColor" stroke="none" />
    </svg>
  )
}

export function IconShield(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M12 3 4 6v6c0 5 3.5 8.5 8 9.5 4.5-1 8-4.5 8-9.5V6l-8-3z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  )
}

export function IconCloud(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M7 18h10a4 4 0 0 0 .5-8 6 6 0 0 0-11.5 2A3.5 3.5 0 0 0 7 18z" />
    </svg>
  )
}

export function IconCloudOff(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M9.5 6.3A6 6 0 0 1 17.5 10a4 4 0 0 1 2.4 7.1M15 18H7a3.5 3.5 0 0 1-1-6.9 6 6 0 0 1 .6-2.4" />
      <path d="m3 3 18 18" />
    </svg>
  )
}

export function IconWifi(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M2.5 9a14 14 0 0 1 19 0M5.5 12.4a9.5 9.5 0 0 1 13 0M8.6 15.8a5 5 0 0 1 6.8 0" />
      <circle cx="12" cy="19" r="0.9" fill="currentColor" />
    </svg>
  )
}

export function IconDownload(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M12 4v11M7 10.5l5 5 5-5" />
      <path d="M5 20h14" />
    </svg>
  )
}

export function IconDownloaded(p: IconProps) {
  return (
    <svg {...base(p)}>
      <circle cx="12" cy="12" r="9" fill="currentColor" stroke="none" />
      <path d="M12 7.5v7M9 11.8l3 3 3-3" stroke="var(--downloaded-glyph, #0b0d12)" strokeWidth={2} />
    </svg>
  )
}

export function IconLogout(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <path d="M16 17l5-5-5-5M21 12H9" />
    </svg>
  )
}

export function IconRefresh(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M21 12a9 9 0 1 1-2.6-6.2" />
      <path d="M21 3v6h-6" />
    </svg>
  )
}

export function IconUser(p: IconProps) {
  return (
    <svg {...base(p)}>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 20c0-4 3.6-7 8-7s8 3 8 7" />
    </svg>
  )
}

export function IconSparkles(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8" />
    </svg>
  )
}

/** Cloud + note mark for splash / branding (not Capacitor) */
export function IconCirrusMark({ size = 24, className, ...rest }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
      className={className}
      {...rest}
    >
      {/* Soft cloud body */}
      <path
        d="M12.5 33.5h22.5c4.1 0 7.5-2.9 7.5-6.6 0-3.5-2.9-6.4-6.5-6.6-.4-4.8-4.4-8.6-9.4-8.6-3.6 0-6.8 2-8.5 5-4.2.3-7.6 3.5-7.6 7.5 0 4.2 3.4 7.3 7.5 7.3z"
        fill="currentColor"
        opacity="0.95"
      />
      {/* Music note — makes it unmistakably a music app */}
      <g transform="translate(26 16)" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" opacity="0.92">
        <path d="M8 4v14.5" />
        <path d="M8 4c2.2 1.2 4.2 1.6 6 1.2v4c-1.8.4-3.8 0-6-1.2" fill="white" fillOpacity="0.2" />
        <circle cx="5" cy="20" r="3.2" fill="white" stroke="none" />
      </g>
    </svg>
  )
}

export function IconMoon(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M21 14.5A8.5 8.5 0 1 1 9.5 3 7 7 0 0 0 21 14.5z" />
    </svg>
  )
}

export function IconClock(p: IconProps) {
  return (
    <svg {...base(p)}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  )
}

export function IconGrid(p: IconProps) {
  return (
    <svg {...base(p)}>
      <rect x="3" y="3" width="7" height="7" rx="1.5" />
      <rect x="14" y="3" width="7" height="7" rx="1.5" />
      <rect x="3" y="14" width="7" height="7" rx="1.5" />
      <rect x="14" y="14" width="7" height="7" rx="1.5" />
    </svg>
  )
}

export function IconMusic(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M9 18V5l12-2v13" />
      <circle cx="6" cy="18" r="3" />
      <circle cx="18" cy="16" r="3" />
    </svg>
  )
}

export function IconPlus(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M12 5v14M5 12h14" />
    </svg>
  )
}

export function IconX(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  )
}

export function IconChevronLeft(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="m15 18-6-6 6-6" />
    </svg>
  )
}

export function IconChevronRight(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="m9 18 6-6-6-6" />
    </svg>
  )
}

export function IconSidebar(p: IconProps) {
  return (
    <svg {...base(p)}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M9 4v16" />
    </svg>
  )
}

export function IconExpand(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5" />
    </svg>
  )
}

export function IconMic(p: IconProps) {
  return (
    <svg {...base(p)}>
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0M12 18v4M8 22h8" />
    </svg>
  )
}

/** Lyrics — quote bubble (matches common player chrome) */
export function IconLyrics(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M6 7h7a3 3 0 0 1 3 3v4a3 3 0 0 1-3 3H9l-4 3v-3H6a3 3 0 0 1-3-3v-4a3 3 0 0 1 3-3z" />
      <path d="M9 11h.01M12.5 11h.01" strokeWidth={2.25} />
    </svg>
  )
}

/** Translate — latin A + character strokes (toggle bilingual lyrics) */
export function IconTranslate(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M4.5 7h7" />
      <path d="M8 7v11" />
      <path d="M6 18h4" />
      <path d="M13.5 11.5h7" />
      <path d="M15 7l5.5 12" />
      <path d="M20.5 7l-3.2 7" />
    </svg>
  )
}

export function IconPlusCircle(p: IconProps) {
  return (
    <svg {...base(p)}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v8M8 12h8" />
    </svg>
  )
}

export function IconCheck(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="m5 12 5 5L20 7" />
    </svg>
  )
}

export function IconMore(p: IconProps) {
  return (
    <svg {...base(p)}>
      <circle cx="12" cy="5" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="12" cy="19" r="1.5" fill="currentColor" stroke="none" />
    </svg>
  )
}

export function IconTrash(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" />
    </svg>
  )
}

/** Push-pin — playlist pinning */
export function IconPin(p: IconProps & { filled?: boolean }) {
  const { filled, ...rest } = p
  return (
    <svg {...base(rest)}>
      <path d="M12 17v5" />
      <path
        d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z"
        fill={filled ? 'currentColor' : 'none'}
      />
    </svg>
  )
}

export function IconEqualizer(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6" />
    </svg>
  )
}

export function IconVisualizer(p: IconProps) {
  return (
    <svg {...base(p)}>
      <path d="M2 12h3l3-9 4 18 4-12 3 6h3" />
    </svg>
  )
}

/** Speaker cabinet — audio output / receiver picker */
export function IconSpeaker(p: IconProps) {
  return (
    <svg {...base(p)}>
      <rect x="5" y="2.5" width="14" height="19" rx="2.5" />
      <circle cx="12" cy="14.5" r="3.5" />
      <circle cx="12" cy="7" r="1" fill="currentColor" stroke="none" />
    </svg>
  )
}

export function IconMonitor(p: IconProps) {
  return (
    <svg {...base(p)}>
      <rect x="2.5" y="4" width="19" height="13" rx="2" />
      <path d="M8.5 20.5h7M12 17v3.5" />
    </svg>
  )
}

export function IconPhone(p: IconProps) {
  return (
    <svg {...base(p)}>
      <rect x="6.5" y="2.5" width="11" height="19" rx="2.5" />
      <path d="M10.5 18.5h3" />
    </svg>
  )
}

