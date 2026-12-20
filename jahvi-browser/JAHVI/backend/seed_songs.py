"""
seed_songs.py  -  run by hand:   python seed_songs.py
Song NAMES shown in the Beat Sync Lab as ideas ("search it on TikTok, download it, upload the video").
Text only: Jahvi never stores or serves any song. Edit the list below (or the song_suggestions table), run again.
Matched by title + artist, so running it twice never duplicates. Set active = false in the table to hide one.
These four are only examples: check they are what your creators want, and replace them with your own list.
"""
from database import SessionLocal, SongSuggestion, init_db

SONGS = [
    # title, artist, small note
    ("Murder In My Mind", "Kordhell", "Hard phonk, heavy drops"),
    ("Sahara", "Hensonn", "Fast and aggressive"),
    ("Metamorphosis", "INTERWORLD", "Dark, steady beat"),
    ("Close Eyes", "DVRST", "Slower build, big drop"),
]


def seed():
    init_db()
    with SessionLocal() as db:
        have = {(s.title.lower(), s.artist.lower()): s for s in db.query(SongSuggestion).all()}
        added = updated = 0
        for order, (title, artist, note) in enumerate(SONGS, start=1):
            row = have.get((title.lower(), artist.lower()))
            if row is None:
                row = SongSuggestion(title=title, artist=artist)
                db.add(row)
                added += 1
            else:
                updated += 1
            row.note, row.sort_order, row.active = note, order, True
        db.commit()
    print(f"songs: {added} added, {updated} updated")


if __name__ == "__main__":
    seed()
