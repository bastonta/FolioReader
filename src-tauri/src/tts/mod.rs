//! Offline text-to-speech: Silero TTS v5 (Russian, 5 voices) with silero-stress, run by ONNX
//! Runtime.
//!
//! The models come as one pack from the Folio server (`GET /api/tts/device-models`, built by
//! `folio/tools/silero_export`): the frontend fetches the manifest and has each file downloaded
//! with a fresh token (`tts_download_pack_file`), then installs the pack (`tts_install_pack`)
//! into `{base}/tts/{pack id}/`. Once installed it works offline.
//!
//! Synthesis (`tts_synthesize`): text → `normalize` (numbers, Roman numerals, abbreviations as
//! words) → `SileroVoice::prepare` (what the model reads) → `Stress` (stress marks, ё) →
//! `SileroVoice::synthesize`. It returns raw PCM to the frontend, which plays it with the Web
//! Audio API: `u32` LE sample rate followed by mono `f32` LE samples.

mod bert;
mod normalize;
mod numerals;
mod onnx;
mod silero;
mod stress;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::ipc::{Channel, Response};
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;

use crate::fs_manager::{download_client, unauthorized_error};

/// The pack the app runs. Other packs a server lists are ignored.
pub const PACK_ID: &str = "silero-v5-ru";
const MANIFEST: &str = "manifest.json";
const MIN_SPEED: f32 = 0.5;
const MAX_SPEED: f32 = 2.5;
/// Pieces of text longer than this (in model symbols) are synthesized one sentence at a time.
const MAX_PIECE_CHARS: usize = 400;

/// `manifest.json` of a pack, as the server lists it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackManifest {
    pub id: String,
    pub version: u32,
    pub language: String,
    #[serde(default)]
    pub license: String,
    pub voices: Vec<PackVoice>,
    pub files: Vec<PackFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackVoice {
    pub id: String,
    pub name: String,
    pub gender: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackFile {
    pub name: String,
    pub size: u64,
    pub sha256: String,
}

/// A voice of the installed pack (`tts_list_voices`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TtsVoice {
    pub id: String,
    pub lang: String,
    pub name: String,
    pub gender: String,
}

/// The installed pack (`tts_installed_pack`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPack {
    pub id: String,
    pub version: u32,
    pub size_bytes: u64,
    pub voices: Vec<TtsVoice>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileProgress {
    pub received: u64,
    pub total: u64,
}

struct Engine {
    voice: silero::SileroVoice,
    stress: stress::Stress,
}

#[derive(Default)]
pub struct TtsState {
    /// Loaded on first use; one synthesis at a time.
    engine: Mutex<Option<Arc<std::sync::Mutex<Engine>>>>,
    downloads: Mutex<HashSet<String>>,
}

fn tts_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(crate::get_app_base_dir(app)?.join("tts"))
}

fn pack_dir(tts_dir: &Path) -> PathBuf {
    tts_dir.join(PACK_ID)
}

fn staging_dir(tts_dir: &Path) -> PathBuf {
    tts_dir.join(format!(".{PACK_ID}.download"))
}

/// A file name of a manifest that cannot leave its directory.
fn is_plain_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn check_manifest(manifest: &PackManifest) -> Result<(), String> {
    if manifest.id != PACK_ID {
        return Err(format!("Unsupported voice pack '{}'", manifest.id));
    }
    if manifest.files.is_empty()
        || manifest
            .files
            .iter()
            .any(|f| !is_plain_name(&f.name) || f.name == MANIFEST || f.sha256.len() != 64)
    {
        return Err("The voice pack manifest is invalid".to_string());
    }
    Ok(())
}

