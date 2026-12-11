import { memo, useMemo, useState, type ReactNode } from "react"
import { View, Text, TouchableOpacity, StyleSheet, useColorScheme, Platform, ScrollView } from "react-native"
import * as Clipboard from "expo-clipboard"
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
import { ContentViewerButton } from "../chat/ContentViewerButton"

interface Props {
  code: string
  language?: string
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

function Code({ code, language }: Props) {
  const isDark = useColorScheme() === "dark"
  const [copied, setCopied] = useState(false)
  // Prism tokenization plus the per-token <Text> tree is the expensive part of
  // this component. Chat messages re-render on every streamed token, so keep
  // the highlighted tree stable for an unchanged code/language/theme instead of
  // rebuilding thousands of nodes per token.
  const highlightedCode = useMemo(() => highlighted(code, language, isDark), [code, language, isDark])
  const lineNumbers = useMemo(() => {
    const lineCount = code.split("\n").length
    return Array.from({ length: lineCount }, (_, index) => String(index + 1)).join("\n")
  }, [code])

  const copy = async () => {
    try {
      await Clipboard.setStringAsync(code)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {}
  }

  return (
    <View style={[styles.container, isDark && styles.containerDark]}>
      <View style={[styles.header, isDark && styles.headerDark]}>
        {/* Show the name the author wrote when Prism has no grammar for it. */}
        <Text style={[styles.language, isDark && styles.languageDark]}>{highlightedCode.name === "plain" ? language || "code" : highlightedCode.name}</Text>
        <TouchableOpacity onPress={copy} hitSlop={8}>
          <Text style={[styles.copyBtn, isDark && styles.copyBtnDark]}>{copied ? "Copied!" : "Copy"}</Text>
        </TouchableOpacity>
        <ContentViewerButton title={language || "code"} content={code} language={language} isDark={isDark} />
      </View>
      {/* Keep the gutter outside the horizontal scroller so line numbers stay
          visible while long lines scroll. */}
      <View style={styles.codeRow}>
        <Text style={[styles.lineNumbers, isDark && styles.lineNumbersDark]} selectable>{lineNumbers}</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator style={styles.codeScroll} contentContainerStyle={styles.codeContent}>
          <Text style={[styles.code, isDark && styles.codeDark]} selectable>
            {highlightedCode.content}
          </Text>
        </ScrollView>
      </View>
    </View>
  )
}

export const CodeBlock = memo(Code)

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
  codeScroll: {
    flex: 1,
  },
  codeContent: {
    paddingRight: 12,
  },
  codeRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    padding: 12,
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
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
    fontSize: 13,
    lineHeight: 20,
    color: "#1a1a1a",
  },
  codeDark: {
    color: "#e5e5e5",
  },
})
