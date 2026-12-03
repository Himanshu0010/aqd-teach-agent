// A tiny, safe Markdown subset for the instructions: headings, paragraphs, numbered and bulleted lists
// (one level of nesting), **bold**, `code` and {{input_name}} tokens. Pure functions: no HTML, no DOM.

export type Inline =
  | { type: "text"; text: string }
  | { type: "bold"; children: Inline[] }
  | { type: "code"; text: string }
  | { type: "token"; name: string };

export type ListItem = { inline: Inline[]; sub?: List };
/** `start` is the number of the first item of an ordered list (the markup's `start` attribute); absent means 1. */
export type List = { ordered: boolean; items: ListItem[]; start?: number };

export type Block =
  | { type: "heading"; level: 1 | 2 | 3 | 4; inline: Inline[] }
  | { type: "paragraph"; inline: Inline[] }
  | ({ type: "list" } & List);

const TOKEN = /^\{\{([a-z][a-z0-9_]{0,39})\}\}/;

export function parseInline(src: string): Inline[] {
  const out: Inline[] = [];
  let buf = "";
  const flush = () => {
    if (buf) out.push({ type: "text", text: buf });
    buf = "";
  };
  let i = 0;
  while (i < src.length) {
    const rest = src.slice(i);
    if (rest.startsWith("`")) {
      const end = src.indexOf("`", i + 1);
      if (end > i + 1) {
        flush();
        out.push({ type: "code", text: src.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    if (rest.startsWith("**")) {
      const end = src.indexOf("**", i + 2);
      if (end > i + 2) {
        flush();
        out.push({ type: "bold", children: parseInline(src.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }
    const tok = TOKEN.exec(rest);
    if (tok) {
      flush();
      out.push({ type: "token", name: tok[1] });
      i += tok[0].length;
      continue;
    }
    buf += src[i];
    i++;
  }
  flush();
  return out;
}

const HEADING = /^(#{1,4})\s+(.*\S)\s*$/;
const LIST_ITEM = /^(\s*)(?:(\d+)[.)]|[-*+])\s+(.*)$/;

export function parseMarkdown(src: string): Block[] {
  const blocks: Block[] = [];
  let para: string[] = [];
  let list: List | undefined;
  let lastItem: ListItem | undefined;
  let baseIndent = 0;

  const endPara = () => {
    if (para.length) blocks.push({ type: "paragraph", inline: parseInline(para.join(" ")) });
    para = [];
  };
  const endList = () => {
    list = undefined;
    lastItem = undefined;
  };

  for (const raw of src.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n")) {
    if (!raw.trim()) {
      endPara();
      // A blank line does not end a list: "1. a\n\n2. b" is one list.
      continue;
    }
    const h = HEADING.exec(raw);
    if (h) {
      endPara();
      endList();
      blocks.push({ type: "heading", level: h[1].length as 1 | 2 | 3 | 4, inline: parseInline(h[2]) });
      continue;
    }
    const m = LIST_ITEM.exec(raw);
    if (m) {
      endPara();
      const indent = m[1].length;
      const ordered = m[2] !== undefined;
      const item: ListItem = { inline: parseInline(m[3]) };
      const start = ordered ? Number(m[2]) : undefined;
      if (list && lastItem && indent >= baseIndent + 2) {
        lastItem.sub ??= { ordered, items: [], ...(start !== undefined && start !== 1 ? { start } : {}) };
        lastItem.sub.items.push(item);
      } else if (list && list.ordered === ordered) {
        list.items.push(item);
        lastItem = item;
      } else {
        const block = { type: "list" as const, ordered, items: [item], ...(start !== undefined && start !== 1 ? { start } : {}) };
        blocks.push(block);
        list = block;
        lastItem = item;
        baseIndent = indent;
      }
      continue;
    }
    // Plain line: continues the last list item if indented, otherwise a paragraph line.
    if (list && lastItem && /^\s+/.test(raw) && !para.length) {
      lastItem.inline.push({ type: "text", text: " " }, ...parseInline(raw.trim()));
      continue;
    }
    endList();
    para.push(raw.trim());
  }
  endPara();
  return blocks;
}
