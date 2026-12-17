import { Children, cloneElement, isValidElement, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { InlineSensitiveSpan } from "./InlineSensitiveSpan";
import {
  replaceInlineSensitiveWithPlaceholders,
  SENSITIVE_PLACEHOLDER_SPLIT_RE,
  type SensitivePlaceholderItem
} from "./inlineSensitiveMarkdown";

function hydrateSensitiveChildren(
  children: ReactNode,
  items: Map<string, SensitivePlaceholderItem>,
  keyPrefix: string
): ReactNode {
  if (items.size === 0) return children;
  return Children.map(children, (child, childIndex) => {
    if (typeof child === "string") {
      if (!child.includes("ORGOPSSENSITIVE")) return child;
      const chunks = child.split(SENSITIVE_PLACEHOLDER_SPLIT_RE);
      if (chunks.length === 1) return child;
      return chunks.map((chunk, chunkIndex) => {
        const entry = items.get(chunk);
        if (!entry) return chunk;
        return (
          <InlineSensitiveSpan
            key={`${keyPrefix}-${childIndex}-${chunkIndex}-${entry.token}`}
            value={entry.value}
            label={entry.label}
          />
        );
      });
    }
    if (isValidElement<{ children?: ReactNode }>(child) && child.props.children !== undefined) {
      return cloneElement(child, {
        children: hydrateSensitiveChildren(child.props.children, items, `${keyPrefix}-${childIndex}`)
      });
    }
    return child;
  });
}

export function SensitiveMarkdown({ text, keyPrefix }: { text: string; keyPrefix: string }) {
  const { text: placeholderMarkdown, items } = replaceInlineSensitiveWithPlaceholders(text);
  const wrap = (Tag: keyof JSX.IntrinsicElements, extraProps?: Record<string, unknown>) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ({ node: _node, children, ...props }: any) => {
      const El = Tag as any;
      return (
        <El {...props} {...extraProps}>
          {hydrateSensitiveChildren(children, items, `${keyPrefix}-${Tag}`)}
        </El>
      );
    };

  const components: Components = {
    a: wrap("a", { target: "_blank", rel: "noreferrer" }),
    p: wrap("p"),
    li: wrap("li"),
    td: wrap("td"),
    th: wrap("th"),
    blockquote: wrap("blockquote"),
    code: wrap("code"),
    strong: wrap("strong"),
    em: wrap("em"),
    del: wrap("del"),
    h1: wrap("h1"),
    h2: wrap("h2"),
    h3: wrap("h3"),
    h4: wrap("h4"),
    h5: wrap("h5"),
    h6: wrap("h6")
  };

  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={components}
    >
      {placeholderMarkdown}
    </ReactMarkdown>
  );
}
