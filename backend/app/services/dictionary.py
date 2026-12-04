import csv
import json
import os
import re
import shutil
import sqlite3
import tarfile
import tempfile
import threading
from functools import lru_cache
from pathlib import Path

import requests

from app.config import get_settings
from app.models.schemas import (
    DictionaryEntryModel,
    DictionaryLookupResponse,
    DictionarySenseModel,
)

JMDICT_TGZ_URL = (
    "https://github.com/scriptin/jmdict-simplified/releases/download/"
    "3.6.2%2B20261123231529/jmdict-eng-3.6.2%2B20261123231529.json.tgz"
)
KANJIUM_ACCENTS_URL = (
    "https://raw.githubusercontent.com/mifunetoshiro/kanjium/master/"
    "data/source_files/raw/accents.txt"
)
JPDB_FREQ_URL = (
    "https://github.com/Kuuuube/yomitan-dictionaries/raw/main/data/"
    "jpdb_v2.2_freq_list_2024-10-13.csv"
)

_ACCENT_DIGITS_RE = re.compile(r"\d+")


def _download_file(url: str, dest: Path) -> None:
    try:
        import truststore
        truststore.inject_into_ssl()
    except Exception:
        pass
    with requests.get(
        url,
        headers={"User-Agent": "KotoImmerse/0.1"},
        stream=True,
        timeout=120,
    ) as resp:
        resp.raise_for_status()
        with dest.open("wb") as out:
            for chunk in resp.iter_content(chunk_size=65536):
                if chunk:
                    out.write(chunk)


def _parse_accents(raw: str) -> list[int]:
    accents: list[int] = []
    for part in raw.split(","):
        cleaned = re.sub(r"\([^)]*\)", "", part).strip()
        match = _ACCENT_DIGITS_RE.search(cleaned)
        if match:
            val = int(match.group(0))
            if val not in accents:
                accents.append(val)
    return accents


def _parse_int_or_none(raw: str | None) -> int | None:
    if not raw:
        return None
    cleaned = raw.strip()
    if not cleaned:
        return None
    try:
        return int(float(cleaned))
    except ValueError:
        return None


