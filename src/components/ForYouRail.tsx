import type { HomeSectionSize } from '../stores/prefs'
import { MixPage, MixRail } from './MixRail'

/** Unrated songs picked from your star ratings */
export function ForYouRail({ size = 'comfortable', limit }: { size?: HomeSectionSize; limit: number }) {
  return <MixRail kind="forYou" size={size} limit={limit} />
}

/** Full "For you" list, laid out like a playlist */
export function ForYouPage() {
  return <MixPage kind="forYou" />
}
