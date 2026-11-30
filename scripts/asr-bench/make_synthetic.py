#!/usr/bin/env python3
"""Deterministic synthetic Polish two-speaker fixture for the ASR bench, made with espeak-ng.

Two voices alternate sentence by sentence; each speaker gets its own track (as SyncRecord records them) and a reference text
written from the exact sentences. Also writes per-track sentence spans (exact, known by construction) and a manifest.json for bench.py.

This is TTS: it checks speed, memory and plumbing. It says nothing about the WER of real voices.

usage: make_synthetic.py --out DIR [--sentences 40 | --minutes M] [--quiet-db N] [--seed 7]
Needs espeak-ng and ffmpeg on PATH and numpy + soundfile in the Python.
"""
import argparse
import json
import random
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf

SR = 16000

# Plain conversation-like Polish, no digits (so the reference needs no number normalisation). A takes the even entries, B the odd ones.
SENTENCES = [
    "Dzień dobry, cieszę się, że udało nam się dzisiaj spotkać.",
    "Dzień dobry, mnie również bardzo miło, możemy zaczynać nagranie.",
    "Chciałbym zacząć od tego, jak w ogóle wpadłeś na pomysł tego projektu.",
    "To była długa historia, ale wszystko zaczęło się od zwykłej rozmowy ze znajomym.",
    "Mieszkałem wtedy w małym mieszkaniu i pracowałem głównie wieczorami.",
    "Pamiętam, że pierwszą wersję napisałem w kilka tygodni, zupełnie bez planu.",
    "Czy ktoś ci w tym pomagał, czy robiłeś wszystko sam od początku do końca?",
    "Na początku sam, potem dołączyła do mnie koleżanka, która świetnie zna się na projektowaniu.",
    "To musiało być bardzo ciekawe doświadczenie dla was obojga.",
    "Tak, nauczyliśmy się mnóstwa rzeczy, choć nie wszystko poszło zgodnie z planem.",
    "Co było największym problemem w pierwszych miesiącach pracy?",
    "Największym problemem był brak czasu i ciągłe zmiany wymagań.",
    "Rozumiem, że klienci często zmieniali zdanie w ostatniej chwili.",
    "Zdarzało się to prawie co tydzień, ale z czasem nauczyliśmy się na to reagować.",
    "Jak wyglądał wtedy wasz zwykły dzień od rana do wieczora?",
    "Zaczynaliśmy od krótkiego spotkania, potem każdy pracował nad swoją częścią zadań.",
    "Czy używaliście jakichś specjalnych narzędzi do organizowania pracy?",
    "Najczęściej zwykłej tablicy z karteczkami i wspólnego kalendarza w internecie.",
    "Brzmi prosto, a jednak podobno rzadko kto tak robi na początku.",
    "Prostota naprawdę pomaga, bo nikt nie traci czasu na uczenie się skomplikowanych programów.",
    "Wróćmy na chwilę do tematu pieniędzy, bo wielu słuchaczy o to pyta.",
    "Przez pierwszy rok prawie nic nie zarabialiśmy, żyliśmy z oszczędności.",
    "To wymaga odwagi, zwłaszcza kiedy w domu czeka rodzina.",
    "Moja żona bardzo mnie wspierała, chociaż czasem miała wątpliwości.",
    "Co sprawiło, że mimo wszystko nie zrezygnowałeś w trudnych momentach?",
    "Chyba upór i to, że widziałem pierwsze osoby, którym to naprawdę pomagało.",
    "Pamiętasz pierwszą wiadomość od zadowolonego użytkownika?",
    "Oczywiście, przyszła w środku nocy i przeczytałem ją chyba dziesięć razy.",
    "Tego rodzaju chwile dają ogromną energię do dalszej pracy.",
    "Zdecydowanie, a potem przychodzą kolejne wyzwania i trzeba je rozwiązywać na bieżąco.",
    "Jak dzisiaj oceniasz decyzje, które podjąłeś wtedy w pośpiechu?",
    "Część była dobra, część kosztowała nas sporo nerwów i pieniędzy.",
    "Możesz podać jakiś przykład błędu, którego nie powtórzyłbyś drugi raz?",
    "Za wcześnie zatrudniliśmy trzy osoby, zanim mieliśmy stałych klientów.",
    "To częsty błąd, widzę go u wielu młodych firm.",
    "Dlatego dzisiaj najpierw sprawdzamy, czy ktoś naprawdę chce za to zapłacić.",
    "A jak z perspektywy czasu wygląda wasza współpraca z zagranicznymi partnerami?",
    "Jest łatwiej, niż myśleliśmy, o ile dobrze przygotuje się dokumentację po angielsku.",
    "Czy podróżujecie często na spotkania, czy raczej wszystko odbywa się zdalnie?",
    "Zdalnie załatwiamy większość spraw, ale raz na kwartał spotykamy się na żywo.",
    "Myślę, że żywe rozmowy dają coś, czego nie zastąpi żaden komunikator.",
    "Zgadzam się, atmosfera w pokoju bywa ważniejsza niż same słowa.",
    "Porozmawiajmy jeszcze o planach na przyszły rok, bo słyszałem o ciekawych nowościach.",
    "Przygotowujemy nową wersję aplikacji, która będzie działać znacznie szybciej niż obecna.",
    "Czego mogą się spodziewać osoby, które korzystają z waszego programu od lat?",
    "Przede wszystkim prostszego wyglądu i lepszej obsługi na telefonach.",
    "To brzmi świetnie, chętnie wypróbuję to jako jeden z pierwszych.",
    "Zapraszamy serdecznie, wystarczy zapisać się na listę na naszej stronie.",
    "Czy macie jeszcze jakąś radę dla osób, które dopiero zaczynają swoją drogę?",
    "Zacznijcie od małego kroku i nie bójcie się prosić innych o pomoc.",
    "Dobra rada, sam często o tym zapominam w natłoku codziennych spraw.",
    "Wszyscy zapominamy, dlatego warto co jakiś czas zatrzymać się i spojrzeć z boku.",
    "Opowiedz jeszcze, jak spędzasz wolny czas, kiedy nie pracujesz przy komputerze.",
    "Lubię długie spacery po lesie i gotowanie dla przyjaciół w weekendy.",
    "A ja ostatnio odkryłem, że świetnie odpoczywam podczas jazdy na rowerze.",
    "Rower to dobry pomysł, tylko pogoda w tym roku nam nie sprzyja.",
    "Prawda, praktycznie co tydzień pada deszcz i trudno zaplanować dłuższą wycieczkę.",
    "Może więc zakończymy naszą rozmowę i pójdziemy na gorącą herbatę?",
    "Świetny pomysł, dziękuję ci bardzo za zaproszenie i za miłą rozmowę.",
    "Ja również dziękuję, mam nadzieję, że słuchaczom przyda się to, o czym mówiliśmy.",
    "Do usłyszenia przy następnej okazji, trzymajcie się ciepło.",
    "Zanim skończymy, jeszcze jedno pytanie o książki, które ostatnio polecasz.",
    "Ostatnio czytałem świetną biografię inżyniera, który zbudował pierwsze polskie komputery.",
    "Brzmi fascynująco, czy autor opisuje także trudne czasy, w których pracował?",
    "Tak, sporo miejsca poświęca ograniczeniom, z jakimi musiał sobie radzić każdego dnia.",
    "Mnie z kolei zainspirowała książka o tym, jak ludzie podejmują decyzje pod presją.",
    "Ciekawe, bo to temat, który dotyczy każdego z nas, nie tylko ludzi z biznesu.",
    "Właśnie, autor pokazuje, że nawet doświadczeni specjaliści popełniają te same proste błędy.",
    "Chętnie pożyczę ci egzemplarz, jeśli obiecasz, że oddasz go przed wakacjami.",
    "Obiecuję, a w zamian przyniosę ci płytę z muzyką, o której ostatnio opowiadałem.",
    "Doskonale, w takim razie umówmy się na przyszły czwartek po południu.",
    "Czwartek mi odpowiada, ale muszę jeszcze sprawdzić, czy nie mam wcześniejszego spotkania.",
    "W razie czego napisz wiadomość, dopasujemy termin do twojego kalendarza.",
    "Dziękuję, tak zrobię, a teraz wyłączmy już ten mikrofon.",
    "Poczekaj, zanim wyłączymy, powiedz jeszcze, gdzie najlepiej śledzić wasze nowości.",
    "Najwięcej publikujemy na naszej stronie internetowej oraz w cotygodniowym biuletynie.",
    "Wspaniale, w opisie nagrania umieścimy odnośniki do wszystkich tych miejsc.",
    "Będziemy bardzo wdzięczni, każda wzmianka naprawdę pomaga małym zespołom takim jak nasz.",
    "Pamiętajcie więc, żeby zostawić komentarz i podzielić się odcinkiem z przyjaciółmi.",
    "Na dzisiaj to już wszystko, dziękujemy za uwagę i do następnego razu.",
]