/// Piper voices of earlier versions (`voices/`, `espeak-ng-data/`): removed once Silero is in.
fn remove_legacy_voices(tts_dir: &Path) {
    for name in ["voices", "espeak-ng-data"] {
        let dir = tts_dir.join(name);
        if dir.is_dir() {
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}

fn read_installed(tts_dir: &Path) -> Option<PackManifest> {
    let dir = pack_dir(tts_dir);
    let manifest: PackManifest =
        serde_json::from_str(&std::fs::read_to_string(dir.join(MANIFEST)).ok()?).ok()?;
    let complete = manifest
        .files
        .iter()
        .all(|f| std::fs::metadata(dir.join(&f.name)).is_ok_and(|m| m.len() == f.size));
    (manifest.id == PACK_ID && complete).then_some(manifest)
}

fn voices_of(manifest: &PackManifest) -> Vec<TtsVoice> {
    manifest
        .voices
        .iter()
        .map(|v| TtsVoice {
            id: v.id.clone(),
            lang: manifest.language.clone(),
            name: v.name.clone(),
            gender: v.gender.clone(),
        })
        .collect()
}

#[tauri::command]
pub async fn tts_installed_pack(app: tauri::AppHandle) -> Result<Option<InstalledPack>, String> {
    let dir = tts_dir(&app)?;
    tokio::task::spawn_blocking(move || {
        let manifest = read_installed(&dir)?;
        remove_legacy_voices(&dir);
        Some(InstalledPack {
            id: manifest.id.clone(),
            version: manifest.version,
            size_bytes: manifest.files.iter().map(|f| f.size).sum(),
            voices: voices_of(&manifest),
        })
    })
    .await
    .map_err(|e| format!("Voice pack check failed: {e}"))
}

#[tauri::command]
pub async fn tts_list_voices(app: tauri::AppHandle) -> Result<Vec<TtsVoice>, String> {
    let dir = tts_dir(&app)?;
    Ok(read_installed(&dir)
        .map(|m| voices_of(&m))
        .unwrap_or_default())
}

async fn sha256_file(path: &Path) -> Result<String, String> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || {
        use std::io::Read;
        let mut file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; 1 << 20];
        loop {
            let n = file.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        Ok(hex::encode(hasher.finalize()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Downloads one file of the pack into the staging directory and checks its SHA-256. A file
/// already there with the right digest is kept, so an interrupted download resumes by file.
#[tauri::command]
pub async fn tts_download_pack_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, TtsState>,
    server_url: String,
    token: Option<String>,
    pack_id: String,
    file: PackFile,
    on_progress: Channel<FileProgress>,
) -> Result<(), String> {
    if pack_id != PACK_ID || !is_plain_name(&file.name) || file.name == MANIFEST {
        return Err("Invalid voice pack file".to_string());
    }
    let staging = staging_dir(&tts_dir(&app)?);
    tokio::fs::create_dir_all(&staging)
        .await
        .map_err(|e| format!("Failed to create '{}': {e}", staging.display()))?;
    let target = staging.join(&file.name);
    let expected = file.sha256.to_lowercase();
    if tokio::fs::metadata(&target)
        .await
        .is_ok_and(|m| m.len() == file.size)
        && sha256_file(&target).await.is_ok_and(|d| d == expected)
    {
        let _ = on_progress.send(FileProgress {
            received: file.size,
            total: file.size,
        });
        return Ok(());
    }
    if !state.downloads.lock().await.insert(file.name.clone()) {
        return Err(format!("'{}' is already being downloaded", file.name));
    }
    let result = download_file(&server_url, &token, &file, &target, &expected, &on_progress).await;
    state.downloads.lock().await.remove(&file.name);
    result
}

async fn download_file(
    server_url: &str,
    token: &Option<String>,
    file: &PackFile,
    target: &Path,
    expected: &str,
    on_progress: &Channel<FileProgress>,
) -> Result<(), String> {
    let url = format!(
        "{}/api/tts/device-models/{PACK_ID}/{}",
        server_url.trim_end_matches('/'),
        file.name
    );
    let mut request = download_client()?.get(&url);
    if let Some(t) = token.as_ref().filter(|t| !t.is_empty()) {
        request = request.header("Authorization", format!("Bearer {t}"));
    }
    let mut response = request
        .send()
        .await
        .map_err(|e| format!("Voice download failed: {e}"))?;
    if response.status() == reqwest::StatusCode::UNAUTHORIZED {
        return Err(unauthorized_error("voice pack download"));
    }
    if !response.status().is_success() {
        return Err(format!(
            "Server returned status {} when downloading the voices",
            response.status()
        ));
    }
    let part = target.with_file_name(format!(".{}.part-{}", file.name, uuid::Uuid::now_v7()));
    let result = async {
        let mut out = tokio::fs::File::create(&part)
            .await
            .map_err(|e| format!("Failed to create '{}': {e}", part.display()))?;
        let mut hasher = Sha256::new();
        let mut received = 0u64;
        let mut reported = 0u64;
        let _ = on_progress.send(FileProgress {
            received,
            total: file.size,
        });
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| format!("Voice download interrupted: {e}"))?
        {
            hasher.update(&chunk);
            out.write_all(&chunk)
                .await
                .map_err(|e| format!("Failed to write the voices: {e}"))?;
            received += chunk.len() as u64;
            if received - reported >= 512 * 1024 {
                reported = received;
                let _ = on_progress.send(FileProgress {
                    received,
                    total: file.size,
                });
            }
        }
        out.flush()
            .await
            .map_err(|e| format!("Failed to write the voices: {e}"))?;
        drop(out);
        if received != file.size || hex::encode(hasher.finalize()) != expected {
            return Err(format!("'{}' arrived damaged; try again", file.name));
        }
        tokio::fs::rename(&part, target)
            .await
            .map_err(|e| format!("Failed to save '{}': {e}", file.name))?;
        let _ = on_progress.send(FileProgress {
            received,
            total: file.size,
        });
        Ok(())
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(&part).await;
    }
    result
}

/// Moves a completely downloaded pack into place (replacing an older version), removes the
/// Piper voices of earlier versions, and reloads the engine on next use.
#[tauri::command]
pub async fn tts_install_pack(
    app: tauri::AppHandle,
    state: tauri::State<'_, TtsState>,
    manifest: PackManifest,
) -> Result<InstalledPack, String> {
    check_manifest(&manifest)?;
    let dir = tts_dir(&app)?;
    let staging = staging_dir(&dir);
    for f in &manifest.files {
        let ok = tokio::fs::metadata(staging.join(&f.name))
            .await
            .is_ok_and(|m| m.len() == f.size);
        if !ok {
            return Err(format!(
                "'{}' is missing; download the voices again",
                f.name
            ));
        }
    }
    *state.engine.lock().await = None;
    let json = serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?;
    let installed = manifest.clone();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        // Leftovers of interrupted downloads and files no longer in the pack
        let listed: HashSet<&str> = manifest.files.iter().map(|f| f.name.as_str()).collect();
        for entry in std::fs::read_dir(&staging)
            .map_err(|e| e.to_string())?
            .flatten()
        {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !listed.contains(name.as_str()) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
        std::fs::write(staging.join(MANIFEST), json)
            .map_err(|e| format!("Failed to write the voice pack manifest: {e}"))?;
        let target = pack_dir(&dir);
        if target.exists() {
            std::fs::remove_dir_all(&target)
                .map_err(|e| format!("Failed to replace the old voices: {e}"))?;
        }
        std::fs::rename(&staging, &target)
            .map_err(|e| format!("Failed to install the voices: {e}"))?;
        remove_legacy_voices(&dir);
        Ok(())
    })
    .await
    .map_err(|e| format!("Voice installation failed: {e}"))??;
    Ok(InstalledPack {
        id: installed.id.clone(),
        version: installed.version,
        size_bytes: installed.files.iter().map(|f| f.size).sum(),
        voices: voices_of(&installed),
    })
}

/// Deletes the installed voices and an unfinished download.
#[tauri::command]
pub async fn tts_delete_pack(
    app: tauri::AppHandle,
    state: tauri::State<'_, TtsState>,
) -> Result<(), String> {
    *state.engine.lock().await = None;
    let dir = tts_dir(&app)?;
    for d in [pack_dir(&dir), staging_dir(&dir)] {
        if d.exists() {
            tokio::fs::remove_dir_all(&d)
                .await
                .map_err(|e| format!("Failed to delete the voices: {e}"))?;
        }
    }
    remove_legacy_voices(&dir);
    Ok(())
}

async fn get_engine(
    state: &TtsState,
    tts_dir: &Path,
) -> Result<Arc<std::sync::Mutex<Engine>>, String> {
    let mut slot = state.engine.lock().await;
    if let Some(engine) = slot.as_ref() {
        return Ok(engine.clone());
    }
    if read_installed(tts_dir).is_none() {
        return Err("The voices are not installed".to_string());
    }
    let dir = pack_dir(tts_dir);
    let engine = tokio::task::spawn_blocking(move || -> Result<Engine, String> {
        Ok(Engine {
            voice: silero::SileroVoice::load(&dir)?,
            stress: stress::Stress::load(&dir)?,
        })
    })
    .await
    .map_err(|e| format!("Voice loading task failed: {e}"))??;
    let engine = Arc::new(std::sync::Mutex::new(engine));
    *slot = Some(engine.clone());
    Ok(engine)
}

/// Splits prepared text into pieces of at most `max` characters: at sentence ends, then commas,
/// then spaces.
fn split_pieces(text: &str, max: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest: Vec<char> = text.chars().collect();
    while rest.len() > max {
        let window = &rest[..max];
        let cut = [".!?…", ",;:–", " "]
            .iter()
            .find_map(|set| {
                window
                    .iter()
                    .rposition(|c| set.contains(*c))
                    .filter(|&p| p > max / 3)
            })
            .map_or(max, |p| p + 1);
        out.push(rest[..cut].iter().collect::<String>().trim().to_string());
        rest = rest[cut..].to_vec();
    }
    let last: String = rest.into_iter().collect();
    if !last.trim().is_empty() {
        out.push(last.trim().to_string());
    }
    out
}

fn synthesize_blocking(
    engine: &mut Engine,
    text: &str,
    voice: &str,
    speed: f32,
) -> Result<Vec<f32>, String> {
    let normalized = normalize::normalize(text);
    let prepared = engine.voice.prepare(&normalized);
    // The model reads Russian letters: without any there is nothing to say.
    if !prepared.chars().any(|c| matches!(c, 'а'..='я' | 'ё')) {
        return Ok(Vec::new());
    }
    let max = MAX_PIECE_CHARS.min(engine.voice.max_chars());
    let mut samples = Vec::new();
    for piece in split_pieces(&prepared, max) {
        let stressed = engine.stress.apply(&piece)?;
        samples.extend(engine.voice.synthesize(&stressed, voice, speed)?);
    }
    Ok(samples)
}

fn encode_pcm(sample_rate: u32, samples: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + samples.len() * 4);
    out.extend_from_slice(&sample_rate.to_le_bytes());
    for s in samples {
        out.extend_from_slice(&s.to_le_bytes());
    }
    out
}

/// Synthesizes `text` with voice `voice_id` of the installed pack. Returns `u32` LE sample rate
/// + `f32` LE samples.
#[tauri::command]
pub async fn tts_synthesize(
    app: tauri::AppHandle,
    state: tauri::State<'_, TtsState>,
    voice_id: String,
    text: String,
    speed: Option<f32>,
) -> Result<Response, String> {
    let engine = get_engine(&state, &tts_dir(&app)?).await?;
    let speed = speed
        .filter(|s| s.is_finite())
        .unwrap_or(1.0)
        .clamp(MIN_SPEED, MAX_SPEED);
    let text = text.replace('\0', " ");
    let bytes = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let mut engine = engine
            .lock()
            .map_err(|_| "The voice engine is unavailable".to_string())?;
        if !engine.voice.has_speaker(&voice_id) {
            return Err(format!("Unknown voice '{voice_id}'"));
        }
        let samples = synthesize_blocking(&mut engine, &text, &voice_id, speed)?;
        Ok(encode_pcm(engine.voice.sample_rate, &samples))
    })
    .await
    .map_err(|e| format!("Speech synthesis task failed: {e}"))??;
    Ok(Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pcm_layout() {
        let bytes = encode_pcm(48000, &[0.5, -1.0]);
        assert_eq!(&bytes[..4], &48000u32.to_le_bytes());
        assert_eq!(&bytes[4..8], &0.5f32.to_le_bytes());
        assert_eq!(&bytes[8..12], &(-1.0f32).to_le_bytes());
    }

    #[test]
    fn plain_names_only() {
        assert!(is_plain_name("vocoder.onnx"));
        assert!(!is_plain_name("../x"));
        assert!(!is_plain_name(".hidden"));
        assert!(!is_plain_name("a/b"));
    }

    #[test]
    fn pieces_split_at_sentences() {
        let text = "раз два три. четыре пять шесть, семь восемь девять десять.";
        let pieces = split_pieces(text, 30);
        assert!(pieces.iter().all(|p| p.chars().count() <= 30), "{pieces:?}");
        assert_eq!(pieces.join(" "), text);
        assert_eq!(pieces[0], "раз два три.");
    }

    /// Checks the port against the original Python models on a built pack:
    /// `FOLIO_SILERO_PACK=/path/to/silero-v5-ru cargo test tts -- --include-ignored`
    fn pack() -> PathBuf {
        PathBuf::from(std::env::var("FOLIO_SILERO_PACK").expect("FOLIO_SILERO_PACK"))
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fixtures {
        stress: Vec<StressCase>,
        speech: Vec<SpeechCase>,
    }
    #[derive(Deserialize)]
    struct StressCase {
        input: String,
        output: String,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct SpeechCase {
        text: String,
        speaker: String,
        ids: Vec<i64>,
        samples: usize,
        audio_f32_base64: String,
    }

    fn fixtures() -> Fixtures {
        serde_json::from_str(&std::fs::read_to_string(pack().join("fixtures.json")).unwrap())
            .unwrap()
    }

    #[test]
    #[ignore]
    fn stress_matches_silero_stress() {
        let mut stress = stress::Stress::load(&pack()).expect("stress models");
        let mut failed = Vec::new();
        for case in fixtures().stress {
            let got = stress.apply(&case.input).unwrap();
            if got != case.output {
                failed.push(format!(
                    "\n  in:   {}\n  want: {}\n  got:  {got}",
                    case.input, case.output
                ));
            }
        }
        assert!(failed.is_empty(), "{}", failed.concat());
    }

    #[test]
    #[ignore]
    fn speech_matches_silero() {
        use base64::Engine as _;
        let mut voice = silero::SileroVoice::load(&pack()).expect("speech models");
        for case in fixtures().speech {
            assert_eq!(voice.ids(&case.text), case.ids, "ids of {}", case.text);
            let audio = voice.synthesize(&case.text, &case.speaker, 1.0).unwrap();
            assert_eq!(audio.len(), case.samples, "length of {}", case.text);
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(&case.audio_f32_base64)
                .unwrap();
            let want: Vec<f32> = bytes
                .as_chunks::<4>()
                .0
                .iter()
                .map(|c| f32::from_le_bytes(*c))
                .collect();
            let diff = audio
                .iter()
                .zip(&want)
                .map(|(a, b)| (a - b).abs())
                .fold(0f32, f32::max);
            assert!(diff < 2e-3, "{}: max diff {diff}", case.text);
        }
    }

    /// Downloads the pack from a live Folio server and installs it in a temporary directory:
    /// `FOLIO_TTS_TEST_URL=http://… FOLIO_TTS_TEST_TOKEN=… cargo test tts::tests::downloads -- --ignored`
    #[tokio::test]
    #[ignore]
    async fn downloads_the_pack_from_a_server() {
        let url = std::env::var("FOLIO_TTS_TEST_URL").expect("FOLIO_TTS_TEST_URL");
        let token = std::env::var("FOLIO_TTS_TEST_TOKEN").ok();
        let mut request = download_client().unwrap().get(format!(
            "{}/api/tts/device-models",
            url.trim_end_matches('/')
        ));
        if let Some(t) = &token {
            request = request.bearer_auth(t);
        }
        #[derive(Deserialize)]
        struct List {
            packs: Vec<PackManifest>,
        }
        let list: List = request.send().await.unwrap().json().await.unwrap();
        let manifest = list
            .packs
            .into_iter()
            .find(|p| p.id == PACK_ID)
            .expect("pack on the server");
        check_manifest(&manifest).unwrap();

        let tts = std::env::temp_dir().join(format!("folio-tts-download-{}", uuid::Uuid::now_v7()));
        let staging = staging_dir(&tts);
        std::fs::create_dir_all(&staging).unwrap();
        let channel: Channel<FileProgress> = Channel::new(|_| Ok(()));
        for f in &manifest.files {
            download_file(&url, &token, f, &staging.join(&f.name), &f.sha256, &channel)
                .await
                .unwrap();
        }
        // What tts_install_pack does once the files are in
        std::fs::write(
            staging.join(MANIFEST),
            serde_json::to_string(&manifest).unwrap(),
        )
        .unwrap();
        std::fs::rename(&staging, pack_dir(&tts)).unwrap();
        let installed = read_installed(&tts).expect("installed pack");
        assert_eq!(installed.version, manifest.version);

        // A file that does not match its digest is refused and not kept.
        let mut bad = manifest.files[0].clone();
        bad.sha256 = "0".repeat(64);
        let target = tts.join("bad");
        assert!(
            download_file(&url, &token, &bad, &target, &bad.sha256, &channel)
                .await
                .is_err()
        );
        assert!(!target.exists());

        // The installed pack speaks.
        let dir = pack_dir(&tts);
        let mut engine = Engine {
            voice: silero::SileroVoice::load(&dir).unwrap(),
            stress: stress::Stress::load(&dir).unwrap(),
        };
        let samples =
            synthesize_blocking(&mut engine, "Глава IV. В 1912 году.", "baya", 1.0).unwrap();
        assert!(samples.len() > 48000);
        let _ = std::fs::remove_dir_all(&tts);
    }

    /// Writes a WAV of a passage: `FOLIO_TTS_TEST_TEXT`, `FOLIO_TTS_TEST_VOICE`, `FOLIO_TTS_TEST_WAV`.
    #[test]
    #[ignore]
    fn synthesizes_a_passage() {
        let dir = pack();
        let mut engine = Engine {
            voice: silero::SileroVoice::load(&dir).unwrap(),
            stress: stress::Stress::load(&dir).unwrap(),
        };
        let text = std::env::var("FOLIO_TTS_TEST_TEXT").unwrap_or_else(|_| {
            "В 1912 году, в начале XX века, Пётр I уже не правил. Глава IV.".to_string()
        });
        let voice = std::env::var("FOLIO_TTS_TEST_VOICE").unwrap_or_else(|_| "xenia".to_string());
        let started = std::time::Instant::now();
        let samples = synthesize_blocking(&mut engine, &text, &voice, 1.0).unwrap();
        let seconds = samples.len() as f32 / engine.voice.sample_rate as f32;
        println!(
            "{seconds:.1} s of audio in {:.2} s: {}",
            started.elapsed().as_secs_f32(),
            normalize::normalize(&text)
        );
        assert!(seconds > 1.0);
        if let Ok(path) = std::env::var("FOLIO_TTS_TEST_WAV") {
            std::fs::write(path, wav(engine.voice.sample_rate, &samples)).unwrap();
        }
    }

    fn wav(rate: u32, samples: &[f32]) -> Vec<u8> {
        let data: Vec<u8> = samples
            .iter()
            .flat_map(|s| ((s.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes())
            .collect();
        let mut out = Vec::with_capacity(44 + data.len());
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&(36 + data.len() as u32).to_le_bytes());
        out.extend_from_slice(b"WAVEfmt ");
        out.extend_from_slice(&16u32.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&rate.to_le_bytes());
        out.extend_from_slice(&(rate * 2).to_le_bytes());
        out.extend_from_slice(&2u16.to_le_bytes());
        out.extend_from_slice(&16u16.to_le_bytes());
        out.extend_from_slice(b"data");
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&data);
        out
    }
}
