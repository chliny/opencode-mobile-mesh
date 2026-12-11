import { memo, useEffect, useMemo, useState, type ReactNode } from "react"
import { View, Text, TouchableOpacity, StyleSheet, useColorScheme, Platform } from "react-native"
import * as Clipboard from "expo-clipboard"
import { useTranslation } from "react-i18next"
import Prism, { type Token } from "prismjs"
import "prismjs/components/prism-bash"
import "prismjs/components/prism-c"
import "prismjs/components/prism-cpp"
import "prismjs/components/prism-css"
import "prismjs/components/prism-diff"
import "prismjs/components/prism-go"
import "prismjs/components/prism-java"
import "prismjs/components/prism-javascript"
import "prismjs/components/prism-json"
import "prismjs/components/prism-kotlin"
import "prismjs/components/prism-markdown"
import "prismjs/components/prism-markup"
import "prismjs/components/prism-python"
import "prismjs/components/prism-rust"
import "prismjs/components/prism-ruby"
import "prismjs/components/prism-shell-session"
import "prismjs/components/prism-sql"
import "prismjs/components/prism-swift"
import "prismjs/components/prism-typescript"
import "prismjs/components/prism-jsx"
import "prismjs/components/prism-tsx"
import "prismjs/components/prism-yaml"
import { wideTextSelection } from "../../lib/scroll-config"
import { boundForDisplay, chunkText, MAX_INITIAL_LINES } from "../../lib/text-bounds"
import { ContentViewerButton } from "../chat/ContentViewerButton"

interface Props {
  code: string
  language?: string
  // Truncation marker (#331 §3): when the surrounding part was truncated,
  // copies append this line so a copied prefix can never pass as the
  // full code.
  copyMarker?: string
}

const aliases: Record<string, string> = {
  cjs: "javascript",
  console: "shell-session",
  cxx: "cpp",
  "c++": "cpp",
  golang: "go",
  h: "markup",
  htm: "markup",
  html: "markup",
  js: "javascript",
  jsx: "jsx",
  json5: "json",
  jsonc: "json",
  kt: "kotlin",
  mjs: "javascript",
  md: "markdown",
  mkdown: "markdown",
  plaintext: "plain",
  py: "python",
  rb: "ruby",
  sh: "bash",
  shell: "bash",
  text: "plain",
  ts: "typescript",
  tsx: "tsx",
  txt: "plain",
  yml: "yaml",
  zsh: "bash",
}

const tokenColors: Record<string, string> = {
  boolean: "#d946ef",
  builtin: "#0891b2",
  "class-name": "#c2410c",
  comment: "#6b7280",
  constant: "#c026d3",
  function: "#2563eb",
  important: "#c2410c",
  keyword: "#7c3aed",
  number: "#0f766e",
  operator: "#be123c",
  property: "#0369a1",
  regex: "#15803d",
  string: "#15803d",
  symbol: "#a16207",
  variable: "#b45309",
}

function languageGrammar(language?: string) {
  const name = aliases[language?.toLowerCase().trim() || ""] || language?.toLowerCase().trim() || "plain"
  return { name, grammar: Prism.languages[name] }
}

function highlighted(code: string, language: string | undefined, isDark: boolean) {
  const { name, grammar } = languageGrammar(language)
  if (!grammar) return { name, content: code }

  try {
    return { name, content: renderTokens(Prism.tokenize(code, grammar), isDark) }
  } catch {
    return { name, content: code }
  }
}

function renderTokens(tokens: Array<Token | string>, isDark: boolean): ReactNode[] {
  return tokens.map((token, index) => {
    if (typeof token === "string") return token
    const content = renderContent(token.content, isDark)
    const tokenName = Array.isArray(token.alias) ? token.alias[0] : token.alias
    const color = tokenColors[tokenName || token.type]
    return (
      <Text key={`${token.type}-${index}`} style={{ color: color || (isDark ? "#e5e7eb" : "#111827") }}>
        {content}
      </Text>
    )
  })
}

function renderContent(content: Token["content"], isDark: boolean): ReactNode {
  if (typeof content === "string") return content
  if (Array.isArray(content)) return renderTokens(content, isDark)
  return renderContent(content.content, isDark)
}

// Render caps, composed (#331 §3 + #335 + #345): the line window reveals
// MAX_INITIAL_LINES lines initially, then LINE_STEP more per line-step
// tap (#331's stepped window — a 128 Ki markdown chunk can hold ~100k
// short lines, and mounting them all at once is the hang both caps
// prevent). Inside the revealed lines, rows (line × chunk) mount in
// windows of MAX_INITIAL_LINES (#345's bounded mount batch — windowing
// by lines alone would still mount a 1M-char line's 500 chunk Texts in
// one batch). A tap first mounts the next row window; only when every
// revealed row is mounted does it step the line window, and the row
// window advances by at most one window with it, so no tap mounts more
// than MAX_INITIAL_LINES new rows. Every line stays reachable and Copy
// returns the raw string, so no line is ever permanently truncated.
const LINE_STEP = 400

