import { useEditorState, type Editor } from '@tiptap/react'
import type { Dispatch, SetStateAction } from 'react'
import { useTranslation } from 'react-i18next'
import { AlignLeft, AlignCenter, AlignRight, Bold, ChevronDown, Highlighter, IndentDecrease,
  IndentIncrease, Italic, List, ListOrdered, ListTodo, Strikethrough, Type, Underline as UnderlineIcon } from 'lucide-react'
import { ChoiceMenu } from './ChoiceMenu'
import { ColorDot, IconButton } from './ui'
import { HIGHLIGHT_OPTIONS, INK_OPTIONS, PAPER_OPTIONS, normalizeHighlightToken, normalizeInkToken,
  type HighlightToken, type InkToken, type PaperToken } from './palette'

export const lineSpacings = [
  { key: 'compact', labelKey: 'editor.spacingCompact' as const, lh: '1.3', gap: '0.06em' },
  { key: 'normal', labelKey: 'editor.spacingNormal' as const, lh: '1.48', gap: '0.16em' },
  { key: 'relaxed', labelKey: 'editor.spacingRelaxed' as const, lh: '1.68', gap: '0.32em' },
  { key: 'loose', labelKey: 'editor.spacingLoose' as const, lh: '1.9', gap: '0.52em' },
] as const
export type LineSpacingKey = (typeof lineSpacings)[number]['key']

export const PAPER_LABEL_KEYS: Record<PaperToken, `palette.paper.${'default' | 'warm' | 'sage' | 'sky' | 'lavender'}`> = {
  '': 'palette.paper.default',
  warm: 'palette.paper.warm',
  sage: 'palette.paper.sage',
  sky: 'palette.paper.sky',
  lavender: 'palette.paper.lavender',
}
const INK_LABEL_KEYS: Record<'' | InkToken, `palette.ink.${'default' | InkToken}`> = {
  '': 'palette.ink.default',
  amber: 'palette.ink.amber',
  red: 'palette.ink.red',
  blue: 'palette.ink.blue',
  green: 'palette.ink.green',
  purple: 'palette.ink.purple',
  orange: 'palette.ink.orange',
  gray: 'palette.ink.gray',
}
const HIGHLIGHT_LABEL_KEYS: Record<'' | HighlightToken, `palette.highlight.${'none' | HighlightToken}`> = {
  '': 'palette.highlight.none',
  yellow: 'palette.highlight.yellow',
  blue: 'palette.highlight.blue',
  green: 'palette.highlight.green',
  pink: 'palette.highlight.pink',
  purple: 'palette.highlight.purple',
  orange: 'palette.highlight.orange',
}

export type ColorTray = 'ink' | 'highlight' | null

