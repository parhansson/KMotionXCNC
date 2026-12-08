# PDF text outlines

The web app ships PDF.js's `standard_fonts` assets and their licenses from the
installed `pdfjs-dist` package. Vite serves them in development and emits them
under `standard_fonts/` in production. The PWA precaches that directory, so
standard fonts are available offline once installation/caching has completed.

The importer retains PDF.js font data (`fontExtraProperties: true`) and parses
it with opentype.js. PDF.js-converted fonts use each glyph's `fontChar` mapping;
external TTF/OTF replacements use Unicode. Existing PDF advances and transforms
still determine placement and millimeter coordinates.

Library callers can supply `standardFontDataUrl` (an absolute URL with a trailing
slash, or an absolute directory path in Node). The web app resolves it relative
to the document base, supporting deployments in subdirectories.

Resolution order is PDF.js font data (embedded or standard replacement), the
caller-supplied font loader, the selected fallback font, then the built-in stroke
font. External replacements produce warnings. Standard fonts are PDF.js's free
substitutes, not guarantees of identical original outlines; verify geometry
before machining.

This does not add OS font discovery or general support for Type3 fonts, vertical
writing, or every composite/accent glyph variant.
