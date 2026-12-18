# Third-party code and fonts in the Manual Cloud bundle

The Renderer Worker contains the files below, unmodified, as published on npm. Exact versions and
integrity hashes are in `pnpm-lock.yaml`. Both Workers also contain compiled npm packages, chiefly
Effect (MIT), Alchemy (Apache-2.0) and Better Auth (MIT), whose licence files are in
those packages.

## resvg (`@resvg/resvg-wasm` 2.6.2)

Mozilla Public License 2.0, as its `package.json` declares; the npm package carries no licence file. Text:
<https://www.mozilla.org/MPL/2.0/>. Source: <https://github.com/yisibl/resvg-js>. The MPL covers those files only. Whoever
distributes the bundle must say where their source is, as here.

## PDFium (`@embedpdf/pdfium` 2.15.1)

The renderer Worker draws PDF pages (`manual_read_pages`) with PDFium compiled to WebAssembly
(`pdfium.wasm`) and its Emscripten JavaScript, unmodified, as published on npm. PDFium is © the
PDFium Authors under the BSD 3-Clause licence (the "Copyright 2014 PDFium Authors" notice) and the
Apache License 2.0, both in the package's `LICENSE.pdfium`. The third-party libraries PDFium builds
in (FreeType, OpenJPEG, libpng, zlib, a JPEG decoder and Little CMS, as its sources ship them) are
under FreeType's FTL (chosen over its GPLv2 option), BSD-2-Clause, libpng, zlib, IJG/BSD and MIT
terms. The wrapper is © 2024 CloudPDF, Ji Chang, under the MIT licence (the package's `LICENSE`). Nothing in it is under the GPL or AGPL; MuPDF
(AGPL) is not used. Source: <https://github.com/embedpdf/embed-pdf-viewer/tree/main/packages/pdfium>
and <https://pdfium.googlesource.com/pdfium/>. Size: 4.6 MB of WebAssembly (2.1 MB compressed). The
renderer Worker with it is 9.04 MB raw and 3.95 MB gzipped (about 1.75 MB gzipped without it): under
Cloudflare's Worker size limit of 10 MB after compression on Workers Paid, and over the 3 MB of the Free
plan, where the renderer does not fit.

## Source Serif 4, regular and bold (version 4.005)

SIL Open Font License 1.1: the unmodified static TTFs (`SourceSerif4-Regular.ttf` and
`SourceSerif4-Bold.ttf`) may be bundled, embedded and redistributed with any software as long as
they are not sold by themselves and the licence accompanies them. Full licence text and pinned
source URLs / SHA-256 checksums: `src/render/fonts/source-serif-4/LICENSE.md` and
`src/render/fonts/source-serif-4/SOURCE.md`. Source:
<https://github.com/adobe-fonts/source-serif/tree/80d3f8894c09c937bebfa9011247d2e1c79fd6f4>.

## DejaVu Sans Mono, regular and bold (`dejavu-fonts-ttf` 2.37.3)

The Bitstream Vera and Arev licences: the fonts may be used, embedded and redistributed, also inside a
larger or commercial product, as long as this notice goes with them. They may not be sold by themselves,
and a modified font must take another name. Manual does not modify them. The part of the package's `LICENSE` that covers
these two files:

```text
Fonts are (c) Bitstream (see below). DejaVu changes are in public domain.
Glyphs imported from Arev fonts are (c) Tavmjong Bah (see below)


Bitstream Vera Fonts Copyright
------------------------------

Copyright (c) 2003 by Bitstream, Inc. All Rights Reserved. Bitstream Vera is
a trademark of Bitstream, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of the fonts accompanying this license ("Fonts") and associated
documentation files (the "Font Software"), to reproduce and distribute the
Font Software, including without limitation the rights to use, copy, merge,
publish, distribute, and/or sell copies of the Font Software, and to permit
persons to whom the Font Software is furnished to do so, subject to the
following conditions:

The above copyright and trademark notices and this permission notice shall
be included in all copies of one or more of the Font Software typefaces.

The Font Software may be modified, altered, or added to, and in particular
the designs of glyphs or characters in the Fonts may be modified and
additional glyphs or characters may be added to the Fonts, only if the fonts
are renamed to names not containing either the words "Bitstream" or the word
"Vera".

This License becomes null and void to the extent applicable to Fonts or Font
Software that has been modified and is distributed under the "Bitstream
Vera" names.

The Font Software may be sold as part of a larger software package but no
copy of one or more of the Font Software typefaces may be sold by itself.

THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF COPYRIGHT, PATENT,
TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL BITSTREAM OR THE GNOME
FOUNDATION BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, INCLUDING
ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL DAMAGES,
WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF
THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM OTHER DEALINGS IN THE
FONT SOFTWARE.

Except as contained in this notice, the names of Gnome, the Gnome
Foundation, and Bitstream Inc., shall not be used in advertising or
otherwise to promote the sale, use or other dealings in this Font Software
without prior written authorization from the Gnome Foundation or Bitstream
Inc., respectively. For further information, contact: fonts at gnome dot
org.

Arev Fonts Copyright
------------------------------

Copyright (c) 2006 by Tavmjong Bah. All Rights Reserved.

Permission is hereby granted, free of charge, to any person obtaining
a copy of the fonts accompanying this license ("Fonts") and
associated documentation files (the "Font Software"), to reproduce
and distribute the modifications to the Bitstream Vera Font Software,
including without limitation the rights to use, copy, merge, publish,
distribute, and/or sell copies of the Font Software, and to permit
persons to whom the Font Software is furnished to do so, subject to
the following conditions:

The above copyright and trademark notices and this permission notice
shall be included in all copies of one or more of the Font Software
typefaces.

The Font Software may be modified, altered, or added to, and in
particular the designs of glyphs or characters in the Fonts may be
modified and additional glyphs or characters may be added to the
Fonts, only if the fonts are renamed to names not containing either
the words "Tavmjong Bah" or the word "Arev".

This License becomes null and void to the extent applicable to Fonts
or Font Software that has been modified and is distributed under the
"Tavmjong Bah Arev" names.

The Font Software may be sold as part of a larger software package but
no copy of one or more of the Font Software typefaces may be sold by
itself.

THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL
TAVMJONG BAH BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.

Except as contained in this notice, the name of Tavmjong Bah shall not
be used in advertising or otherwise to promote the sale, use or other
dealings in this Font Software without prior written authorization
from Tavmjong Bah. For further information, contact: tavmjong @ free
. fr.

```