export function StylePanel({
  editor, styleOpen, onClose, task, colorTray, setColorTray, lineSpacing, setLineSpacing,
  paper, onPaperChange, original, setOriginal,
}: {
  editor: Editor
  styleOpen: boolean
  onClose: () => void
  task: boolean
  colorTray: ColorTray
  setColorTray: Dispatch<SetStateAction<ColorTray>>
  lineSpacing: LineSpacingKey
  setLineSpacing: (key: LineSpacingKey) => void
  paper: PaperToken
  onPaperChange: (paper: PaperToken) => void
  original: boolean
  setOriginal: (keep: boolean) => void
}) {
  const { t } = useTranslation()
  const state = useEditorState({
    editor,
    selector: ({ editor: ed }) => {
      const { selection } = ed.state
      const largeSelection = selection.to - selection.from > 2000
      if (largeSelection) {
        const marks = ed.state.storedMarks || selection.$from.marks()
        const hasMark = (name: string) => marks.some((m) => m.type.name === name)
        const textStyleAttrs = marks.find((m) => m.type.name === 'textStyle')?.attrs
        const hlAttrs = marks.find((m) => m.type.name === 'highlight')?.attrs
        const parent = selection.$from.parent
        const headingLevel = parent.type.name === 'heading' ? parent.attrs.level : 0
        return {
          bold: hasMark('bold'),
          italic: hasMark('italic'),
          underline: hasMark('underline'),
          strike: hasMark('strike'),
          fontSize: textStyleAttrs?.fontSize as string | undefined,
          color: normalizeInkToken(textStyleAttrs?.color as string | undefined),
          highlight: hasMark('highlight')
            ? normalizeHighlightToken(hlAttrs?.color as string | undefined) || 'yellow'
            : '',
          bullet: ed.isActive('bulletList'),
          ordered: ed.isActive('orderedList'),
          h1: headingLevel === 1,
          h2: headingLevel === 2,
          h3: headingLevel === 3,
        }
      }
      return {
        bold: ed.isActive('bold'),
        italic: ed.isActive('italic'),
        underline: ed.isActive('underline'),
        strike: ed.isActive('strike'),
        fontSize: ed.getAttributes('textStyle').fontSize as string | undefined,
        color: normalizeInkToken(ed.getAttributes('textStyle').color as string | undefined),
        highlight: ed.isActive('highlight')
          ? normalizeHighlightToken(ed.getAttributes('highlight').color as string | undefined) || 'yellow'
          : '',
        bullet: ed.isActive('bulletList'),
        ordered: ed.isActive('orderedList'),
        h1: ed.isActive('heading', { level: 1 }),
        h2: ed.isActive('heading', { level: 2 }),
        h3: ed.isActive('heading', { level: 3 }),
      }
    },
  })
  const fontSizes = ['14px', '16px', '18px', '20px', '24px']
  if (state?.fontSize && !fontSizes.includes(state.fontSize)) fontSizes.push(state.fontSize)
  const block = (level: 0 | 1 | 2 | 3) => {
    if (level) editor.chain().toggleHeading({ level }).run()
    else editor.chain().setParagraph().run()
  }
  return (
    <div
      className="style-panel menu-surface"
      inert={!styleOpen}
      onPointerDown={(e) => {
        if ((e.target as HTMLElement).closest('button')) e.preventDefault()
      }}
    >
      <div className="panel-title">
        <strong>{t('editor.stylePanelTitle')}</strong>
        <IconButton label={t('editor.closeStyle')} onClick={onClose}>
          <ChevronDown size={19} />
        </IconButton>
      </div>
      <div className="block-styles">
        {([
          t('editor.heading1'),
          t('editor.heading2'),
          t('editor.heading3'),
          t('editor.paragraph'),
        ] as const).map((label, i) => (
          <button
            key={i}
            className={
              [state?.h1, state?.h2, state?.h3, !state?.h1 && !state?.h2 && !state?.h3][i]
                ? 'active'
                : ''
            }
            onClick={() => block(([1, 2, 3, 0] as const)[i])}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="style-row">
        <IconButton
          label={t('editor.bold')}
          active={state?.bold}
          onClick={() => editor.chain().toggleBold().run()}
        >
          <Bold />
        </IconButton>
        <IconButton
          label={t('editor.italic')}
          active={state?.italic}
          onClick={() => editor.chain().toggleItalic().run()}
        >
          <Italic />
        </IconButton>
        <IconButton
          label={t('editor.underline')}
          active={state?.underline}
          onClick={() => editor.chain().toggleUnderline().run()}
        >
          <UnderlineIcon />
        </IconButton>
        <IconButton
          label={t('editor.strike')}
          active={state?.strike}
          onClick={() => editor.chain().toggleStrike().run()}
        >
          <Strikethrough />
        </IconButton>
        <ChoiceMenu
          label={t('editor.fontSize')}
          value={state?.fontSize || ''}
          choices={[{ value: '', label: t('common.default') }, ...fontSizes.map((size) => ({ value: size, label: size.replace(/px$/, '') }))]}
          onChange={(size) => {
            if (size) editor.chain().setFontSize(size).run()
            else editor.chain().unsetFontSize().run()
          }}
        />
      </div>
      <div className="style-row">
        <IconButton
          label={t('editor.textColor')}
          className="color-toggle-btn"
          active={colorTray === 'ink' || !!state?.color}
          onClick={() => setColorTray((v) => (v === 'ink' ? null : 'ink'))}
        >
          <span className="color-btn-glyph">
            <Type size={19} />
            <i
              className="color-btn-bar"
              style={{ background: state?.color ? `var(--ink-${state.color})` : 'currentColor' }}
              aria-hidden="true"
            />
          </span>
        </IconButton>
        <IconButton
          label={t('editor.highlightColor')}
          className="color-toggle-btn"
          active={colorTray === 'highlight' || !!state?.highlight}
          onClick={() => setColorTray((v) => (v === 'highlight' ? null : 'highlight'))}
        >
          <span className="color-btn-glyph">
            <Highlighter size={19} />
            <i
              className="color-btn-bar"
              style={{
                background: state?.highlight
                  ? `var(--hl-${state.highlight}-swatch)`
                  : 'transparent',
                opacity: state?.highlight ? 1 : 0,
              }}
              aria-hidden="true"
            />
          </span>
        </IconButton>
        {([
          [AlignLeft, 'left', t('editor.alignLeft')],
          [AlignCenter, 'center', t('editor.alignCenter')],
          [AlignRight, 'right', t('editor.alignRight')],
        ] as const).map(([Icon, align, label]) => {
          const I = Icon
          return (
            <IconButton
              key={align}
              label={label}
              onClick={() => editor.chain().setTextAlign(align).run()}
            >
              <I size={21} />
            </IconButton>
          )
        })}
      </div>
      {colorTray && (
        <div className="style-swatches" role="group" aria-label={colorTray === 'ink' ? t('editor.selectTextColor') : t('editor.selectHighlightColor')}>
          <span>{colorTray === 'ink' ? t('editor.inkLabel') : t('editor.highlightLabel')}</span>
          {colorTray === 'ink'
            ? INK_OPTIONS.map((item) => (
                <ColorDot
                  key={item.id || 'default'}
                  color={item.cssVar}
                  label={t(INK_LABEL_KEYS[item.id])}
                  className={item.id ? 'swatch-ink' : 'swatch-default-ink'}
                  selected={(state?.color || '') === item.id}
                  onClick={() => {
                    if (item.id) editor.chain().setColor(item.id).run()
                    else editor.chain().unsetColor().run()
                  }}
                />
              ))
            : HIGHLIGHT_OPTIONS.map((item) => (
                <ColorDot
                  key={item.id || 'clear'}
                  color={item.cssVar}
                  label={t(HIGHLIGHT_LABEL_KEYS[item.id])}
                  className={item.id ? 'swatch-hl' : 'is-clear'}
                  selected={(state?.highlight || '') === item.id}
                  onClick={() => {
                    if (item.id) editor.chain().setHighlight({ color: item.id }).run()
                    else editor.chain().unsetHighlight().run()
                  }}
                />
              ))}
        </div>
      )}
      <div className="style-row">
        <IconButton
          label={t('editor.bulletList')}
          active={state?.bullet}
          onClick={() => editor.chain().toggleBulletList().run()}
        >
          <List />
        </IconButton>
        <IconButton
          label={t('editor.orderedList')}
          active={state?.ordered}
          onClick={() => editor.chain().toggleOrderedList().run()}
        >
          <ListOrdered />
        </IconButton>
        <IconButton
          label={t('editor.taskList')}
          active={task}
          onClick={() => editor.chain().toggleTaskList().run()}
        >
          <ListTodo />
        </IconButton>
        <IconButton
          label={t('editor.indentDecrease')}
          onClick={() => {
            editor.chain().liftListItem(editor.isActive('taskItem') ? 'taskItem' : 'listItem').run()
          }}
        >
          <IndentDecrease />
        </IconButton>
        <IconButton
          label={t('editor.indentIncrease')}
          onClick={() => {
            editor.chain().sinkListItem(editor.isActive('taskItem') ? 'taskItem' : 'listItem').run()
          }}
        >
          <IndentIncrease />
        </IconButton>
      </div>
      <div className="style-spacing" role="group" aria-label={t('editor.lineSpacingAria')}>
        <span>{t('editor.lineSpacingLabel')}</span>
        <div className="spacing-pills">
          {lineSpacings.map((item) => (
            <button
              key={item.key}
              type="button"
              className={lineSpacing === item.key ? 'active' : ''}
              onClick={() => {
                setLineSpacing(item.key)
                localStorage.setItem('yonote:lineSpacing', item.key)
              }}
            >
              {t(item.labelKey)}
            </button>
          ))}
        </div>
      </div>
      <div className="style-backgrounds">
        <span>{t('editor.paperLabel')}</span>
        {PAPER_OPTIONS.map((item) => (
          <ColorDot
            key={item.id || 'default'}
            color={item.swatchVar}
            label={t(PAPER_LABEL_KEYS[item.id])}
            className={item.id ? 'swatch-paper' : 'swatch-paper swatch-default-paper'}
            selected={paper === item.id}
            onClick={() => onPaperChange(item.id)}
          />
        ))}
      </div>
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={original}
          onChange={(e) => setOriginal(e.target.checked)}
        />
        {t('editor.keepOriginalImage')}
      </label>
    </div>
  )
}