// Memoized: chat messages re-render on every streamed token and Prism
// tokenization plus the per-token <Text> tree is the expensive part.
export const CodeBlock = memo(function CodeBlock({ code, language, copyMarker }: Props) {
  const { t } = useTranslation()
  const isDark = useColorScheme() === "dark"
  const [copied, setCopied] = useState(false)
  const [visibleLines, setVisibleLines] = useState(MAX_INITIAL_LINES)
  const [windows, setWindows] = useState(1)
  const sel = wideTextSelection(Platform.OS)

  useEffect(() => {
    setVisibleLines(MAX_INITIAL_LINES)
    setWindows(1)
  }, [code])

  // Cosmetic wrapping: one Text per logical line chunk, so indentation survives
  // and a long line folds inside the block instead of needing sideways
  // scrolling. The clipboard gets `code` — the raw string from the server — so
  // what you paste is byte-identical to what was sent, line breaks and all.
  // Wrapping only exists in the rendering. See ../../lib/scroll-config for why
  // these blocks no longer scroll horizontally.
  //
  // Bounded measure (issue #335): each visible line renders as lossless
  // chunks of at most MAX_TEXT_CHARS, so one minified line is never one
  // huge measure; chunking only splits the measure, never the content.
  const lines = code.split("\n")
  const shown = lines.slice(0, visibleLines)
  const rows = shown.flatMap((line, idx) => chunkText(line).map((chunk, chunkIdx) => ({ chunk, idx, chunkIdx })))
  const remaining = Math.max(0, rows.length - MAX_INITIAL_LINES * windows)
  const languageName = useMemo(() => languageGrammar(language).name, [language])

  // Highlight only the mounted rows, and only when the inputs that shape them
  // change. Chunks are tokenized independently: chunk boundaries are rare
  // (2,000 chars) and a multi-line token split there only loses the
  // continuation's color, never content.
  const renderedRows = useMemo(() => {
    const windowed = code
      .split("\n")
      .slice(0, visibleLines)
      .flatMap((line, idx) => chunkText(line).map((chunk, chunkIdx) => ({ chunk, idx, chunkIdx })))
      .slice(0, MAX_INITIAL_LINES * windows)
    return windowed.map((row) => ({ ...row, content: highlighted(row.chunk, language, isDark).content }))
  }, [code, language, isDark, visibleLines, windows])

  const copy = async () => {
    try {
      await Clipboard.setStringAsync(copyMarker ? `${code}\n${copyMarker}` : code)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {}
  }

  return (
    <View style={[styles.container, isDark && styles.containerDark]}>
      <View style={[styles.header, isDark && styles.headerDark]}>
        {/* Show the name the author wrote when Prism has no grammar for it. */}
        <Text style={[styles.language, isDark && styles.languageDark]}>
          {boundForDisplay(languageName === "plain" ? language || "code" : languageName, 100)}
        </Text>
        <TouchableOpacity onPress={copy} hitSlop={8}>
          <Text style={[styles.copyBtn, isDark && styles.copyBtnDark]}>{copied ? "Copied!" : "Copy"}</Text>
        </TouchableOpacity>
        <ContentViewerButton title={language || "code"} content={code} language={language} isDark={isDark} />
      </View>
      <View style={styles.codeBody} testID="code-block-body">
        {renderedRows.map(({ chunk, idx, chunkIdx, content }) => (
          // An empty Text collapses to zero height, which would eat blank lines
          // and make pasted-vs-displayed line counts disagree. chunkText("")
          // is [""], so the blank-line rule below covers empty lines; a line
          // longer than the per-Text cap stacks its chunks as sibling rows,
          // so the line still folds inside the block. The gutter repeats the
          // line number only on the first chunk row of a line.
          <View key={`${idx}-${chunkIdx}`} style={styles.codeRow}>
            <Text style={[styles.lineNumbers, isDark && styles.lineNumbersDark]} selectable={false}>
              {chunkIdx === 0 ? String(idx + 1) : ""}
            </Text>
            <Text style={[styles.code, isDark && styles.codeDark]} selectable={sel.selectable}>
              {chunk.length > 0 ? content : " "}
            </Text>
          </View>
        ))}
        {(remaining > 0 || lines.length > visibleLines) && (
          <TouchableOpacity
            onPress={() => {
              if (remaining > 0) {
                setWindows((w) => w + 1)
              } else {
                setVisibleLines((n) => n + LINE_STEP)
                setWindows(Math.floor(rows.length / MAX_INITIAL_LINES) + 1)
              }
            }}
            hitSlop={8}
            style={styles.showMore}
            testID="code-block-expand"
          >
            <Text style={[styles.copyBtn, isDark && styles.copyBtnDark]}>
              {remaining > 0 ? `Show more (${remaining} more)` : `${t("session.showMore")} (${shown.length}/${lines.length})`}
            </Text>
          </TouchableOpacity>
        )}
      </View>
    </View>
  )
})

const styles = StyleSheet.create({
  container: {
    backgroundColor: "#f5f5f5",
    borderRadius: 8,
    marginVertical: 8,
    overflow: "hidden",
  },
  containerDark: {
    backgroundColor: "#1a1a1a",
  },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 6,
    backgroundColor: "#e8e8e8",
  },
  headerDark: {
    backgroundColor: "#2a2a2a",
  },
  language: {
    fontSize: 11,
    fontWeight: "600",
    color: "#666666",
    textTransform: "uppercase",
  },
  languageDark: {
    color: "#888888",
  },
  copyBtn: {
    fontSize: 11,
    color: "#8b5cf6",
    fontWeight: "600",
  },
  copyBtnDark: {
    color: "#a78bfa",
  },
  showMore: {
    paddingVertical: 6,
  },
  codeBody: {
    padding: 12,
  },
  codeRow: {
    flexDirection: "row",
    alignItems: "flex-start",
  },
  lineNumbers: {
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
    fontSize: 13,
    lineHeight: 20,
    color: "#9ca3af",
    textAlign: "right",
    minWidth: 28,
    marginRight: 12,
  },
  lineNumbersDark: {
    color: "#6b7280",
  },
  code: {
    flex: 1,
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
    fontSize: 13,
    lineHeight: 20,
    color: "#1a1a1a",
  },
  codeDark: {
    color: "#e5e5e5",
  },
})
