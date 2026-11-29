//! Audio of books read aloud on the Folio server, kept on the device for offline listening.
//!
//! A `GenerateAudio` job on the server reads a book aloud in advance: one track per chapter
//! (`Chapters` books) or spine document (EPUB), each an audio file plus a manifest of its
//! paragraphs and sentences with their timings (`GET /api/books/{id}/audio`,
//! `/audio/{trackId}`, `/audio/{trackId}/file`). The frontend picks the tracks to keep and
//! this module downloads them into `{base}/audio/{serverBookId}/`:
//!
//! - `{trackId}.{format}`: the audio file;
//! - `{trackId}.json`: the manifest, as the server sent it;
//! - `tracks.json`: the tracks kept (the server's track objects, unchanged), so the reader
//!   finds them without the server.
//!
//! A track id never changes its content (the server gives a replaced track a new id), so a
//! file already on the device is not downloaded again. A new track for a section (chapter /
//! spine document) of the same voice and format replaces the old one and its files.

use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use tauri::ipc::{Channel, Response};
use tokio::fs;
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;

use crate::fs_manager::{download_client, sanitize_filename_part, unauthorized_error};

const INDEX_FILE: &str = "tracks.json";

/// Book downloads in progress, and those asked to stop.
#[derive(Default)]
pub struct AudioDownloadState {
    running: Mutex<HashSet<String>>,
    cancelled: Mutex<HashSet<String>>,
}

/// Progress of `audio_download_tracks`, sent over its channel.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDownloadProgress {
    /// Tracks finished (downloaded or already on the device)
    pub done: usize,
    pub total: usize,
    /// Bytes of audio received in this download, of `total_bytes` to receive
    pub received_bytes: u64,
    pub total_bytes: u64,
}

/// A track kept on the device.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadedTrack {
    /// The server's track object (`AudioTrack` in the frontend)
    pub track: Value,
    pub file_path: String,
}

fn audio_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(crate::get_app_base_dir(app)?.join("audio"))
}

fn book_dir(app: &tauri::AppHandle, server_book_id: &str) -> Result<PathBuf, String> {
    let clean = sanitize_filename_part(server_book_id);
    if clean.is_empty() || clean != server_book_id {
        return Err(format!("Invalid book id '{server_book_id}'"));
    }
    Ok(audio_root(app)?.join(clean))
}

/// Id and file extension of a track object; both end up in file names, so only plain
/// identifiers are accepted.
fn track_names(track: &Value) -> Result<(String, String), String> {
    let id = track
        .get("id")
        .and_then(Value::as_str)
        .ok_or("Track without an id")?;
    let format = track
        .get("format")
        .and_then(Value::as_str)
        .ok_or("Track without a format")?;
    let plain = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    if !plain(id) || !plain(format) {
        return Err(format!("Invalid track '{id}' ({format})"));
    }
    Ok((id.to_string(), format.to_string()))
}

/// What a track reads, for one voice and format: a newer track of the same key replaces it.
fn section_key(track: &Value) -> String {
    let field = |name: &str| track.get(name).map(Value::to_string).unwrap_or_default();
    match track.get("chapterId").and_then(Value::as_str) {
        Some(chapter) => format!("ch:{chapter}|{}|{}", field("voice"), field("format")),
        None => format!(
            "sp:{}|{}|{}",
            field("spineIndex"),
            field("voice"),
            field("format")
        ),
    }
}

