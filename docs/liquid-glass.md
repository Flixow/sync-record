# Liquid Glass in the call family

The stage, the pre-join screen and the lobby use a glass material in the spirit of Apple's Liquid Glass (June 2025). The decision is in ADR 0001 D16; this page holds the numbers.

Sources read: Apple Newsroom, "Apple introduces a delightful and elegant new software design" (9 June 2025); the Human Interface Guidelines page "Materials"; the developer article "Adopting Liquid Glass". Nothing is copied from Apple: no SF Symbols, no SF Pro, no Apple icons. The icon set and the Geist fonts are the ones the app already had.

## What the material is made of (tokens in `:root`, scope `.shell[data-call="true"]`)

| Apple property | How it is reproduced here |
| --- | --- |
| Translucent layer above content, a functional layer for controls and navigation (Newsroom, HIG) | Pictures fill the stage; the islands, the dock, the panel card, popovers, notices, name chips and the presenter bar are glass above them. Since S-1127 (floating glass, below) every one of them floats over a picture and uses the no-blur variant; the tables in this section are the D16 measurement and are kept as its record. |
| Blur and luminosity adjustment of the content behind (HIG "regular" variant) | `backdrop-filter: blur() saturate(1.8) brightness(0.72)` (`--glass-filter`), 11.7px, 6px on narrow screens. |
| Colour informed by the surroundings, light and dark (Newsroom) | A dark glass token set (`--glass-dark-*`) beside the light one. The set is chosen by `data-call`, not by the content behind: the stage is always dark. |
| Specular highlights, edge light (Newsroom) | A 1px masked gradient ring on `::after` plus an inner top highlight. It is static: the browser has no light source. |
| Depth: inner and outer shadow | `--glass-shadow` (outer, two layers) and an inset highlight. |
| Concentric shapes (Newsroom, Adopting) | Radius tokens: tile 24px, small tile 18px, popover 26px, drawer 30px; a chip inside a tile is the tile radius minus its inset, a menu item is the popover radius minus its padding. |
| Tinted controls (Adopting, "judicious use of colour") | Mute and camera off use the danger tint, share and the open panel the brand tint, leave the strong danger tint, Start take the brand tint; Stop take and the other primary and danger buttons are tinted gradients. |
| Sparing use (HIG) | Glass is only on the functional layer; the content layer (tiles) is not glass. |
| Reduced transparency, increased contrast (HIG, Adopting) | `prefers-reduced-transparency`, `prefers-contrast: more` and `forced-colors` replace the blur with a solid surface for every glass class and notice; `prefers-reduced-motion` stops the new transitions and the live pulse. |

## What a browser cannot do (not reproduced)

- **Refraction and lensing.** The material "reflects and refracts its surroundings". CSS `backdrop-filter` blurs; it does not bend the picture behind. An SVG displacement filter inside `backdrop-filter: url()` can fake it, but it works in Chrome only, needs one displacement map per shape size (a same-origin image under `style-src 'self'`), and runs on every video frame. It was not shipped.
- **Real-time light response.** Apple's highlights move with the device. Ours are fixed.
- **Colour adapting to the content behind in real time.** The set is fixed to dark; only the blur and brightness follow the picture.
- **Morphing** between a button and its menu or popover, and the shrinking tab bar. A popover opens as a separate sheet.
- **Clear variant over media.** HIG suggests a clear material over photos and video with a 35% dark dimming layer when the content is bright. Here every surface that floats over the pictures (name chips, notices, REC pill, take chip, status chips, presenter bar, pin) is 88% dark and not blurred (see Performance); the contrast target (4.5:1 over pure white) needs it.

## Contrast (measured)

Method: a Playwright spec (not kept) with both cameras a solid white tile, then solid black (`--use-file-for-fake-video-capture`), a take running, host muted, 1280x800, Chrome 156. For each element the background pixel is read from a screenshot inside the element (left padding) and the text or icon colour from `getComputedStyle`, composited over it. WCAG 2.x relative luminance.

| Surface | Text, white tile | Text, black tile | Icon | Edge or border |
| --- | --- | --- | --- | --- |
| Name chip on a tile | 6.00 | 11.88 | | 6.9 / 7.0 |
| REC pill | 8.27 | 8.27 | | 7.0 |
| Take chip | 10.45 | 10.45 | | 5.5 |
| Toolbar capsule | 12.27 | 12.27 | 12.27 | 6.5 |
| Mute button (off, red) | 6.22 | 6.22 | 6.22 | 3.4 |
| Leave button | 6.34 | 6.34 | 6.34 | 4.5 |
| Stop take button | 5.66 | 5.66 | | 6.1 |
| Clap card over a tile (the notices float over the pictures the same way) | 4.72 | 20.07 | | 8.3 |
| Popover (sound) | 10.30 | 10.62 | | 2.8 / 8.4 |
| Drawer | 17.07 | 17.07 | | 9.0 |
| Drawer field border | 11.56 | | | 6.7 |
| Drawer button border | 12.42 | | | 7.1 |
| Muted text in the drawer | 9.88 | 9.88 | | |

