import { api } from './account'

export function fetchLibrarySuggest(query: string) {
  const params = new URLSearchParams({ q: query.trim() })
  return api<{ suggestions: string[] }>(`/api/library/suggest?${params}`)
    .then((r) => r.suggestions ?? [])
    .catch(() => [] as string[])
}
