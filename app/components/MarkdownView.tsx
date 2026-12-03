import type { ReactNode } from "react";
import { parseMarkdown, type Block, type Inline, type List } from "./markdown";

// Renders the tiny Markdown subset from ./markdown as React elements. No HTML is ever injected.

function inline(nodes: Inline[]): ReactNode[] {
  return nodes.map((n, i) => {
    switch (n.type) {
      case "text":
        return n.text;
      case "bold":
        return <strong key={i}>{inline(n.children)}</strong>;
      case "code":
        return <code key={i}>{n.text}</code>;
      case "token":
        return (
          <span key={i} className="pv-token" title="Filled in from the input when it runs">
            {n.name}
          </span>
        );
    }
  });
}

function list(l: List, key?: number): ReactNode {
  const items = l.items.map((it, i) => (
    <li key={i}>
      {inline(it.inline)}
      {it.sub && list(it.sub)}
    </li>
  ));
  return l.ordered ? (
    <ol key={key} start={l.start}>
      {items}
    </ol>
  ) : (
    <ul key={key}>{items}</ul>
  );
}

function block(b: Block, i: number): ReactNode {
  switch (b.type) {
    case "heading": {
      const Tag = `h${Math.min(b.level + 2, 6)}` as "h3" | "h4" | "h5" | "h6";
      return <Tag key={i}>{inline(b.inline)}</Tag>;
    }
    case "paragraph":
      return <p key={i}>{inline(b.inline)}</p>;
    case "list":
      return list(b, i);
  }
}

export default function Markdown({ source }: { source: string }) {
  return <div className="pv-md">{parseMarkdown(source).map(block)}</div>;
}
