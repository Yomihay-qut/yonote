import type { RefObject } from 'react'
import type { NoteDB } from '../store'
import type { Session } from '../types'
import type { LanguagePreference } from '../i18n'
import type { ModalHandle } from '../ui'

export type SettingsProps = {
  db: NoteDB
  session: Session | null
  onSession: (s: Session | null) => void
  onClose: () => void
  notify: (s: string) => void
  theme: string
  setTheme: (s: string) => void
  accent: string
  setAccent: (s: string) => void
  motion: boolean
  setMotion: (b: boolean) => void
  language: LanguagePreference
  setLanguage: (l: LanguagePreference) => void
}

export type Confirmation = {
  title: string
  text: string
  action: string
  run: () => void
  danger?: boolean
}
export type PanelActions = {
  modal: RefObject<ModalHandle | null>
  notify: (message: string) => void
  busy: boolean
  task: (fn: () => Promise<void>, signal?: AbortSignal) => Promise<void>
  setConfirm: (confirmation: Confirmation) => void
}