def build_dictionary_db(dict_dir: Path) -> Path:
    """Download JMdict, Kanjium, and JPDB v2.2 sources and compile SQLite DB."""
    dict_dir.mkdir(parents=True, exist_ok=True)
    db_path = dict_dir / "kotoimmerse_dict.sqlite"
    tmp_db_path = dict_dir / "kotoimmerse_dict.sqlite.tmp"
    if tmp_db_path.exists():
        tmp_db_path.unlink()

    with tempfile.TemporaryDirectory(dir=dict_dir, prefix="build_") as tmp_dir_str:
        tmp_dir = Path(tmp_dir_str)
        jmdict_tgz = tmp_dir / "jmdict-eng.json.tgz"
        kanjium_txt = tmp_dir / "accents.txt"
        jpdb_csv = tmp_dir / "jpdb_freq.csv"

        print(f"Downloading JMdict -> {jmdict_tgz.name}...", flush=True)
        _download_file(JMDICT_TGZ_URL, jmdict_tgz)
        print(f"Downloading Kanjium -> {kanjium_txt.name}...", flush=True)
        _download_file(KANJIUM_ACCENTS_URL, kanjium_txt)
        print(f"Downloading JPDB v2.2 -> {jpdb_csv.name}...", flush=True)
        _download_file(JPDB_FREQ_URL, jpdb_csv)

        print("Extracting JMdict JSON...", flush=True)
        jmdict_json_path: Path | None = None
        with tarfile.open(jmdict_tgz, "r:gz") as tf:
            for member in tf.getmembers():
                if member.isfile() and member.name.endswith(".json"):
                    extracted = tf.extractfile(member)
                    if extracted is not None:
                        jmdict_json_path = tmp_dir / "jmdict.json"
                        with jmdict_json_path.open("wb") as out:
                            shutil.copyfileobj(extracted, out)
                        break
        if jmdict_json_path is None:
            raise RuntimeError("Could not find JSON file inside JMdict archive.")

        jmdict_data = json.loads(jmdict_json_path.read_text(encoding="utf-8"))
        words = jmdict_data.get("words", [])

        conn = sqlite3.connect(str(tmp_db_path))
        try:
            conn.execute("PRAGMA synchronous=OFF;")
            conn.execute("PRAGMA journal_mode=MEMORY;")
            conn.execute("PRAGMA temp_store=MEMORY;")

            conn.executescript(
                """
                CREATE TABLE meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                CREATE TABLE jmdict_entries (
                    id INTEGER PRIMARY KEY,
                    kanji_json TEXT NOT NULL,
                    kana_json TEXT NOT NULL,
                    senses_json TEXT NOT NULL,
                    common INTEGER NOT NULL
                );
                CREATE TABLE jmdict_terms (
                    term TEXT NOT NULL,
                    entry_id INTEGER NOT NULL
                );
                CREATE TABLE pitch_accents (
                    kanji TEXT NOT NULL,
                    reading TEXT NOT NULL,
                    accents TEXT NOT NULL
                );
                CREATE TABLE jpdb_freq (
                    term TEXT NOT NULL,
                    reading TEXT NOT NULL,
                    freq INTEGER,
                    kana_freq INTEGER
                );
                """
            )

            entry_rows: list[tuple[int, str, str, str, int]] = []
            term_rows: list[tuple[str, int]] = []

            for word in words:
                entry_id = int(word["id"])
                kanji_items = word.get("kanji", [])
                kana_items = word.get("kana", [])

                kanji_texts = [k["text"] for k in kanji_items if k.get("text")]
                kana_texts = [k["text"] for k in kana_items if k.get("text")]
                is_common = 1 if (
                    any(k.get("common") for k in kanji_items)
                    or any(k.get("common") for k in kana_items)
                ) else 0

                senses_compact = []
                for sense in word.get("sense", []):
                    glosses = [
                        g["text"]
                        for g in sense.get("gloss", [])
                        if g.get("text") and g.get("lang", "eng") == "eng"
                    ]
                    if not glosses:
                        continue
                    senses_compact.append(
                        {
                            "pos": sense.get("partOfSpeech", []),
                            "glosses": glosses,
                        }
                    )

                entry_rows.append(
                    (
                        entry_id,
                        json.dumps(kanji_texts, ensure_ascii=False),
                        json.dumps(kana_texts, ensure_ascii=False),
                        json.dumps(senses_compact, ensure_ascii=False),
                        is_common,
                    )
                )

                seen_terms: set[str] = set()
                for t in kanji_texts + kana_texts:
                    if t not in seen_terms:
                        seen_terms.add(t)
                        term_rows.append((t, entry_id))

            conn.executemany(
                "INSERT INTO jmdict_entries (id, kanji_json, kana_json, senses_json, common) VALUES (?, ?, ?, ?, ?)",
                entry_rows,
            )
            conn.executemany(
                "INSERT INTO jmdict_terms (term, entry_id) VALUES (?, ?)",
                term_rows,
            )

            pitch_rows: list[tuple[str, str, str]] = []
            with kanjium_txt.open("r", encoding="utf-8") as fh:
                for line in fh:
                    line = line.rstrip("\r\n")
                    if not line:
                        continue
                    parts = line.split("\t")
                    if len(parts) < 3:
                        continue
                    kanji_col = parts[0].strip()
                    reading_col = parts[1].strip()
                    accents = _parse_accents(parts[2])
                    if not accents:
                        continue
                    if not reading_col:
                        reading_col = kanji_col
                    pitch_rows.append(
                        (kanji_col, reading_col, ",".join(str(a) for a in accents))
                    )

            conn.executemany(
                "INSERT INTO pitch_accents (kanji, reading, accents) VALUES (?, ?, ?)",
                pitch_rows,
            )

            jpdb_rows: list[tuple[str, str, int | None, int | None]] = []
            with jpdb_csv.open("r", encoding="utf-8-sig", newline="") as fh:
                first_line = fh.readline()
                fh.seek(0)
                delimiter = "\t" if "\t" in first_line else ","
                reader = csv.DictReader(fh, delimiter=delimiter)
                fieldnames = [f.strip().lower() for f in (reader.fieldnames or [])]

                term_key = next((k for k in (reader.fieldnames or []) if k.strip().lower() in {"term", "word"}), None)
                read_key = next((k for k in (reader.fieldnames or []) if k.strip().lower() in {"reading", "kana"}), None)
                freq_key = next((k for k in (reader.fieldnames or []) if k.strip().lower() in {"frequency", "freq", "rank"}), None)
                kana_freq_key = next((k for k in (reader.fieldnames or []) if k.strip().lower() in {"kana_frequency", "kana_freq"}), None)

                if term_key and freq_key:
                    for row in reader:
                        term = (row.get(term_key) or "").strip()
                        reading = (row.get(read_key) or "").strip() if read_key else ""
                        freq = _parse_int_or_none(row.get(freq_key))
                        kana_freq = _parse_int_or_none(row.get(kana_freq_key)) if kana_freq_key else None
                        if term and (freq is not None or kana_freq is not None):
                            jpdb_rows.append((term, reading, freq, kana_freq))
                else:
                    fh.seek(0)
                    raw_reader = csv.reader(fh, delimiter=delimiter)
                    for idx, row in enumerate(raw_reader):
                        if idx == 0 and any("term" in c.lower() or "freq" in c.lower() for c in row):
                            continue
                        if len(row) < 3:
                            continue
                        term = row[0].strip()
                        reading = row[1].strip()
                        freq = _parse_int_or_none(row[2])
                        kana_freq = _parse_int_or_none(row[3]) if len(row) > 3 else None
                        if term and (freq is not None or kana_freq is not None):
                            jpdb_rows.append((term, reading, freq, kana_freq))

            conn.executemany(
                "INSERT INTO jpdb_freq (term, reading, freq, kana_freq) VALUES (?, ?, ?, ?)",
                jpdb_rows,
            )

            print("Building SQLite indexes...", flush=True)
            conn.executescript(
                """
                CREATE INDEX idx_jmdict_terms_term ON jmdict_terms(term);
                CREATE INDEX idx_pitch_kr ON pitch_accents(kanji, reading);
                CREATE INDEX idx_pitch_r ON pitch_accents(reading);
                CREATE INDEX idx_jpdb_tr ON jpdb_freq(term, reading);
                CREATE INDEX idx_jpdb_t ON jpdb_freq(term);
                """
            )

            conn.executemany(
                "INSERT INTO meta (key, value) VALUES (?, ?)",
                [
                    ("jmdict_entries", str(len(entry_rows))),
                    ("pitch_entries", str(len(pitch_rows))),
                    ("jpdb_entries", str(len(jpdb_rows))),
                ],
            )
            conn.commit()
        finally:
            conn.close()

    os.replace(tmp_db_path, db_path)
    print(
        f"Dictionary DB built at {db_path}: "
        f"{len(entry_rows)} JMdict, {len(pitch_rows)} pitch, {len(jpdb_rows)} JPDB rows.",
        flush=True,
    )
    return db_path


