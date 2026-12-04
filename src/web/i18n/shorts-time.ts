// Copy of the time and stage words of the Shorts step (render stages, "about 0:25", "a few seconds left"). Merged into `en` and `pl`.
export const shortsTimeEn = {
  "sh.stage.queued": "Queued",
  "sh.stage.loudness": "Levelling loudness",
  "sh.stage.encode": "Building the video {percent}%",
  "sh.stage.save": "Saving the file",
  "sh.stage.prepare": "Preparing the preview {percent}%",
  "sh.eta.left": "about {time} left",
  "sh.eta.few": "a few seconds left",
  "sh.eta.start": "starts in about {time}",
  "sh.eta.elapsed": "running for {time}",
  "sh.eta.estimate": "Takes about {time} on the server",
  "sh.eta.ahead": "ahead of it: {count}",
  "sh.render.again": "Render again · about {time}",
  "sh.prepare.button": "Prepare preview · about {time}",
} as const;

export const shortsTimePl: Record<keyof typeof shortsTimeEn, string> = {
  "sh.stage.queued": "W kolejce",
  "sh.stage.loudness": "Wyrównuję głośność",
  "sh.stage.encode": "Składam wideo {percent}%",
  "sh.stage.save": "Zapisuję plik",
  "sh.stage.prepare": "Przygotowuję podgląd {percent}%",
  "sh.eta.left": "zostało ok. {time}",
  "sh.eta.few": "jeszcze kilka sekund",
  "sh.eta.start": "start za ok. {time}",
  "sh.eta.elapsed": "trwa {time}",
  "sh.eta.estimate": "Zajmie ok. {time} na serwerze",
  "sh.eta.ahead": "przed nim: {count}",
  "sh.render.again": "Renderuj ponownie · ok. {time}",
  "sh.prepare.button": "Przygotuj podgląd · ok. {time}",
};
