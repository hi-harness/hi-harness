import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

function webUrl(value: string) {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
}

const fullNotes: Components = {
  a: ({ href, children }) =>
    href ? (
      <a href={href} rel="noreferrer">
        {children}
      </a>
    ) : (
      <>{children}</>
    ),
  img: ({ alt }) => alt || null,
};

const previewNotes: Components = {
  ...fullNotes,
  a: ({ children }) => <>{children}</>,
};

export function ReleaseNotes({ text, preview = false }: { text: string; preview?: boolean }) {
  return (
    <div className="release-notes-markdown">
      <Markdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        urlTransform={webUrl}
        components={preview ? previewNotes : fullNotes}
      >
        {text}
      </Markdown>
    </div>
  );
}