async fn read_index(dir: &Path) -> Vec<Value> {
    match fs::read(dir.join(INDEX_FILE)).await {
        Ok(bytes) => serde_json::from_slice::<Vec<Value>>(&bytes).unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

async fn write_index(dir: &Path, tracks: &[Value]) -> Result<(), String> {
    let json = serde_json::to_vec_pretty(tracks).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!(".{INDEX_FILE}.tmp_{}", uuid::Uuid::now_v7()));
    fs::write(&tmp, json)
        .await
        .map_err(|e| format!("Failed to save the list of audio tracks: {e}"))?;
    fs::rename(&tmp, dir.join(INDEX_FILE))
        .await
        .map_err(|e| format!("Failed to save the list of audio tracks: {e}"))
}

async fn remove_track_files(dir: &Path, track: &Value) {
    if let Ok((id, format)) = track_names(track) {
        let _ = fs::remove_file(dir.join(format!("{id}.{format}"))).await;
        let _ = fs::remove_file(dir.join(format!("{id}.json"))).await;
    }
}

/// Merges newly downloaded tracks into the index: each replaces the track of its section
/// (same voice and format), whose files are removed.
async fn merge_into_index(dir: &Path, added: &[Value]) -> Result<(), String> {
    let mut index = read_index(dir).await;
    for track in added {
        let key = section_key(track);
        let id = track.get("id");
        let mut kept = Vec::with_capacity(index.len());
        for old in index.drain(..) {
            if old.get("id") == id {
                continue;
            }
            if section_key(&old) == key {
                remove_track_files(dir, &old).await;
                continue;
            }
            kept.push(old);
        }
        kept.push(track.clone());
        index = kept;
    }
    write_index(dir, &index).await
}

fn get_request(
    client: &reqwest::Client,
    url: &str,
    token: &Option<String>,
) -> reqwest::RequestBuilder {
    let mut request = client.get(url);
    if let Some(t) = token.as_ref().filter(|t| !t.is_empty()) {
        request = request.header("Authorization", format!("Bearer {t}"));
    }
    request
}

fn check_status(status: reqwest::StatusCode, what: &str) -> Result<(), String> {
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(unauthorized_error(what));
    }
    if !status.is_success() {
        return Err(format!("Server returned status {status} for the {what}"));
    }
    Ok(())
}

/// Downloads one track (manifest, then audio) unless both files are already there.
#[allow(clippy::too_many_arguments)]
async fn download_track(
    client: &reqwest::Client,
    api: &str,
    token: &Option<String>,
    dir: &Path,
    track: &Value,
    state: &AudioDownloadState,
    server_book_id: &str,
    on_bytes: &mut (dyn FnMut(u64) + Send),
) -> Result<(), String> {
    let (id, format) = track_names(track)?;
    let audio_path = dir.join(format!("{id}.{format}"));
    let manifest_path = dir.join(format!("{id}.json"));
    if fs::try_exists(&audio_path).await.unwrap_or(false)
        && fs::try_exists(&manifest_path).await.unwrap_or(false)
    {
        return Ok(());
    }

    let response = get_request(client, &format!("{api}/audio/{id}"), token)
        .send()
        .await
        .map_err(|e| format!("Audio manifest request failed: {e}"))?;
    check_status(response.status(), "audio manifest")?;
    let manifest = response
        .bytes()
        .await
        .map_err(|e| format!("Failed to read the audio manifest: {e}"))?;
    serde_json::from_slice::<Value>(&manifest)
        .map_err(|e| format!("The server sent an invalid audio manifest: {e}"))?;

    let mut response = get_request(client, &format!("{api}/audio/{id}/file"), token)
        .send()
        .await
        .map_err(|e| format!("Audio download failed: {e}"))?;
    check_status(response.status(), "audio file")?;

    let tmp = dir.join(format!(".{id}.{format}.tmp_{}", uuid::Uuid::now_v7()));
    let written: Result<(), String> = async {
        let mut file = fs::File::create(&tmp)
            .await
            .map_err(|e| format!("Failed to create '{}': {e}", tmp.display()))?;
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| format!("Failed to read the audio from the server: {e}"))?
        {
            if state.cancelled.lock().await.contains(server_book_id) {
                return Err(CANCELLED.to_string());
            }
            file.write_all(&chunk)
                .await
                .map_err(|e| format!("Failed to write the audio file: {e}"))?;
            on_bytes(chunk.len() as u64);
        }
        file.flush()
            .await
            .map_err(|e| format!("Failed to write the audio file: {e}"))
    }
    .await;
    if let Err(e) = written {
        let _ = fs::remove_file(&tmp).await;
        return Err(e);
    }

    fs::write(&manifest_path, &manifest)
        .await
        .map_err(|e| format!("Failed to save the audio manifest: {e}"))?;
    if let Err(e) = fs::rename(&tmp, &audio_path).await {
        let _ = fs::remove_file(&tmp).await;
        return Err(format!("Failed to save the audio file: {e}"));
    }
    Ok(())
}

