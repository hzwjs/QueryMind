import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

const MarkdownTable: NonNullable<Components["table"]> = ({ node: _node, ...props }) => (
  <div className="table-wrap" tabIndex={0} role="region" aria-label="正文表格">
    <table {...props} />
  </div>
);

const CollapsedMarkdownTable: NonNullable<Components["table"]> = (props) => (
  <details className="answer-table">
    <summary aria-label="查看正文表格" />
    <MarkdownTable {...props} />
  </details>
);

const components: Components = {
  table: MarkdownTable,
  th: ({ node: _node, ...props }) => <th scope="col" {...props} />,
  a: ({ node: _node, href, ...props }) => href ? <a href={href} {...props} /> : <>{props.children}</>,
  // Rendering an answer must not fetch images from URLs supplied by the model.
  img: ({ alt }) => <>{alt}</>,
};
const collapsedComponents = { ...components, table: CollapsedMarkdownTable };
const remarkPlugins = [remarkGfm];

export function AnswerText({ text, collapseTables }: { text: string; collapseTables?: boolean }) {
  return <Markdown remarkPlugins={remarkPlugins} components={collapseTables ? collapsedComponents : components}>
    {text}
  </Markdown>;
}