# espeak-ng voice, words per minute, pitch. The f2, f3 and f5 variants add random flutter that changes from run to run: f4 and m2 are deterministic.
VOICES = {"A": ("pl+f4", 165, 55), "B": ("pl+m2", 150, 38)}


def speak(text, voice, speed, pitch):
    """Renders one sentence with espeak-ng and returns float32 mono samples at 16 kHz (trimmed of leading and trailing silence)."""
    with tempfile.TemporaryDirectory() as tmp:
        wav = Path(tmp) / "u.wav"
        subprocess.run(["espeak-ng", "-v", voice, "-s", str(speed), "-p", str(pitch), "-w", str(wav), text], check=True, capture_output=True)
        out = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-i", str(wav), "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"], check=True, capture_output=True)
    audio = np.frombuffer(out.stdout, dtype="float32").copy()
    peak = float(np.abs(audio).max()) or 1.0
    audio *= 0.5 / peak  # same level for every sentence
    loud = np.flatnonzero(np.abs(audio) > 0.01)
    return audio[loud[0] : loud[-1] + 1] if len(loud) else audio


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--out", required=True, help="output directory (created)")
    p.add_argument("--sentences", type=int, default=40, help="sentences per speaker (default 40, about 5-6 minutes in total)")
    p.add_argument("--minutes", type=float, default=0.0, help="instead of --sentences: keep adding turns until each track is at least this long")
    p.add_argument("--quiet-db", type=float, default=0.0, help="lower track B by this many dB (a quiet microphone); the room noise stays")
    p.add_argument("--noise-db", type=float, default=-55.0, help="room noise level on both tracks in dBFS (default -55)")
    p.add_argument("--seed", type=int, default=7, help="seed of the pauses and of the sentence order (default 7)")
    args = p.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    rng = random.Random(args.seed)
    pools = {"A": SENTENCES[0::2], "B": SENTENCES[1::2]}
    for pool in pools.values():
        rng.shuffle(pool)
    cache = {}
    cursor, turn = 1.0, 0
    placed = {"A": [], "B": []}  # (start, audio, text)
    limit = args.minutes * 60 if args.minutes else None
    while True:
        speaker = "AB"[turn % 2]
        done = len(placed[speaker])
        if limit is None and done >= args.sentences:
            if len(placed["B" if speaker == "A" else "A"]) >= args.sentences:
                break
        if limit is not None and cursor >= limit:
            break
        if limit is None and done >= args.sentences:  # this speaker is finished, give the turn to the other
            turn += 1
            continue
        pool = pools[speaker]
        text = pool[done % len(pool)]
        if (speaker, text) not in cache:
            cache[(speaker, text)] = speak(text, *VOICES[speaker])
        audio = cache[(speaker, text)]
        placed[speaker].append((cursor, audio, text))
        cursor += len(audio) / SR + rng.uniform(0.4, 1.2)
        turn += 1
    total = int((cursor + 1.0) * SR)
    noise = np.random.default_rng(args.seed)
    gain = {"A": 1.0, "B": 10 ** (-args.quiet_db / 20)}
    sigma = 10 ** (args.noise_db / 20)
    names = {"A": "Anna", "B": "Bartek"}
    tracks = []
    for s in "AB":
        wave = np.zeros(total, dtype="float32")
        spans = []
        for start, audio, _ in placed[s]:
            at = int(start * SR)
            wave[at : at + len(audio)] += audio * gain[s]
            spans.append([round(start, 3), round(start + len(audio) / SR, 3)])
        wave += noise.normal(0, sigma, total).astype("float32")
        sf.write(out / f"track_{s}.wav", np.clip(wave, -1.0, 1.0), SR, subtype="PCM_16")
        (out / f"reference_{s}.txt").write_text("\n".join(text for _, _, text in placed[s]) + "\n", encoding="utf8")
        (out / f"reference_{s}.spans.json").write_text(json.dumps(spans), encoding="utf8")
        tracks.append({"speaker": names[s], "audio": f"track_{s}.wav", "reference": f"reference_{s}.txt", "spans": f"reference_{s}.spans.json"})
    manifest = {
        "name": "synthetic-pl-espeak",
        "note": "TTS made by make_synthetic.py: speed and plumbing only, says nothing about WER on real voices",
        "synthetic": True,
        "generator": {"seed": args.seed, "quiet_db": args.quiet_db, "noise_db": args.noise_db, "sentences_per_speaker": [len(placed["A"]), len(placed["B"])]},
        "sessions": [{"id": "synthetic-pl", "lang": "pl", "tracks": tracks}],
    }
    (out / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf8")
    print(f"wrote {out}: 2 tracks of {total / SR:.0f} s, {len(placed['A'])} + {len(placed['B'])} sentences")
    return 0


if __name__ == "__main__":
    sys.exit(main())
