# Studio pictures

This folder holds the backgrounds of the five shared virtual studios (`loft`, `library`, `terrace`, `nightclub`, `gallery`). Each studio has five seat pictures `0.webp` to `4.webp` (1280x720, the same room seen from five seats) and five picker thumbnails `thumb-0.webp` to `thumb-4.webp` (320x180).

Regenerate everything with `node scripts/studios/render.mjs`. The script describes each room as layered elements with a world position and depth, projects them for every seat, rasterises the SVG with headless Chromium through Playwright and encodes WebP with ffmpeg. Set `PLAYWRIGHT_BROWSERS_PATH` if the Chromium build is not in the default location. A run takes well under a minute and prints a one-line summary.

The pictures are original work rendered in code by that generator. They are released under the repository licence (MIT) and contain no third-party assets, no photographs and no output of image generation models.