/// Error a download returns when `audio_cancel_download` stopped it. The frontend matches on
/// this exact string.
pub const CANCELLED: &str = "AUDIO_DOWNLOAD_CANCELLED";

/// Downloads `tracks` (track objects of `GET /api/books/{id}/audio`) of a server book. Tracks
/// finished before an error or a cancellation stay on the device.
#[tauri::command]
pub async fn audio_download_tracks(
    app: tauri::AppHandle,
    state: tauri::State<'_, AudioDownloadState>,
    server_url: String,
    token: Option<String>,
    server_book_id: String,
    tracks: Vec<Value>,
    on_progress: Channel<AudioDownloadProgress>,
) -> Result<(), String> {
    let dir = book_dir(&app, &server_book_id)?;
    download_tracks(
        &dir,
        &state,
        &server_url,
        &token,
        &server_book_id,
        &tracks,
        &|progress| {
            let _ = on_progress.send(progress);
        },
    )
    .await
}

/// `audio_download_tracks` into `dir`.
async fn download_tracks(
    dir: &Path,
    state: &AudioDownloadState,
    server_url: &str,
    token: &Option<String>,
    server_book_id: &str,
    tracks: &[Value],
    on_progress: &(dyn Fn(AudioDownloadProgress) + Send + Sync),
) -> Result<(), String> {
    for track in tracks {
        track_names(track)?;
    }
    if !state
        .running
        .lock()
        .await
        .insert(server_book_id.to_string())
    {
        return Err("The audio of this book is already being downloaded".to_string());
    }
    state.cancelled.lock().await.remove(server_book_id);

    let result = async {
        fs::create_dir_all(dir)
            .await
            .map_err(|e| format!("Failed to create '{}': {e}", dir.display()))?;
        let client = download_client()?;
        let api = format!(
            "{}/api/books/{}",
            server_url.trim_end_matches('/'),
            server_book_id
        );

        let total = tracks.len();
        let mut progress = AudioDownloadProgress {
            done: 0,
            total,
            received_bytes: 0,
            total_bytes: 0,
        };
        for track in tracks {
            if let Ok((id, format)) = track_names(track)
                && !fs::try_exists(dir.join(format!("{id}.{format}")))
                    .await
                    .unwrap_or(false)
            {
                progress.total_bytes += track.get("fileSize").and_then(Value::as_u64).unwrap_or(0);
            }
        }
        on_progress(progress.clone());

        let mut finished: Vec<Value> = Vec::new();
        let mut outcome = Ok(());
        for track in tracks {
            if state.cancelled.lock().await.contains(server_book_id) {
                outcome = Err(CANCELLED.to_string());
                break;
            }
            let mut last_report = std::time::Instant::now();
            let mut on_bytes = |n: u64| {
                progress.received_bytes += n;
                if last_report.elapsed() >= std::time::Duration::from_millis(250) {
                    last_report = std::time::Instant::now();
                    on_progress(progress.clone());
                }
            };
            match download_track(
                &client,
                &api,
                token,
                dir,
                track,
                state,
                server_book_id,
                &mut on_bytes,
            )
            .await
            {
                Ok(()) => finished.push(track.clone()),
                Err(e) => {
                    outcome = Err(e);
                    break;
                }
            }
            progress.done += 1;
            on_progress(progress.clone());
        }

        merge_into_index(dir, &finished).await?;
        outcome
    }
    .await;

    state.running.lock().await.remove(server_book_id);
    state.cancelled.lock().await.remove(server_book_id);
    result
}

/// Stops the download of a book's audio; the tracks finished so far are kept.
#[tauri::command]
pub async fn audio_cancel_download(
    state: tauri::State<'_, AudioDownloadState>,
    server_book_id: String,
) -> Result<(), String> {
    if state.running.lock().await.contains(&server_book_id) {
        state.cancelled.lock().await.insert(server_book_id);
    }
    Ok(())
}

