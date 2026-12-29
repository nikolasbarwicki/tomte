import { memo } from "react";
import { defaultRemarkPlugins, Streamdown, type Components } from "streamdown";

/** An image is its description: loading one would tell the server in its address that the owner reads the message. */
const COMPONENTS: Components = {
  img: ({ alt }) => <span className="text-muted-foreground">[image{alt ? `: ${alt}` : ""}]</span>,
};

/** The parts of a Markdown syntax tree node this file reads. */
interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

/** Markdown that renders as nothing, or away from where it was written: HTML with its comments, and what links and footnotes refer to. */
const HIDING = new Set(["html", "definition", "footnoteDefinition", "footnoteReference"]);
/** The nodes whose children are blocks, where text needs a paragraph of its own. */
const HOLDS_BLOCKS = new Set(["root", "blockquote", "listItem"]);

/** Shows what Markdown would hide as the characters it was written with. */
const showHidden = () => (tree: MarkdownNode, file: { toString(): string }) => {
  const source = file.toString();
  const visit = (parent: MarkdownNode) => {
    if (!parent.children) return;
    parent.children = parent.children.map((node) => {
      if (!HIDING.has(node.type)) {
        visit(node);
        return node;
      }
      const { start, end } = node.position ?? {};
      const text = { type: "text", value: source.slice(start?.offset, end?.offset) };
      return HOLDS_BLOCKS.has(parent.type) ? { type: "paragraph", children: [text] } : text;
    });
  };
  visit(tree);
};

const REMARK_PLUGINS = [...Object.values(defaultRemarkPlugins), showHidden];

/**
 * Markdown that can quote other people's text, such as Google's approval message about a mail. It loads nothing from the network, a
 * link shows its address and asks before it opens, and HTML, its comments, link definitions and footnotes are shown as they were written.
 */
export const UntrustedMarkdown = memo(function UntrustedMarkdown({ text }: { text: string }) {
  return (
    <Streamdown mode="static" components={COMPONENTS} remarkPlugins={REMARK_PLUGINS}>
      {text}
    </Streamdown>
  );
});
