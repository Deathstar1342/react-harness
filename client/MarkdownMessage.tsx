import { useState, type ReactNode } from "react";
import { Check, Copy, ExternalLink, FileCode2 } from "lucide-react";

const FILE_PATH_PATTERN =
  /^(?:\.\/|\.\.\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.[A-Za-z0-9]{1,10}(?::\d+(?::\d+)?)?$/;

function cleanWorkspacePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed) || trimmed.startsWith("/")) {
    return null;
  }
  if (!FILE_PATH_PATTERN.test(trimmed)) return null;
  const withoutAnchor = trimmed.replace(/:\d+(?::\d+)?$/, "").replace(/^\.\//, "");
  if (!withoutAnchor || withoutAnchor.includes("..")) return null;
  return withoutAnchor;
}

function renderInline(
  text: string,
  onInspectFile?: (path: string) => void,
  keyPrefix = "in",
): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[([^\]\n]+)\]\(([^)\s]+)\)|\*[^*\s][^*\n]*\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${idx++}`;
    if (token.startsWith("`") && token.endsWith("`")) {
      const inner = token.slice(1, -1);
      const filePath = onInspectFile ? cleanWorkspacePath(inner) : null;
      if (filePath && onInspectFile) {
        nodes.push(
          <button
            key={key}
            type="button"
            className="md-code-pill md-file-pill"
            onClick={() => onInspectFile(filePath)}
            title={`Open ${filePath}`}
          >
            <FileCode2 size={12} />
            <code>{inner}</code>
          </button>,
        );
      } else {
        nodes.push(
          <code key={key} className="md-code-pill">
            {inner}
          </code>,
        );
      }
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={key}>
          {renderInline(token.slice(2, -2), onInspectFile, `${key}-b`)}
        </strong>,
      );
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const label = match[2];
      const href = match[3];
      const filePath = cleanWorkspacePath(href);
      if (filePath && onInspectFile) {
        const cleanLabel =
          label.startsWith("`") && label.endsWith("`")
            ? label.slice(1, -1)
            : label;
        nodes.push(
          <button
            key={key}
            type="button"
            className="md-file-link"
            onClick={() => onInspectFile(filePath)}
            title={`Open ${filePath}`}
          >
            <code>{cleanLabel}</code>
          </button>,
        );
      } else if (/^https?:\/\//i.test(href)) {
        nodes.push(
          <a
            key={key}
            className="md-external-link"
            href={href}
            target="_blank"
            rel="noopener noreferrer"
          >
            {label}
            <ExternalLink size={11} />
          </a>,
        );
      } else {
        nodes.push(<span key={key}>{label}</span>);
      }
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>);
    } else {
      nodes.push(token);
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="md-code-block">
      <div className="md-code-header">
        <span>{language || "code"}</span>
        <button
          type="button"
          className="md-copy-btn"
          aria-label="Copy code"
          onClick={() => {
            void navigator.clipboard?.writeText(code).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1600);
            });
          }}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function MarkdownMessage({
  content,
  onInspectFile,
}: {
  content: string;
  onInspectFile?: (path: string) => void;
}) {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = line.match(/^```([A-Za-z0-9_+.-]*)\s*$/);
    if (fence) {
      const lang = fence[1] ?? "";
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(
        <CodeBlock
          key={`b-${blockKey++}`}
          language={lang}
          code={codeLines.join("\n")}
        />,
      );
      continue;
    }

    if (/^(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line.trim())) {
      blocks.push(<hr key={`b-${blockKey++}`} className="md-hr" />);
      i++;
      continue;
    }

    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      const children = renderInline(heading[2], onInspectFile, `h-${blockKey}`);
      const key = `b-${blockKey++}`;
      if (level === 1) blocks.push(<h2 key={key} className="md-h1">{children}</h2>);
      else if (level === 2) blocks.push(<h3 key={key} className="md-h2">{children}</h3>);
      else blocks.push(<h4 key={key} className="md-h3">{children}</h4>);
      i++;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push(
        <blockquote key={`b-${blockKey++}`} className="md-quote">
          {renderInline(quoteLines.join(" "), onInspectFile, `q-${blockKey}`)}
        </blockquote>,
      );
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        let item = lines[i].replace(/^\s*[-*+]\s+/, "");
        i++;
        while (
          i < lines.length &&
          lines[i].trim() &&
          !/^\s*[-*+]\s+/.test(lines[i]) &&
          !/^\s*\d+\.\s+/.test(lines[i]) &&
          !/^(#{1,4}\s+|```)/.test(lines[i]) &&
          /^\s{2,}/.test(lines[i])
        ) {
          item += " " + lines[i].trim();
          i++;
        }
        items.push(item);
      }
      blocks.push(
        <ul key={`b-${blockKey++}`} className="md-list">
          {items.map((item, idx) => (
            <li key={idx}>
              {renderInline(item, onInspectFile, `ul-${blockKey}-${idx}`)}
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        let item = lines[i].replace(/^\s*\d+\.\s+/, "");
        i++;
        while (
          i < lines.length &&
          lines[i].trim() &&
          !/^\s*\d+\.\s+/.test(lines[i]) &&
          !/^\s*[-*+]\s+/.test(lines[i]) &&
          !/^(#{1,4}\s+|```)/.test(lines[i]) &&
          /^\s{2,}/.test(lines[i])
        ) {
          item += " " + lines[i].trim();
          i++;
        }
        items.push(item);
      }
      blocks.push(
        <ol key={`b-${blockKey++}`} className="md-list md-ordered">
          {items.map((item, idx) => (
            <li key={idx}>
              {renderInline(item, onInspectFile, `ol-${blockKey}-${idx}`)}
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i]) &&
      !/^(#{1,4})\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^(?:-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    blocks.push(
      <p key={`b-${blockKey++}`} className="md-paragraph">
        {paraLines.map((pLine, pIdx) => (
          <span key={pIdx}>
            {pIdx > 0 && <br />}
            {renderInline(pLine, onInspectFile, `p-${blockKey}-${pIdx}`)}
          </span>
        ))}
      </p>,
    );
  }

  return <div className="md-prose">{blocks}</div>;
}
