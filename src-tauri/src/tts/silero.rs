//! Silero TTS v5_ru (CC BY-NC-SA 4.0) on ONNX Runtime: what `MultiTTSModel.forward` and the
//! vocoder wrapper of the original package do around the five graphs of the pack.
//!
//! text ids → duration predictor → duration rules → pitch predictor → encoder → length regulator
//! (each token's row repeated for its frames) → decoder (mel) → vocoder (magnitude and phase)
//! → ISTFT → 48 kHz samples.

use super::onnx;
use ort::session::Session;
use realfft::{ComplexToReal, RealFftPlanner, num_complex::Complex};
use serde::Deserialize;
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IstftConfig {
    n_fft: usize,
    hop: usize,
    win: usize,
    padding: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TtsConfig {
    symbols: Vec<String>,
    symbol_to_id: HashMap<String, i64>,
    sos: String,
    eos: String,
    speakers: HashMap<String, i64>,
    sample_rate: u32,
    istft: IstftConfig,
    max_frames: usize,
    max_tokens: usize,
}

pub struct SileroVoice {
    dur: Session,
    pitch: Session,
    encoder: Session,
    decoder: Session,
    vocoder: Session,
    symbol_to_id: HashMap<char, i64>,
    /// Characters the model reads (the symbols without padding, start and end)
    allowed: Vec<char>,
    sos: i64,
    eos: i64,
    speakers: HashMap<String, i64>,
    pub sample_rate: u32,
    max_frames: usize,
    max_tokens: usize,
    n_fft: usize,
    hop: usize,
    win: usize,
    window: Vec<f32>,
    ifft: Arc<dyn ComplexToReal<f32>>,
}

impl SileroVoice {
    pub fn load(dir: &Path) -> Result<Self, String> {
        let text =
            std::fs::read_to_string(dir.join("tts.json")).map_err(|e| format!("tts.json: {e}"))?;
        let cfg: TtsConfig = serde_json::from_str(&text).map_err(|e| format!("tts.json: {e}"))?;
        if cfg.istft.padding != "same" || cfg.istft.win != cfg.istft.n_fft {
            return Err("tts.json: unsupported ISTFT settings".to_string());
        }
        let single = |s: &str| s.chars().next().filter(|_| s.chars().count() == 1);
        let mut symbol_to_id = HashMap::new();
        for (s, id) in &cfg.symbol_to_id {
            if let Some(c) = single(s) {
                symbol_to_id.insert(c, *id);
            }
        }
        // symbols[0..3] are padding, end and start (`_~|`): never read from text.
        let allowed: Vec<char> = cfg
            .symbols
            .iter()
            .skip(3)
            .filter_map(|s| single(s))
            .collect();
        let sos = *cfg
            .symbol_to_id
            .get(&cfg.sos)
            .ok_or("tts.json: no start symbol")?;
        let eos = *cfg
            .symbol_to_id
            .get(&cfg.eos)
            .ok_or("tts.json: no end symbol")?;
        let win = cfg.istft.win;
        // torch.hann_window (periodic)
        let window = (0..win)
            .map(|n| {
                (0.5 - 0.5 * (2.0 * std::f64::consts::PI * n as f64 / win as f64).cos()) as f32
            })
            .collect();
        let ifft = RealFftPlanner::<f32>::new().plan_fft_inverse(cfg.istft.n_fft);
        Ok(SileroVoice {
            dur: onnx::session(&dir.join("dur.onnx"))?,
            pitch: onnx::session(&dir.join("pitch.onnx"))?,
            encoder: onnx::session(&dir.join("encoder.onnx"))?,
            decoder: onnx::session(&dir.join("decoder.onnx"))?,
            vocoder: onnx::session(&dir.join("vocoder.onnx"))?,
            symbol_to_id,
            allowed,
            sos,
            eos,
            speakers: cfg.speakers,
            sample_rate: cfg.sample_rate,
            max_frames: cfg.max_frames,
            max_tokens: cfg.max_tokens,
            n_fft: cfg.istft.n_fft,
            hop: cfg.istft.hop,
            win,
            window,
            ifft,
        })
    }

    pub fn has_speaker(&self, speaker: &str) -> bool {
        self.speakers.contains_key(speaker)
    }

    /// The model's `prepare_text_input`: lower case, its dashes, only the characters it reads
    /// (`+` stress marks included), single spaces.
    pub fn prepare(&self, text: &str) -> String {
        let lowered = text.to_lowercase().replace('—', "–").replace('‑', "-");
        let mut out = String::with_capacity(lowered.len());
        let mut space = false;
        for c in lowered.chars() {
            let c = if c.is_whitespace() { ' ' } else { c };
            if !self.allowed.contains(&c) {
                continue;
            }
            if c == ' ' {
                if space || out.is_empty() {
                    continue;
                }
                space = true;
            } else {
                space = false;
            }
            out.push(c);
        }
        out.trim_end().to_string()
    }

    pub fn ids(&self, stressed: &str) -> Vec<i64> {
        let mut ids = vec![self.sos];
        ids.extend(
            stressed
                .chars()
                .filter_map(|c| self.symbol_to_id.get(&c).copied()),
        );
        ids.push(self.eos);
        ids
    }

    /// Longest text (in model symbols) one synthesis takes: the positional encodings end there.
    pub fn max_chars(&self) -> usize {
        // A symbol averages under 8 frames; keep well inside both limits.
        (self.max_tokens - 2).min(self.max_frames / 12)
    }

    /// Mono samples at `sample_rate` for stressed, prepared text. `speed` > 1 is faster.
    pub fn synthesize(
        &mut self,
        stressed: &str,
        speaker: &str,
        speed: f32,
    ) -> Result<Vec<f32>, String> {
        let speaker_id = *self
            .speakers
            .get(speaker)
            .ok_or_else(|| format!("Unknown voice '{speaker}'"))?;
        let ids = self.ids(stressed);
        let n = ids.len();
        if n <= 3 {
            return Ok(Vec::new());
        }
        let seq = || onnx::i64_tensor(&[1, n], ids.clone());
        let spk = || onnx::i64_tensor(&[1], vec![speaker_id]);

        let outputs = self
            .dur
            .run(ort::inputs!["sequence" => seq()?, "speaker_ids" => spk()?])
            .map_err(|e| format!("duration predictor: {e}"))?;
        let (_, log_dur) = onnx::output_f32(&outputs, "log_dur")?;
        drop(outputs);
        let durs = duration_frames(&log_dur, speed);

        let outputs = self
            .pitch
            .run(ort::inputs!["sequence" => seq()?, "speaker_ids" => spk()?])
            .map_err(|e| format!("pitch predictor: {e}"))?;
        let (_, mut pitch) = onnx::output_f32(&outputs, "pitch")?;
        drop(outputs);
        // update_pitch_coef with coefficients of 1: values near zero become zero.
        for p in pitch.iter_mut() {
            if p.abs() < 0.001 {
                *p = 0.0;
            }
        }

        let outputs = self
            .encoder
            .run(ort::inputs![
                "sequence" => seq()?,
                "speaker_ids" => spk()?,
                "pitch" => onnx::f32_tensor(&[1, 1, n], pitch)?,
            ])
            .map_err(|e| format!("encoder: {e}"))?;
        let (shape, encoded) = onnx::output_f32(&outputs, "encoded")?;
        drop(outputs);
        let dim = *shape.get(2).ok_or("encoder output shape")?;

        // Length regulator
        let total: usize = durs.iter().sum();
        if total == 0 {
            return Ok(Vec::new());
        }
        if total > self.max_frames {
            return Err("The sentence is too long to synthesize at once".to_string());
        }
        let mut frames = Vec::with_capacity(total * dim);
        for (i, d) in durs.iter().enumerate() {
            let row = &encoded[i * dim..(i + 1) * dim];
            for _ in 0..*d {
                frames.extend_from_slice(row);
            }
        }
        let outputs = self
            .decoder
            .run(ort::inputs!["frames" => onnx::f32_tensor(&[1, total, dim], frames)?])
            .map_err(|e| format!("decoder: {e}"))?;
        let (mel_shape, mel) = onnx::output_f32(&outputs, "mel")?;
        drop(outputs);

        let outputs = self
            .vocoder
            .run(ort::inputs!["mel" => onnx::f32_tensor(&mel_shape, mel)?])
            .map_err(|e| format!("vocoder: {e}"))?;
        let (spec_shape, mag) = onnx::output_f32(&outputs, "mag")?;
        let (_, cos) = onnx::output_f32(&outputs, "cos")?;
        let (_, sin) = onnx::output_f32(&outputs, "sin")?;
        drop(outputs);
        let bins = *spec_shape.get(1).ok_or("vocoder output shape")?;
        let t = *spec_shape.get(2).ok_or("vocoder output shape")?;
        self.istft(&mag, &cos, &sin, bins, t)
    }

    /// The package's ISTFT ("same" padding): inverse real FFT of every frame, Hann window,
    /// overlap-add, divided by the summed squared window.
    fn istft(
        &self,
        mag: &[f32],
        cos: &[f32],
        sin: &[f32],
        bins: usize,
        t: usize,
    ) -> Result<Vec<f32>, String> {
        if bins != self.n_fft / 2 + 1 {
            return Err("vocoder output does not match the ISTFT".to_string());
        }
        let size = (t - 1) * self.hop + self.win;
        let mut y = vec![0f32; size];
        let mut envelope = vec![0f32; size];
        let mut spectrum = self.ifft.make_input_vec();
        let mut frame = self.ifft.make_output_vec();
        let scale = 1.0 / self.n_fft as f32;
        for ti in 0..t {
            for (f, bin) in spectrum.iter_mut().enumerate() {
                let i = f * t + ti;
                *bin = Complex::new(mag[i] * cos[i], mag[i] * sin[i]);
            }
            // irfft ignores the imaginary parts of the DC and Nyquist bins.
            spectrum[0].im = 0.0;
            if let Some(last) = spectrum.last_mut() {
                last.im = 0.0;
            }
            self.ifft
                .process(&mut spectrum, &mut frame)
                .map_err(|e| format!("ISTFT: {e}"))?;
            let at = ti * self.hop;
            for k in 0..self.win {
                y[at + k] += frame[k] * scale * self.window[k];
                envelope[at + k] += self.window[k] * self.window[k];
            }
        }
        let pad = (self.win - self.hop) / 2;
        if size <= 2 * pad {
            return Ok(Vec::new());
        }
        Ok(y[pad..size - pad]
            .iter()
            .zip(&envelope[pad..size - pad])
            .map(|(s, e)| if *e > 1e-11 { s / e } else { 0.0 })
            .collect())
    }
}

/// Frames per token from predicted log durations: the rules of `MultiTTSModel.forward` for a
/// text without pauses, `speed` in place of its `durs_rate`.
pub fn duration_frames(log_dur: &[f32], speed: f32) -> Vec<usize> {
    let n = log_dur.len();
    let mut d: Vec<f32> = log_dur
        .iter()
        .map(|x| (x.exp() - 1.0).max(0.0).round_ties_even())
        .collect();
    if n == 0 {
        return Vec::new();
    }
    d[0] = d[0].min(5.0);
    let speed = if speed.is_finite() && speed > 0.0 {
        speed
    } else {
        1.0
    };
    for x in d.iter_mut() {
        *x = (*x / speed).round_ties_even();
    }
    d[0] = d[0].min(5.0);
    d[n - 1] = d[n - 1].min(7.0);
    if n >= 2 {
        d[n - 2] = 13.0;
    }
    if n >= 3 {
        d[n - 3] = d[n - 3].min(13.0);
    }
    // round(x + 0.5) of the length regulator is the same integer for these whole numbers
    d.into_iter().map(|x| x.max(0.0) as usize).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duration_rules() {
        // exp(x) - 1 = 3.0, 7.0, 20.0, 1.0
        let ld: Vec<f32> = [4.0f32, 8.0, 21.0, 2.0, 2.0]
            .iter()
            .map(|v| v.ln())
            .collect();
        assert_eq!(duration_frames(&ld, 1.0), vec![3, 7, 13, 13, 1]);
        assert_eq!(duration_frames(&ld, 2.0), vec![2, 4, 10, 13, 0]);
    }
}
