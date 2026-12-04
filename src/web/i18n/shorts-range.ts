// Copy of the Shorts step: range editing in the transcript column. Merged into `en` and `pl`; every English key has a Polish one.
export const shortsRangeEn = {
  "sr.title": "Range of the open short",
  "sr.start": "Start here",
  "sr.end": "End here",
  "sr.hint.none": "Click a word, then choose the start or the end.",
  "sr.hint.word": "Selected word: “{word}” ({time})",
} as const;

export const shortsRangePl: Record<keyof typeof shortsRangeEn, string> = {
  "sr.title": "Zakres otwartego shorta",
  "sr.start": "Zacznij tutaj",
  "sr.end": "Skończ tutaj",
  "sr.hint.none": "Kliknij słowo, potem wybierz początek albo koniec.",
  "sr.hint.word": "Wybrane słowo: „{word}” ({time})",
};
