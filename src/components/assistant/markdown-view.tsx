/**
 * Assistentens svar som säker markdown (markdown.ts): React-noder, aldrig HTML. Tal som inte
 * fanns i underlaget får en streckad understrykning och en text för skärmläsare. Tabeller
 * rullar i sidled i sin egen ruta. Inga hooks: används både i klientdelar och på servern.
 */

import Link from "next/link";
import { Fragment, type ReactNode } from "react";

import { cn } from "@/lib/cn";
import { extractNumbers } from "@/server/assistant/verify";

import { parseMarkdown, type Block, type Inline } from "./markdown";

function marked(text: string, unverified: ReadonlySet<string>, key: string): ReactNode {
  if (unverified.size === 0) return text;
  const tokens = extractNumbers(text).filter((t) => unverified.has(t));
  if (tokens.length === 0) return text;
  const pattern = new RegExp(
    `(${[...new Set(tokens)].map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`,
    "g",
  );
  return text.split(pattern).map((part, i) =>
    unverified.has(part) ? (
      <span key={`${key}-${i}`} className="ai-unv" title="Talet finns inte i underlaget">
        {part}
        <span className="sr-only"> (finns inte i underlaget)</span>
      </span>
    ) : (
      <Fragment key={`${key}-${i}`}>{part}</Fragment>
    ),
  );
}

function renderInline(
  nodes: readonly Inline[],
  unverified: ReadonlySet<string>,
  onLink: (() => void) | undefined,
  key = "i",
): ReactNode {
  return nodes.map((n, i) => {
    const k = `${key}.${i}`;
    switch (n.type) {
      case "text":
        return <Fragment key={k}>{marked(n.text, unverified, k)}</Fragment>;
      case "strong":
        return <strong key={k}>{renderInline(n.children, unverified, onLink, k)}</strong>;
      case "em":
        return <em key={k}>{renderInline(n.children, unverified, onLink, k)}</em>;
      case "code":
        return <code key={k}>{n.text}</code>;
      case "link":
        return (
          <Link key={k} href={n.href} prefetch={false} onClick={onLink}>
            {renderInline(n.children, unverified, onLink, k)}
          </Link>
        );
    }
  });
}

function renderBlock(
  b: Block,
  i: number,
  unverified: ReadonlySet<string>,
  onLink: (() => void) | undefined,
): ReactNode {
  const r = (nodes: readonly Inline[], k: string) => renderInline(nodes, unverified, onLink, k);
  switch (b.type) {
    case "p":
      return <p key={i}>{r(b.inline, `${i}`)}</p>;
    case "h":
      return (
        <p key={i} className="ai-h" role="heading" aria-level={b.level + 2}>
          {r(b.inline, `${i}`)}
        </p>
      );
    case "ul":
      return (
        <ul key={i}>
          {b.items.map((item, j) => (
            <li key={j}>{r(item, `${i}.${j}`)}</li>
          ))}
        </ul>
      );
    case "ol":
      return (
        <ol key={i} start={b.start}>
          {b.items.map((item, j) => (
            <li key={j}>{r(item, `${i}.${j}`)}</li>
          ))}
        </ol>
      );
    case "quote":
      return <blockquote key={i}>{r(b.inline, `${i}`)}</blockquote>;
    case "code":
      return (
        <pre key={i}>
          <code>{b.text}</code>
        </pre>
      );
    case "hr":
      return <hr key={i} />;
    case "table":
      return (
        // Egen ruta som rullar i sidled: sidan bredvid står still.
        <div key={i} className="ai-table" tabIndex={0} role="region" aria-label="Tabell">
          <table>
            <thead>
              <tr>
                {b.head.map((c, j) => (
                  <th key={j} scope="col" data-align={b.align[j]}>
                    {r(c, `${i}.h${j}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {b.rows.map((row, j) => (
                <tr key={j}>
                  {row.map((c, k) => (
                    <td key={k} data-align={b.align[k]}>
                      {r(c, `${i}.${j}.${k}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

export function MarkdownView({
  text,
  unverified = [],
  className,
  caret = false,
  onLink,
}: {
  text: string;
  unverified?: readonly string[];
  className?: string;
  /** Markören i slutet medan svaret strömmar. */
  caret?: boolean;
  /** Anropas när en länk i svaret trycks (t.ex. stäng panelen på telefonen). */
  onLink?: () => void;
}) {
  const set = new Set(unverified);
  const blocks = parseMarkdown(text);
  return (
    <div className={cn("ai-md", caret && "ai-md-caret", className)}>
      {blocks.map((b, i) => renderBlock(b, i, set, onLink))}
    </div>
  );
}