class DictionaryService:
    """Thread-safe read-only query interface over compiled kotoimmerse_dict.sqlite."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self._lock = threading.Lock()
        self._conn: sqlite3.Connection | None = None
        if db_path.is_file():
            self._conn = sqlite3.connect(str(db_path), check_same_thread=False)
            self._conn.row_factory = sqlite3.Row

    def get_status(self) -> dict[str, int | bool | str]:
        if self._conn is None:
            return {
                "ready": False,
                "db_path": str(self.db_path),
                "jmdict_entries": 0,
                "pitch_entries": 0,
                "jpdb_entries": 0,
            }
        with self._lock:
            rows = self._conn.execute("SELECT key, value FROM meta").fetchall()
        meta = {r["key"]: int(r["value"]) for r in rows}
        return {
            "ready": True,
            "db_path": str(self.db_path),
            "jmdict_entries": meta.get("jmdict_entries", 0),
            "pitch_entries": meta.get("pitch_entries", 0),
            "jpdb_entries": meta.get("jpdb_entries", 0),
        }

    def get_pitch(self, term: str, reading: str) -> list[int]:
        if self._conn is None or not term:
            return []
        with self._lock:
            row = None
            if reading:
                row = self._conn.execute(
                    "SELECT accents FROM pitch_accents WHERE kanji = ? AND reading = ? LIMIT 1",
                    (term, reading),
                ).fetchone()
                if row is None:
                    row = self._conn.execute(
                        "SELECT accents FROM pitch_accents WHERE reading = ? LIMIT 1",
                        (reading,),
                    ).fetchone()
            if row is None:
                row = self._conn.execute(
                    "SELECT accents FROM pitch_accents WHERE kanji = ? LIMIT 1",
                    (term,),
                ).fetchone()
        if row is None:
            return []
        return [int(x) for x in str(row["accents"]).split(",") if x.isdigit()]

    def get_frequency(
        self, term: str, reading: str
    ) -> tuple[int | None, int | None]:
        if self._conn is None or not term:
            return None, None
        with self._lock:
            row = None
            if reading:
                row = self._conn.execute(
                    "SELECT freq, kana_freq FROM jpdb_freq WHERE term = ? AND reading = ? LIMIT 1",
                    (term, reading),
                ).fetchone()
            if row is None:
                row = self._conn.execute(
                    "SELECT freq, kana_freq FROM jpdb_freq WHERE term = ? ORDER BY COALESCE(freq, 9999999) ASC LIMIT 1",
                    (term,),
                ).fetchone()
        if row is None:
            return None, None
        return row["freq"], row["kana_freq"]

    def lookup(
        self,
        term: str,
        reading: str | None = None,
        surface: str | None = None,
    ) -> DictionaryLookupResponse:
        clean_term = term.strip()
        clean_reading = reading.strip() if reading else None
        clean_surface = surface.strip() if surface else None

        pitch = self.get_pitch(clean_term, clean_reading or "")
        freq, kana_freq = self.get_frequency(clean_term, clean_reading or "")

        if self._conn is None:
            return DictionaryLookupResponse(
                query=clean_term,
                reading=clean_reading,
                pitch=pitch,
                frequency=freq,
                kana_frequency=kana_freq,
                entries=[],
            )

        lookup_keys: list[str] = []
        for candidate in (clean_term, clean_surface, clean_reading):
            if candidate and candidate not in lookup_keys:
                lookup_keys.append(candidate)

        entry_ids: list[int] = []
        seen_ids: set[int] = set()
        with self._lock:
            for key in lookup_keys:
                rows = self._conn.execute(
                    "SELECT entry_id FROM jmdict_terms WHERE term = ? LIMIT 25",
                    (key,),
                ).fetchall()
                for row in rows:
                    eid = int(row["entry_id"])
                    if eid not in seen_ids:
                        seen_ids.add(eid)
                        entry_ids.append(eid)

            fetched_rows = []
            if entry_ids:
                placeholders = ",".join("?" for _ in entry_ids)
                fetched_rows = self._conn.execute(
                    f"SELECT id, kanji_json, kana_json, senses_json, common FROM jmdict_entries WHERE id IN ({placeholders})",
                    entry_ids,
                ).fetchall()

        scored_entries: list[tuple[tuple[int, int, int], DictionaryEntryModel]] = []
        for row in fetched_rows:
            kanji_list: list[str] = json.loads(row["kanji_json"])
            kana_list: list[str] = json.loads(row["kana_json"])
            senses_raw: list[dict] = json.loads(row["senses_json"])
            common = bool(row["common"])

            head = kanji_list[0] if kanji_list else (kana_list[0] if kana_list else clean_term)
            head_reading = kana_list[0] if kana_list else (clean_reading or "")
            entry_pitch = self.get_pitch(head, head_reading)
            entry_freq, entry_kana_freq = self.get_frequency(head, head_reading)

            exact_term = 0 if (clean_term in kanji_list or clean_term in kana_list) else 1
            exact_reading = 0 if (clean_reading and clean_reading in kana_list) else 1
            common_rank = 0 if common else 1
            freq_rank = entry_freq if entry_freq is not None else 9_999_999

            model = DictionaryEntryModel(
                id=int(row["id"]),
                kanji=kanji_list,
                kana=kana_list,
                common=common,
                pitch=entry_pitch,
                frequency=entry_freq,
                kana_frequency=entry_kana_freq,
                senses=[
                    DictionarySenseModel(pos=s.get("pos", []), glosses=s.get("glosses", []))
                    for s in senses_raw
                ],
            )
            scored_entries.append(((exact_term + exact_reading, common_rank, freq_rank), model))

        scored_entries.sort(key=lambda item: item[0])
        top_entries = [item[1] for item in scored_entries[:6]]

        return DictionaryLookupResponse(
            query=clean_term,
            reading=clean_reading,
            pitch=pitch or (top_entries[0].pitch if top_entries else []),
            frequency=freq if freq is not None else (top_entries[0].frequency if top_entries else None),
            kana_frequency=(
                kana_freq
                if kana_freq is not None
                else (top_entries[0].kana_frequency if top_entries else None)
            ),
            entries=top_entries,
        )


@lru_cache
def get_dictionary_service() -> DictionaryService:
    """Return cached singleton DictionaryService."""
    settings = get_settings()
    return DictionaryService(settings.dict_dir / "kotoimmerse_dict.sqlite")


if __name__ == "__main__":
    settings = get_settings()
    build_dictionary_db(settings.dict_dir)