/// The tracks of a server book kept on the device (only those whose files are all there).
#[tauri::command]
pub async fn audio_list_downloaded(
    app: tauri::AppHandle,
    server_book_id: String,
) -> Result<Vec<DownloadedTrack>, String> {
    let dir = book_dir(&app, &server_book_id)?;
    let mut out = Vec::new();
    for track in read_index(&dir).await {
        let Ok((id, format)) = track_names(&track) else {
            continue;
        };
        let audio = dir.join(format!("{id}.{format}"));
        let manifest = dir.join(format!("{id}.json"));
        if fs::try_exists(&audio).await.unwrap_or(false)
            && fs::try_exists(&manifest).await.unwrap_or(false)
        {
            out.push(DownloadedTrack {
                track,
                file_path: audio.to_string_lossy().to_string(),
            });
        }
    }
    Ok(out)
}

/// The manifest of a track kept on the device, as JSON text.
#[tauri::command]
pub async fn audio_read_manifest(
    app: tauri::AppHandle,
    server_book_id: String,
    track_id: String,
) -> Result<String, String> {
    let dir = book_dir(&app, &server_book_id)?;
    let (id, _) = track_names(&serde_json::json!({ "id": track_id, "format": "json" }))?;
    fs::read_to_string(dir.join(format!("{id}.json")))
        .await
        .map_err(|e| format!("The audio manifest is not on the device: {e}"))
}

/// The audio file of a track kept on the device, as raw bytes.
#[tauri::command]
pub async fn audio_read_track(
    app: tauri::AppHandle,
    server_book_id: String,
    track_id: String,
) -> Result<Response, String> {
    let dir = book_dir(&app, &server_book_id)?;
    let track = read_index(&dir)
        .await
        .into_iter()
        .find(|t| t.get("id").and_then(Value::as_str) == Some(track_id.as_str()))
        .ok_or("The audio track is not on the device")?;
    let (id, format) = track_names(&track)?;
    let bytes = fs::read(dir.join(format!("{id}.{format}")))
        .await
        .map_err(|e| format!("Failed to read the audio file: {e}"))?;
    Ok(Response::new(bytes))
}

