# Tool pages (`/tools`)

`src/data/tools/*.ts` is generated. Never edit it by hand: change the source and rebuild.

| Folder | Holds |
|---|---|
| `source/*.html` | The 20 tool pages and the hub |
| `source/data/` | The airport data the pages use, made from the blog engine's airport files |
| `source/build/` | The scripts that fill the pages from the data and check them |
| `convert.mjs` | Turns `source/*.html` into `src/data/tools/*.ts` |

## Change a fact, a price or a lot

1. Edit the airport's file in `scripts/blog-engine/data/airports/`, or a page's text in `source/`.
2. From `scripts/tool-pages/source/`, in bash:

   ```bash
   node build/make-data.js      # airport files -> data/*.json
   bash build/rebuild-all.sh    # data -> pages, then the quality checks
   ```

3. From the repo root: `node scripts/tool-pages/convert.mjs`
4. Commit the source and `src/data/tools/` together.

The rebuild needs Node, Python and Google Chrome (it runs headless for some pages).

`make-data.js` reads the airport files of this checkout, and stops if they lack `sourcesChecked` (added by PR 234). Set `AIRPORTS_DIR` to use another folder.

## Checks that write nothing

- `node scripts/tool-pages/convert.mjs --check`: exits 1 if `src/data/tools` isn't what the sources produce.
- `node build/make-data.js --check` (from `source/`): exits 1 if the data isn't what the airport files produce.

## Rates left out on purpose

`LEFT_OUT` and `READ_RATE` in `source/build/make-data.js` list each on-airport rate that is skipped or read
from text, with the reason.

## Indexing

`TOOLS_ROBOTS` in `src/lib/tools/registry.ts` keeps every tool page `noindex, follow`.
