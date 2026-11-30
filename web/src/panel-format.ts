import i18n, { currentLocale, translateServerError } from './i18n'

export const errorText = (e: unknown) =>
  e instanceof Error ? translateServerError(e.message) : i18n.t('common.operationFailed')
export const dateText = (s: string, locale: string = currentLocale()) =>
  new Date(s).toLocaleString(locale, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