All text is at least 4.72:1, all icons at least 6.2:1, field and button borders at least 6.7:1. The 1px glass rim of a surface (not a control border) is decorative; where it is the only mark of a surface it is above 5:1 except the popover rim over a white tile (2.8:1), where the 10:1 dark body already separates it from the picture. The toolbar and the drawer do not sit over pictures in a wide window, so their numbers do not depend on the tile. Tuning that came out of the measurement: the tint over live video went from 52% to 80% (the first value gave 3.5:1 for the clap card and 4.1:1 for a name chip over white), and the button border from 40% to 56% white (2.8:1 before). The table was measured at 80%; a review then found text of a name chip showing through a notice, so the tint was raised to 88% and the set of no-blur surfaces widened (REC pill, take chip, status chips, presenter bar, pin, the narrow drawer). Both changes only darken the glass behind text, so the ratios can only go up; they were not measured again.

Focus: a white 2px outline plus a dark 2px gap ring on every focusable element in the family. Touch targets: toolbar buttons 44px, `.btn` 44px in the family, the notice close button 44px, the pin 40px with a mouse and 44px on a touch screen (`pointer: coarse`).

## Performance

Setup: 4 participants with a camera each (960x540, 15 fps, procedural scene) and one shared screen, Chrome 156 headless on a CPU-only VPS (software GL, so the GPU process is saturated at about 100% in every variant, a worst case), 1280x800, take running, three 10 s windows per session, requestVideoFrameCallback on the first playing video, `getVideoPlaybackQuality`, CDP `Performance.getMetrics` and `SystemInfo.getProcessInfo`. The frame rate rises with the window index in every session (warm-up), so runs are compared by position.

| Build | rVFC fps, windows 1 / 2 / 3 (two sessions) | Dropped frames | GPU process CPU | Main thread busy |
| --- | --- | --- | --- | --- |
| Before (4e736f6) | 11.6 / 24 / 34.5 and 11.9 / 25.2 / 35.7; again 11.8 / 25.8 / 35.7 and 12.8 / 26.2 / 33.6 | 61 to 67% | 93 to 101% | 4.7 to 8.2% |
| Blur on everything | 7.7 / 12.2 / 23.7 and 5.7 / 13.6 / 21.9 | 67 to 69% | 94 to 99% | 4.8 to 7.2% |
| Blur off on everything (CSS override) | 11.2 / 25.2 / 37.2 | 61 to 63% | 84 to 94% | 6.6 to 8.9% |
| Blur off on notices only | 8.2 / 19 / 31.5 | 67 to 69% | 86 to 100% | 4.2 to 6.8% |
| **Measured build (no blur on name chips and notices)** | 10.9 / 23 / 35.7 and 10.5 / 20.8 / 33 | 65 to 68% | 94 to 104% | 5.9% median |

The cost is the backdrop blur over playing video, in the GPU process; layout, style and script time did not change. With blur on the name chips and the notices the frame rate was about half of the baseline. The measured build cuts the blur on exactly those surfaces (they stay glass-looking through the tint, sheen and rim) and is within run noise of the baseline (26.0 against 21.9 median fps; the paired windows are 11.8 against 10.9, 25.8 against 23.0, 35.7 against 35.7). After the review the same cut was applied to the other surfaces that can float over a picture (REC pill, take chip, status chips, presenter bar, pin, the narrow drawer); that only removes blur, and the performance run was not repeated. What stays blurred does not sit on a playing picture in a wide window: the toolbar capsules (below the pictures), the drawer (beside them), and the popovers, which are open for a moment. In a narrow window the toolbar is below the pictures too. The blur is 6px on narrow screens and no blur radius is animated.

Not measured: a real GPU, Safari, Firefox, a weak laptop. A GPU rasterises a small blur cheaply, so the software-GL numbers are expected to be the worse case; this is an inference.

## Floating glass (S-1127, direction B)

The call and the pre-join screen were redrawn as floating islands over a full-bleed picture (ADR 0001, D16 amendment). Material rules that changed:

