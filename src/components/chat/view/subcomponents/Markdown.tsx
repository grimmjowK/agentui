import React, { createContext, useContext, useMemo, useState } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter';
import { oneDark } from 'react-syntax-highlighter/dist/esm/styles/prism';
import { useTranslation } from 'react-i18next';

import { normalizeInlineCodeFences } from '../../utils/chatFormatting';
import { copyTextToClipboard } from '../../../../utils/clipboard';
import { splitMentions } from '../../../../../shared/multiAgent';

type MarkdownProps = {
  children: React.ReactNode;
  className?: string;
  onFileOpen?: (filePath: string) => void;
  /** 提供時，文字中的 @名稱 會高亮；程式碼區塊內不處理 */
  mentionNames?: string[];
};

type CodeBlockProps = {
  node?: any;
  inline?: boolean;
  className?: string;
  children?: React.ReactNode;
};

function parseFileUrlPath(href?: string): { filePath: string; displayPath: string } | null {
  if (!href || !href.startsWith('file://')) return null;
  try {
    const withoutScheme = href.replace(/^file:\/\//, '');
    const [rawPath, hash] = withoutScheme.split('#');
    const decodedPath = decodeURIComponent(rawPath || '');
    if (!decodedPath) return null;
    const normalizedPath = /^\/[A-Za-z]:\//.test(decodedPath) ? decodedPath.slice(1) : decodedPath;
    return {
      filePath: normalizedPath,
      displayPath: hash ? `${normalizedPath}#${hash}` : normalizedPath,
    };
  } catch {
    return null;
  }
}

const MENTION_CLASS = ['rounded', 'bg-primary/10', 'px-0.5', 'font-medium', 'text-primary'];

function markdownUrlTransform(url: string): string {
  if (url.startsWith('file://')) {
    return url;
  }
  return defaultUrlTransform(url);
}

/**
 * 依語言覆寫程式碼區塊的渲染（例如多 Agent 建立器把 multi-agent-json 區塊渲染成預覽卡片）。
 * 不提供時照常以語法高亮顯示。
 */
export type CodeBlockRenderers = Record<string, (code: string) => React.ReactNode>;
export const CodeBlockRenderersContext = createContext<CodeBlockRenderers | null>(null);

const CodeBlock = (props: CodeBlockProps) => {
  const renderers = useContext(CodeBlockRenderersContext);
  const language = /language-([\w-]+)/.exec(props.className || '')?.[1];
  const renderer = language ? renderers?.[language] : undefined;
  if (renderer && !props.inline) {
    const raw = Array.isArray(props.children) ? props.children.join('') : String(props.children ?? '');
    return <>{renderer(raw.replace(/\r?\n$/, ''))}</>;
  }
  return <DefaultCodeBlock {...props} />;
};

const DefaultCodeBlock = ({ node, inline, className, children, ...props }: CodeBlockProps) => {
  const { t } = useTranslation('chat');
  const [copied, setCopied] = useState(false);
  const raw = Array.isArray(children) ? children.join('') : String(children ?? '');
  const hasLanguageClass = Boolean(className && /language-/.test(className));
  const looksMultiline = /[\r\n]/.test(raw);
  const inlineDetected = inline || (node && node.type === 'inlineCode');
  const shouldInline = inlineDetected || (!hasLanguageClass && !looksMultiline);

  if (shouldInline) {
    return (
      <code
        className={`whitespace-pre-wrap break-words rounded-md border border-gray-200 bg-gray-100 px-1.5 py-0.5 font-mono text-[0.9em] text-gray-900 dark:border-gray-700 dark:bg-gray-800/60 dark:text-gray-100 ${className || ''
          }`}
        {...props}
      >
        {children}
      </code>
    );
  }

  const codeText = raw.replace(/\r?\n$/, '');
  const match = /language-([\w-]+)/.exec(className || '');
  const language = match ? match[1] : 'text';

  return (
    <div className="not-prose group relative my-2">
      {language && language !== 'text' && (
        <div className="absolute left-3 top-2 z-10 text-xs font-medium uppercase text-gray-400">{language}</div>
      )}

      <button
        type="button"
        onClick={() =>
          copyTextToClipboard(codeText).then((success) => {
            if (success) {
              setCopied(true);
              setTimeout(() => setCopied(false), 2000);
            }
          })
        }
        className="absolute right-2 top-2 z-10 rounded-md border border-gray-600 bg-gray-700/80 px-2 py-1 text-xs text-white opacity-0 transition-opacity hover:bg-gray-700 focus:opacity-100 active:opacity-100 group-hover:opacity-100"
        title={copied ? t('codeBlock.copied') : t('codeBlock.copyCode')}
        aria-label={copied ? t('codeBlock.copied') : t('codeBlock.copyCode')}
      >
        {copied ? (
          <span className="flex items-center gap-1">
            <svg className="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor">
              <path
                fillRule="evenodd"
                d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z"
                clipRule="evenodd"
              />
            </svg>
            {t('codeBlock.copied')}
          </span>
        ) : (
          <span className="flex items-center gap-1">
            <svg
              className="h-3.5 w-3.5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
              <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"></path>
            </svg>
            {t('codeBlock.copy')}
          </span>
        )}
      </button>

      <SyntaxHighlighter
        language={language}
        style={oneDark}
        customStyle={{
          margin: 0,
          borderRadius: '0.5rem',
          fontSize: '0.875rem',
          padding: language && language !== 'text' ? '2rem 1rem 1rem 1rem' : '1rem',
        }}
        codeTagProps={{
          style: {
            fontFamily:
              'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
          },
        }}
      >
        {codeText}
      </SyntaxHighlighter>
    </div>
  );
};

function createMarkdownComponents(onFileOpen?: (filePath: string) => void) {
  return {
    pre: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    code: CodeBlock,
    blockquote: ({ children }: { children?: React.ReactNode }) => (
      <blockquote className="my-2 border-l-4 border-gray-300 pl-4 italic text-gray-600 dark:border-gray-600 dark:text-gray-400">
        {children}
      </blockquote>
    ),
    a: ({ href, children }: { href?: string; children?: React.ReactNode }) => {
      const fileTarget = parseFileUrlPath(href);
      if (fileTarget) {
        return (
          <a
            href={href}
            title={fileTarget.displayPath}
            onClick={(event) => {
              event.preventDefault();
              if (onFileOpen) {
                onFileOpen(fileTarget.filePath);
              } else {
                void copyTextToClipboard(fileTarget.displayPath);
              }
            }}
            className="cursor-pointer text-blue-600 hover:underline dark:text-blue-400"
          >
            {children}
          </a>
        );
      }
      return (
        <a href={href} className="text-blue-600 hover:underline dark:text-blue-400" target="_blank" rel="noopener noreferrer">
          {children}
        </a>
      );
    },
    p: ({ children }: { children?: React.ReactNode }) => <div className="mb-2 last:mb-0">{children}</div>,
    table: ({ children }: { children?: React.ReactNode }) => (
      <div className="my-2 overflow-x-auto">
        <table className="min-w-full border-collapse border border-gray-200 dark:border-gray-700">{children}</table>
      </div>
    ),
    thead: ({ children }: { children?: React.ReactNode }) => <thead className="bg-gray-50 dark:bg-gray-800">{children}</thead>,
    th: ({ children }: { children?: React.ReactNode }) => (
      <th className="border border-gray-200 px-3 py-2 text-left text-sm font-semibold dark:border-gray-700">{children}</th>
    ),
    td: ({ children }: { children?: React.ReactNode }) => (
      <td className="border border-gray-200 px-3 py-2 align-top text-sm dark:border-gray-700">{children}</td>
    ),
  };
}

function rehypeMentions(names: string[]) {
  return () => (tree: any) => {
    const walk = (node: any) => {
      if (!Array.isArray(node.children)) return;
      if (node.type === 'element' && (node.tagName === 'code' || node.tagName === 'pre')) return;
      node.children = node.children.flatMap((child: any) => {
        if (child.type !== 'text') { walk(child); return [child]; }
        const parts = splitMentions(child.value, names);
        if (!parts.some((part) => part.mention)) return [child];
        return parts.map((part) => (part.mention
          ? { type: 'element', tagName: 'span', properties: { className: MENTION_CLASS }, children: [{ type: 'text', value: part.text }] }
          : { type: 'text', value: part.text }));
      });
    };
    walk(tree);
  };
}

export function Markdown({ children, className, onFileOpen, mentionNames }: MarkdownProps) {
  const content = normalizeInlineCodeFences(String(children ?? ''));
  const remarkPlugins = useMemo(() => [remarkGfm, [remarkMath, { singleDollarTextMath: false }]] as any, []);
  const rehypePlugins = useMemo(() => [...(mentionNames ? [rehypeMentions(mentionNames)] : []), rehypeKatex], [mentionNames]);
  const components = useMemo(() => createMarkdownComponents(onFileOpen), [onFileOpen]);

  return (
    <div className={className}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        urlTransform={markdownUrlTransform}
        components={components as any}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