/// Removes a book's audio from the device: the tracks of one voice, or all of them.
#[tauri::command]
pub async fn audio_delete_downloaded(
    app: tauri::AppHandle,
    state: tauri::State<'_, AudioDownloadState>,
    server_book_id: String,
    voice: Option<String>,
) -> Result<(), String> {
    if state.running.lock().await.contains(&server_book_id) {
        return Err("The audio of this book is being downloaded".to_string());
    }
    let dir = book_dir(&app, &server_book_id)?;
    let Some(voice) = voice else {
        return match fs::remove_dir_all(&dir).await {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                Err(format!("Failed to remove the audio: {e}"))
            }
            _ => Ok(()),
        };
    };
    let mut kept = Vec::new();
    for track in read_index(&dir).await {
        if track.get("voice").and_then(Value::as_str) == Some(voice.as_str()) {
            remove_track_files(&dir, &track).await;
        } else {
            kept.push(track);
        }
    }
    if kept.is_empty() {
        let _ = fs::remove_dir_all(&dir).await;
        Ok(())
    } else {
        write_index(&dir, &kept).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn track_names_accept_only_plain_ids() {
        let ok = json!({ "id": "0193a6f2-1c2d-7e3f-8a4b-5c6d7e8f9a0b", "format": "mp3" });
        assert_eq!(
            track_names(&ok).unwrap(),
            (
                "0193a6f2-1c2d-7e3f-8a4b-5c6d7e8f9a0b".to_string(),
                "mp3".to_string()
            )
        );
        assert!(track_names(&json!({ "id": "../x", "format": "mp3" })).is_err());
        assert!(track_names(&json!({ "id": "a", "format": "mp3/../x" })).is_err());
        assert!(track_names(&json!({ "format": "mp3" })).is_err());
    }

    #[test]
    fn section_key_separates_sections_voices_and_formats() {
        let a = json!({ "id": "1", "chapterId": "c1", "voice": "v", "format": "mp3" });
        let b = json!({ "id": "2", "chapterId": "c1", "voice": "v", "format": "mp3" });
        let c = json!({ "id": "3", "chapterId": "c1", "voice": "w", "format": "mp3" });
        let d = json!({ "id": "4", "spineIndex": 3, "voice": "v", "format": "mp3" });
        let e = json!({ "id": "5", "spineIndex": 4, "voice": "v", "format": "mp3" });
        assert_eq!(section_key(&a), section_key(&b));
        assert_ne!(section_key(&a), section_key(&c));
        assert_ne!(section_key(&d), section_key(&e));
    }

    /// Downloads the tracks of a live Folio server: `FOLIO_AUDIO_TEST_URL`, `_TOKEN`, `_BOOK`.
    #[tokio::test]
    #[ignore]
    async fn downloads_tracks_from_a_live_server() {
        let var = |name: &str| std::env::var(name).expect(name);
        let (url, token, book) = (
            var("FOLIO_AUDIO_TEST_URL"),
            var("FOLIO_AUDIO_TEST_TOKEN"),
            var("FOLIO_AUDIO_TEST_BOOK"),
        );
        let list: Value = reqwest::Client::new()
            .get(format!("{url}/api/books/{book}/audio"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let tracks = list["tracks"].as_array().unwrap().clone();
        assert!(!tracks.is_empty(), "the book has no tracks");

        let dir = std::env::temp_dir().join(format!("folio-audio-live-{}", uuid::Uuid::now_v7()));
        let state = AudioDownloadState::default();
        let reports = std::sync::Mutex::new(Vec::new());
        let token = Some(token);
        let report = |p: AudioDownloadProgress| reports.lock().unwrap().push(p);
        download_tracks(&dir, &state, &url, &token, &book, &tracks, &report)
            .await
            .unwrap();

        let last = reports.lock().unwrap().last().cloned().unwrap();
        assert_eq!(last.done, tracks.len());
        let expected: u64 = tracks.iter().map(|t| t["fileSize"].as_u64().unwrap()).sum();
        assert_eq!(last.received_bytes, expected);
        assert_eq!(read_index(&dir).await.len(), tracks.len());
        for track in &tracks {
            let (id, format) = track_names(track).unwrap();
            let audio = fs::metadata(dir.join(format!("{id}.{format}")))
                .await
                .unwrap();
            assert_eq!(audio.len(), track["fileSize"].as_u64().unwrap());
            let manifest: Value =
                serde_json::from_slice(&fs::read(dir.join(format!("{id}.json"))).await.unwrap())
                    .unwrap();
            assert_eq!(manifest["track"]["id"], track["id"]);
        }

        // A second run downloads nothing.
        reports.lock().unwrap().clear();
        download_tracks(&dir, &state, &url, &token, &book, &tracks, &report)
            .await
            .unwrap();
        assert_eq!(reports.lock().unwrap().last().unwrap().received_bytes, 0);
        let _ = fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn merging_replaces_the_track_of_a_section_and_removes_its_files() {
        let dir = std::env::temp_dir().join(format!("folio-audio-test-{}", uuid::Uuid::now_v7()));
        fs::create_dir_all(&dir).await.unwrap();
        let old = json!({ "id": "old", "chapterId": "c1", "voice": "v", "format": "mp3" });
        let other = json!({ "id": "other", "chapterId": "c2", "voice": "v", "format": "mp3" });
        fs::write(dir.join("old.mp3"), b"a").await.unwrap();
        fs::write(dir.join("old.json"), b"{}").await.unwrap();
        merge_into_index(&dir, &[old.clone(), other.clone()])
            .await
            .unwrap();
        assert_eq!(read_index(&dir).await.len(), 2);

        let new = json!({ "id": "new", "chapterId": "c1", "voice": "v", "format": "mp3" });
        merge_into_index(&dir, std::slice::from_ref(&new))
            .await
            .unwrap();
        let index = read_index(&dir).await;
        assert_eq!(index, vec![other, new]);
        assert!(!dir.join("old.mp3").exists());
        assert!(!dir.join("old.json").exists());
        let _ = fs::remove_dir_all(&dir).await;
    }
}
