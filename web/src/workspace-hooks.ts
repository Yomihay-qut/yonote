import { useEffect, useRef, useState } from 'react'
import { Capacitor } from '@capacitor/core'
import { handleBack, setSystemBarTheme } from './native'

const ACCENTS: Record<string, string> = {
  yellow: '#e9c13b',
  blue: '#81b6ff',
  green: '#82c7a5',
  purple: '#bd9cf3',
}

export function persisted<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(key) || 'null') ?? fallback
  } catch {
    return fallback
  }
}

export function useAppearancePreferences() {
  const [theme, setTheme] = useState<string>(() => persisted('theme', 'system'))
  const [accent, setAccent] = useState<string>(() => persisted('accent', '#e5bd42'))
  const [motion, setMotion] = useState<boolean>(() => persisted('motion', true))
  const [systemDark, setSystemDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches)
  const resolvedTheme = theme === 'system' ? (systemDark ? 'dark' : 'light') : theme

  useEffect(() => {
    const query = matchMedia('(prefers-color-scheme: dark)')
    const listener = () => setSystemDark(query.matches)
    query.addEventListener('change', listener)
    return () => query.removeEventListener('change', listener)
  }, [])

  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme
    document.documentElement.style.setProperty(
      '--accent',
      ACCENTS[accent] || (accent.startsWith('#') ? accent : ACCENTS.yellow),
    )
    document.documentElement.dataset.motion = String(motion)
    localStorage.setItem('theme', JSON.stringify(theme))
    localStorage.setItem('accent', JSON.stringify(accent))
    localStorage.setItem('motion', JSON.stringify(motion))
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute(
        'content',
        document.documentElement.dataset.theme === 'light' ? '#f9faf8' : '#0b0d0e',
      )
  }, [theme, resolvedTheme, accent, motion])

  useEffect(() => setSystemBarTheme(resolvedTheme === 'light'), [resolvedTheme])

  return { theme, setTheme, accent, setAccent, motion, setMotion, resolvedTheme }
}

// Intercept mobile browser edge-swipe-back (popstate) so swiping back closes overlays/editor
// instead of exiting straight to the browser homepage.
export function useWebBackGuard(active: boolean) {
  const activeRef = useRef(active)
  activeRef.current = active
  const pendingGuardPops = useRef(0)

  useEffect(() => {
    if (Capacitor.isNativePlatform()) return
    const onPopState = () => {
      if (pendingGuardPops.current > 0) {
        pendingGuardPops.current--
        return
      }
      if (handleBack()) {
        queueMicrotask(() => {
          if (activeRef.current && !window.history.state?.yonoteGuard) {
            window.history.pushState({ yonoteGuard: true }, '')
          }
        })
      }
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  useEffect(() => {
    if (Capacitor.isNativePlatform()) return
    if (active) {
      if (!window.history.state?.yonoteGuard) {
        window.history.pushState({ yonoteGuard: true }, '')
      }
    } else if (window.history.state?.yonoteGuard) {
      pendingGuardPops.current++
      window.history.back()
    }
  }, [active])
}
