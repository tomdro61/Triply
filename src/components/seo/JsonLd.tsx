interface JsonLdProps {
  data: Record<string, unknown>;
  /** Only when a page script updates this block by id (the /tools pages' #faq-ld). */
  id?: string;
}

/** "<" is written as \u003c, so no text in the data can close the script early. */
export function JsonLd({ data, id }: JsonLdProps) {
  return (
    <script
      id={id}
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, "\\u003c") }}
    />
  );
}
