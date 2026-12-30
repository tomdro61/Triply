/**
 * A tool page's stylesheet: the generated CSS (every selector under
 * `.tool-page`) plus one rule of site chrome. The standalone pages had no
 * fixed header, so their scrollIntoView and #anchor targets would land under
 * the navbar; scroll padding on the page while a tool is on it adds the
 * navbar's height to every such scroll.
 */
const NAVBAR_OFFSET = "html:has(.tool-page){scroll-padding-top:5rem}";

export function ToolPageStyle({ css }: { css: string }) {
  return <style dangerouslySetInnerHTML={{ __html: `${NAVBAR_OFFSET}\n${css}` }} />;
}