- **No blur inside the stage.** The dock, the panel card, the status island, the top left islands, the lane list, the invite card and the popovers all sit over a playing picture now, so the stage sets `--glass-filter: none` and an 88% dark tint for every glass surface in it. Only the pre-join form blurs: it sits on the dark scene beside the picture, never over it. A measurement script checks every element with a computed `backdrop-filter` against every `<video>` rectangle: zero overlaps in the lobby, alone with notices, two people, a take with notices, the panel open and four people, at 1440x900 and 390x844.
- **Solid fallbacks.** `prefers-reduced-transparency`, `prefers-contrast: more` and `forced-colors` draw every new surface (islands, lane chip and list, dock, take buttons, panel card and tabs, invite card, pre-join form) solid.
- **Touch.** Under `pointer: coarse` every chip and small button of the islands is at least 44px (lane chip, the island's "Start take", panel tabs, the brand link and the language buttons, the close buttons, the copy-link button, the dock carets, the pre-join check boxes with their labels); the dock items are 58px, on a phone 56px high and 56px or wider (measured at 390px). The measurement script emulates a coarse pointer and lists every visible control under 44px on a side: none, in every state above.
- **Text over pictures.** A script paints every picture (each `<video>`) solid white and then solid black, takes a screenshot, and for every text node over a picture reads the background at five points of each line box and composites the computed text colour over it (WCAG 2.x). A line counts only where the topmost element at its centre column is the text's own, so lines covered by another surface or scrolled out of a panel are skipped. Lowest ratio per state, white picture / black picture:

  | State | 1440x900 | 390x844 | Lines over a picture (1440) |
  | --- | --- | --- | --- |
  | Lobby | 5.17 / 5.17 | 5.17 / 5.17 | 3 |
  | Alone, notices | 4.81 / 4.81 | 4.88 / 4.88 | 24 |
  | Alone, lane open | 4.81 / 4.81 | 4.88 / 4.88 | 31 |
  | Two people, take | 4.72 / 5.17 | 5.17 / 5.17 | 22 |
  | Notices during a take | 4.59 / 5.17 | 5.17 / 5.17 | 24 |
  | Notices during a take, lane open | 4.59 / 5.17 | 5.17 / 5.17 | 34 |
  | Panel open | 4.59 / 5.17 | 4.98 / 5.17 | 52 |
  | Four people, guest | 4.72 / 5.17 | 5.17 / 5.17 | 24 |
  | Four people, host | 4.72 / 5.17 | 5.17 / 5.17 | 25 |

  No line is under 4.5:1. The lowest are the red "REC" over a white picture (4.59) and the white "Rozpocznij ujęcie" on its blue button (4.81). The panel's inactive tab read 4.47:1 with `--muted` on the lighter tab track and was raised to `#e2e8f0`.

- **Performance.** The D16 setup could not be rebuilt one to one: on this VPS four pages with playing pictures in one headless browser starve each other. The run here puts the measured host page alone in one browser (its own fake camera) and the three guests (960x540, 15 fps procedural y4m) in another; one guest shares a screen; a take runs; 1280x800; three 10 s windows per session, two sessions per build per round, four rounds with the builds interleaved (base `18cdc26`), 24 windows per build. The frame rate is counted with `requestVideoFrameCallback` on every playing picture (bounded by the 15 fps sources); "largest picture" is the shared screen in both builds. The GPU process figure comes from the last rounds only (12 and 18 windows): the first rounds read the wrong process type.

| Build | rVFC fps, largest picture, median (mean) | rVFC fps, all pictures, median | Dropped frames, median (max) | GPU process CPU, median | Main thread busy, median (max) |
| --- | --- | --- | --- | --- | --- |
| Base `18cdc26` | 7.3 (7.2) | 10.6 | 7.4% (26.7%) | 30% | 16.9% (59.4%) |
| Floating glass | 9.1 (9.0) | 12.2 | 1.5% (3.9%) | 16% | 16.8% (34.2%) |

  The floating layout is not slower than the base on any figure: more frames shown, fewer dropped, the GPU process at about half (nothing blurs over or beside a picture any more, the base blurs its toolbar, drawer and popovers), the main thread the same at the median. Not measured: a real GPU, Safari, Firefox, a weak laptop. The numbers are not comparable with the D16 table above (different setup); compare the two rows here.

## Light pages

The home page is pixel-identical to before (cmp). The editor screenshot at 1440x900 differs only in the preview position slider (timing). The light glass recipe on `.topbar`, `.hero`, `.card` is unchanged; it now reads the same tokens.
