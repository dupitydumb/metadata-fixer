# Track-update call for Metadata Fixer

Metadata Fixer applies text fields only when `api.library` exposes one of:
`updateTrack`, `updateTrackMetadata`, `updateTrackInfo`, `editTrack`, `setTrackMetadata`.

Expected signature (first match wins):

    api.library.updateTrack(trackId, patch, { writeTags })  ->  Promise<updatedTrack | void>

- `trackId`: the library track id (same id as `getTracks()`).
- `patch`: any of `title`, `artist`, `album`, `genre` (strings), `year`,
  `track_number`, `disc_number` (numbers). Absent keys must be left unchanged.
- `writeTags`: when true, also write the tags into the audio file (ID3/Vorbis/MP4);
  when false, update the library database only.
- Undo calls the same function with the old values and `{ writeTags: false }`.
- Needs the `library:write` permission.

Suggested Rust side: a Tauri command `update_track_metadata(id, patch, write_tags)`
that updates the SQLite row, optionally writes tags (lofty), then emits the existing
library-refresh event.
