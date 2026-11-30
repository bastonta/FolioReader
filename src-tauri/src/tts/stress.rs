//! Russian stress marks and ё: a port of silero-stress 1.5 (MIT) on its models converted to
//! ONNX. `apply` = homograph solver (phrase rules, else BERT), then the n-gram accentor, both
//! with silero-stress's defaults. The behaviour, quirks included, follows the Python code so
//! that the output is the same (`fixtures.json` of the pack checks it).

use super::bert::BertTokenizer;
use super::onnx;
use ort::session::Session;
use std::collections::HashMap;
use std::path::Path;

/// Variants of a homograph with the phrases (lower case) that select them, in rule order.
type PhraseRules = Vec<(String, Vec<Vec<char>>)>;
/// `phrases.json`: homograph, then variants with their phrases.
type PhrasesFile = Vec<(String, Vec<(String, Vec<String>)>)>;

const VOWELS: &str = "аоуыэиеяёю";
const STRESS: char = '+';

pub struct Stress {
    accentor: Session,
    homosolver: Session,
    ngrams: HashMap<String, i64>,
    unk: i64,
    exceptions: HashMap<String, (usize, i64)>,
    /// Homograph → its variants, sorted (the solver picks index 0 or 1)
    homodict: HashMap<String, Vec<String>>,
    /// Homograph → variants with their phrases (lower case), in rule order
    phrases: HashMap<String, PhraseRules>,
    tokenizer: BertTokenizer,
}

fn read_json<T: serde::de::DeserializeOwned>(dir: &Path, name: &str) -> Result<T, String> {
    let text = std::fs::read_to_string(dir.join(name)).map_err(|e| format!("{name}: {e}"))?;
    serde_json::from_str(&text).map_err(|e| format!("{name}: {e}"))
}

fn is_cyrillic(c: char) -> bool {
    matches!(c, 'а'..='я' | 'А'..='Я' | 'ё' | 'Ё')
}

fn lower(s: &[char]) -> Vec<char> {
    s.iter().flat_map(|c| c.to_lowercase()).collect()
}

fn upper_char(c: char) -> Vec<char> {
    c.to_uppercase().collect()
}

impl Stress {
    pub fn load(dir: &Path) -> Result<Self, String> {
        let ngram_text = std::fs::read_to_string(dir.join("ngrams.txt"))
            .map_err(|e| format!("ngrams.txt: {e}"))?;
        let ngrams: HashMap<String, i64> = ngram_text
            .lines()
            .enumerate()
            .map(|(i, g)| (g.to_string(), i as i64))
            .collect();
        let unk = *ngrams.get("UNK").ok_or("ngrams.txt has no UNK")?;
        let raw_exceptions: HashMap<String, (i64, i64)> = read_json(dir, "exceptions.json")?;
        let exceptions = raw_exceptions
            .into_iter()
            .filter(|(_, (s, _))| *s >= 0)
            .map(|(w, (s, y))| (w, (s as usize, y)))
            .collect();
        let homodict: HashMap<String, Vec<String>> = read_json(dir, "homodict.json")?;
        let raw_phrases: PhrasesFile = read_json(dir, "phrases.json")?;
        let phrases = raw_phrases
            .into_iter()
            .map(|(word, variants)| {
                let variants = variants
                    .into_iter()
                    .map(|(v, ps)| {
                        let ps = ps
                            .iter()
                            .map(|p| lower(&p.chars().collect::<Vec<_>>()))
                            .collect();
                        (v, ps)
                    })
                    .collect();
                (word, variants)
            })
            .collect();
        Ok(Stress {
            accentor: onnx::session(&dir.join("accentor.onnx"))?,
            homosolver: onnx::session(&dir.join("homosolver.onnx"))?,
            ngrams,
            unk,
            exceptions,
            homodict,
            phrases,
            tokenizer: BertTokenizer::load(dir)?,
        })
    }

    /// `sentence` with `+` before stressed vowels and ё restored.
    pub fn apply(&mut self, sentence: &str) -> Result<String, String> {
        let with_homographs = self.solve_homographs(sentence)?;
        self.accentuate(&with_homographs)
    }

    // ------------------------------------------------------------ homograph solver

    fn solve_homographs(&mut self, sentence: &str) -> Result<String, String> {
        let chars: Vec<char> = sentence.chars().collect();
        let window = self.tokenizer.config.window_size / 2;
        // (start, end, word, prediction source)
        enum Pred {
            Rule(String),
            Neural { ids: Vec<i64>, start: i64, end: i64 },
        }
        let mut found: Vec<(usize, usize, Vec<char>, Pred)> = Vec::new();
        let is_run = |c: char| is_cyrillic(c) || c == STRESS;
        let mut i = 0;
        while i < chars.len() {
            if !is_run(chars[i]) {
                i += 1;
                continue;
            }
            let start = i;
            while i < chars.len() && is_run(chars[i]) {
                i += 1;
            }
            let end = i;
            // `(?=.*[а-яё])`: a Cyrillic letter at or after the start, on the same line
            if !chars[start..]
                .iter()
                .take_while(|c| **c != '\n')
                .any(|c| is_cyrillic(*c))
            {
                continue;
            }
            let word = chars[start..end].to_vec();
            let word_lower: String = lower(&word).into_iter().collect();
            let in_dict = self.homodict.contains_key(&word_lower);
            let rules = self.phrases.get(&word_lower);
            if !in_dict && rules.is_none() {
                continue;
            }
            let left = clean_text(&chars[..start], true);
            let left: String = {
                let c: Vec<char> = left.chars().collect();
                c[c.len().saturating_sub(window)..].iter().collect()
            };
            let right: String = clean_text(&chars[end..], false)
                .chars()
                .take(window)
                .collect();
            let raw_mark = format!("{left} [HOMO] {word_lower} [/HOMO] {right}")
                .trim()
                .to_string();
            if let Some(variant) = rules.and_then(|r| match_phrases(r, &raw_mark)) {
                found.push((start, end, word, Pred::Rule(variant)));
                continue;
            }
            if !in_dict {
                continue;
            }
            let ids = self.tokenizer.encode(&raw_mark);
            let cfg = &self.tokenizer.config;
            let (Some(s), Some(e)) = (
                ids.iter().position(|x| *x == cfg.homo_start),
                ids.iter().position(|x| *x == cfg.homo_end),
            ) else {
                continue;
            };
            found.push((
                start,
                end,
                word,
                Pred::Neural {
                    ids,
                    start: s as i64,
                    end: e as i64,
                },
            ));
        }
        if found.is_empty() {
            return Ok(sentence.to_string());
        }

        // The Python solver runs all homographs of a sentence as one padded batch without an
        // attention mask, so the padding is part of each input: pad to the batch's length.
        let max_len = found
            .iter()
            .filter_map(|(.., p)| match p {
                Pred::Neural { ids, .. } => Some(ids.len()),
                Pred::Rule(_) => None,
            })
            .max()
            .unwrap_or(0);
        let pad = self.tokenizer.config.pad;
        let mut preds: Vec<String> = Vec::with_capacity(found.len());
        for (_, _, word, pred) in &found {
            match pred {
                Pred::Rule(v) => preds.push(v.clone()),
                Pred::Neural { ids, start, end } => {
                    let mut input = ids.clone();
                    input.resize(max_len, pad);
                    let outputs = self
                        .homosolver
                        .run(ort::inputs![
                            "input_ids" => onnx::i64_tensor(&[1, max_len], input)?,
                            "start" => onnx::i64_tensor(&[1], vec![*start])?,
                            "end" => onnx::i64_tensor(&[1], vec![*end])?,
                        ])
                        .map_err(|e| format!("homograph solver: {e}"))?;
                    let (_, logits) = onnx::output_f32(&outputs, "logits")?;
                    let index = usize::from(logits.first().copied().unwrap_or(0.0) > 0.0);
                    let key: String = lower(word).into_iter().collect();
                    let variants = self.homodict.get(&key).ok_or("homograph missing")?;
                    preds.push(
                        variants
                            .get(index)
                            .or(variants.first())
                            .cloned()
                            .unwrap_or_default(),
                    );
                }
            }
        }

        let mut out = chars;
        let mut offset = 0usize;
        for ((start, end, word, _), pred) in found.iter().zip(preds) {
            let (start, end) = (start + offset, end + offset);
            let pred: Vec<char> = pred.chars().collect();
            let Some(stress_idx) = pred.iter().position(|c| *c == STRESS) else {
                continue;
            };
            let clean: Vec<char> = pred.iter().copied().filter(|c| *c != STRESS).collect();
            // Python zips the original word and the prediction: the shorter one decides.
            let mut cased: Vec<char> = Vec::new();
            for (c1, c2) in word.iter().zip(clean.iter()) {
                if c1.is_lowercase() {
                    cased.extend(c2.to_lowercase());
                } else {
                    cased.extend(upper_char(*c2));
                }
            }
            // stress_single_vowel is on: the mark always goes in.
            let at = stress_idx.min(cased.len());
            cased.insert(at, STRESS);
            offset += 1;
            out.splice(start..end.min(out.len()), cased);
        }
        Ok(out.into_iter().collect())
    }

    // ------------------------------------------------------------ accentor

    fn accentuate(&mut self, sentence: &str) -> Result<String, String> {
        let (raw_tokens, clean_tokens, mask) = tokenize(sentence);
        let to_predict: Vec<usize> = (0..raw_tokens.len()).filter(|&i| mask[i]).collect();
        let preds = self.predict(
            &to_predict
                .iter()
                .map(|&i| clean_tokens[i].as_str())
                .collect::<Vec<_>>(),
        )?;
        let mut pred_of: HashMap<usize, (usize, f32, usize, f32)> = HashMap::new();
        for (k, &i) in to_predict.iter().enumerate() {
            pred_of.insert(i, preds[k]);
        }

        let mut out = String::with_capacity(sentence.len() + 16);
        for (idx, raw) in raw_tokens.iter().enumerate() {
            if !mask[idx] {
                out.push_str(raw);
                continue;
            }
            let clean = &clean_tokens[idx];
            let mut raw_word: Vec<char> = raw.chars().collect();
            let raw_lower = lower(&raw_word);
            let have_stress = raw_lower.contains(&STRESS);
            let have_yo = raw_lower.contains(&'ё');
            if have_stress && have_yo {
                out.push_str(raw);
                continue;
            }
            if !have_stress && have_yo {
                // One mark before every ё the text has.
                let positions: Vec<usize> = raw_lower
                    .iter()
                    .enumerate()
                    .filter(|(_, c)| **c == 'ё')
                    .map(|(i, _)| i)
                    .collect();
                for (k, pos) in positions.iter().enumerate() {
                    let at = (pos + k).min(raw_word.len());
                    raw_word.insert(at, STRESS);
                }
                out.extend(raw_word);
                continue;
            }
            if let Some(&(exc_stress, exc_yo)) = self.exceptions.get(clean) {
                out.push_str(&accentuate_exception(
                    &raw_word,
                    have_stress,
                    exc_stress,
                    exc_yo,
                ));
                continue;
            }
            let Some(&(stress_pred, stress_prob, yo_pred, yo_prob)) = pred_of.get(&idx) else {
                out.push_str(raw);
                continue;
            };
            let mut stressed_vowel_ids = vec![stress_pred as i64];
            let passed_stress = stress_prob > 0.5;
            let mut set_stress = passed_stress && !have_stress;
            let yo_vowel_ids = [yo_pred as i64];
            let set_yo = yo_prob > 0.5;
            if have_stress {
                stressed_vowel_ids = raw_lower
                    .split(|c| *c == STRESS)
                    .map(|part| part.iter().filter(|c| VOWELS.contains(**c)).count() as i64)
                    .collect();
            }
            let vowel_ids: Vec<usize> = raw_lower
                .iter()
                .enumerate()
                .filter(|(_, c)| VOWELS.contains(**c))
                .map(|(i, _)| i)
                .collect();
            let ye_ids: Vec<usize> = raw_lower
                .iter()
                .enumerate()
                .filter(|(_, c)| **c == 'е')
                .map(|(i, _)| i)
                .collect();
            let mut stress_positions: Vec<usize> = stressed_vowel_ids
                .iter()
                .filter(|&&v| v >= 0 && (v as usize) < vowel_ids.len())
                .map(|&v| vowel_ids[v as usize])
                .collect();
            let yo_positions: Vec<usize> = yo_vowel_ids
                .iter()
                .filter(|&&v| v > 0 && ((v - 1) as usize) < ye_ids.len())
                .map(|&v| ye_ids[(v - 1) as usize])
                .collect();
            if vowel_ids.is_empty() {
                out.push_str(raw);
                continue;
            }
            for yo_pos in &yo_positions {
                if stress_positions.contains(yo_pos)
                    && set_yo
                    && raw_lower.get(*yo_pos) == Some(&'е')
                    && let Some(c) = raw_word.get(*yo_pos).copied()
                {
                    raw_word[*yo_pos] = if c.is_lowercase() { 'ё' } else { 'Ё' };
                }
            }
            if vowel_ids.len() == 1 {
                stress_positions = vec![vowel_ids[0]];
                set_stress = true;
            }
            if !have_stress && set_stress {
                for (k, pos) in stress_positions.iter().enumerate() {
                    let at = (pos + k).min(raw_word.len());
                    raw_word.insert(at, STRESS);
                }
            }
            out.extend(raw_word);
        }
        Ok(out)
    }

    /// (stress vowel index, its probability, ё index, its probability) of each word.
    fn predict(&mut self, words: &[&str]) -> Result<Vec<(usize, f32, usize, f32)>, String> {
        if words.is_empty() {
            return Ok(Vec::new());
        }
        let mut ids = Vec::new();
        let mut offsets = Vec::with_capacity(words.len());
        for w in words {
            offsets.push(ids.len() as i64);
            let before = ids.len();
            for g in word_ngrams(w) {
                if let Some(id) = self.ngrams.get(&g) {
                    ids.push(*id);
                }
            }
            if ids.len() == before {
                ids.push(self.unk);
            }
        }
        let (n_ids, n_words) = (ids.len(), offsets.len());
        let outputs = self
            .accentor
            .run(ort::inputs![
                "ngram_ids" => onnx::i64_tensor(&[n_ids], ids)?,
                "offsets" => onnx::i64_tensor(&[n_words], offsets)?,
            ])
            .map_err(|e| format!("accentor: {e}"))?;
        let (s_shape, s) = onnx::output_f32(&outputs, "stress_logits")?;
        let (y_shape, y) = onnx::output_f32(&outputs, "yo_logits")?;
        let (sc, yc) = (
            s_shape.get(1).copied().unwrap_or(1),
            y_shape.get(1).copied().unwrap_or(1),
        );
        Ok((0..n_words)
            .map(|i| {
                let (sp, sprob) = argmax_softmax(&s[i * sc..(i + 1) * sc]);
                let (yp, yprob) = argmax_softmax(&y[i * yc..(i + 1) * yc]);
                (sp, sprob, yp, yprob)
            })
            .collect())
    }
}

fn argmax_softmax(row: &[f32]) -> (usize, f32) {
    let max = row.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let sum: f32 = row.iter().map(|x| (x - max).exp()).sum();
    let (idx, best) = row
        .iter()
        .enumerate()
        .fold((0, f32::NEG_INFINITY), |acc, (i, x)| {
            if *x > acc.1 { (i, *x) } else { acc }
        });
    (idx, (best - max).exp() / sum)
}

/// Character n-grams of `<word>` from 1 to len+3, as the accentor's embedding computes them.
fn word_ngrams(word: &str) -> Vec<String> {
    let w: Vec<char> = format!("<{word}>").chars().collect();
    let len = word.chars().count();
    let mut grams = Vec::new();
    for n in 1..=len + 3 {
        if n > w.len() {
            break;
        }
        for i in 0..=w.len() - n {
            grams.push(w[i..i + n].iter().collect());
        }
    }
    if len < 1 {
        grams.push(word.to_string());
    }
    grams
}

/// Python's `re.split(r'([\s.,!?;:<>=()/\\]+)', s)`, then words split at hyphens:
/// (tokens as written, their Cyrillic letters lower-cased, whether to accentuate).
fn tokenize(sentence: &str) -> (Vec<String>, Vec<String>, Vec<bool>) {
    let is_sep = |c: char| c.is_whitespace() || ".,!?;:<>=()/\\".contains(c);
    let mut pieces: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut in_sep = false;
    for c in sentence.chars() {
        let sep = is_sep(c);
        if sep != in_sep {
            pieces.push(std::mem::take(&mut current));
            in_sep = sep;
        }
        current.push(c);
    }
    pieces.push(current);
    // re.split puts a (possibly empty) word first and alternates word / separator.
    let mut tokens = Vec::new();
    let mut cleans = Vec::new();
    let mut mask = Vec::new();
    for piece in pieces {
        let parts: Vec<&str> = piece.split('-').collect();
        let (cur, cur_mask): (Vec<String>, Vec<bool>) = if parts.len() == 1 {
            (vec![piece.clone()], vec![true])
        } else {
            let last = parts.len() - 1;
            let mut t: Vec<String> = parts[..last].iter().map(|p| format!("{p}-")).collect();
            t.push(parts[last].to_string());
            let mut m = vec![true; last];
            // backward compatibility of silero for что-то, кому-то
            m.push(parts[last] != "то");
            (t, m)
        };
        for (t, m) in cur.into_iter().zip(cur_mask) {
            let clean: String = t
                .to_lowercase()
                .chars()
                .filter(|c| is_cyrillic(*c))
                .collect();
            mask.push(m && !clean.is_empty());
            cleans.push(clean);
            tokens.push(t);
        }
    }
    (tokens, cleans, mask)
}

fn accentuate_exception(
    raw_word: &[char],
    have_stress: bool,
    exc_stress: usize,
    exc_yo: i64,
) -> String {
    let yo = |w: &mut Vec<char>, at: usize| {
        if let Some(c) = w.get(at).copied() {
            w[at] = if c.is_lowercase() { 'ё' } else { 'Ё' };
        }
    };
    if have_stress {
        let marks: Vec<usize> = raw_word
            .iter()
            .enumerate()
            .filter(|(_, c)| **c == STRESS)
            .map(|(i, _)| i)
            .collect();
        let mut word: Vec<char> = raw_word.iter().copied().filter(|c| *c != STRESS).collect();
        if exc_yo != -1 && marks.contains(&((exc_yo + 1) as usize)) {
            yo(&mut word, exc_yo as usize);
        }
        for m in marks {
            let at = m.min(word.len());
            word.insert(at, STRESS);
        }
        word.into_iter().collect()
    } else {
        let mut word = raw_word.to_vec();
        if exc_yo >= 0 {
            yo(&mut word, exc_yo as usize);
        }
        let at = exc_stress.min(word.len());
        word.insert(at, STRESS);
        word.into_iter().collect()
    }
}

/// `_clean_text` of the homograph solver: the context around a homograph as the model saw it.
fn clean_text(text: &[char], is_start: bool) -> String {
    if text.is_empty() {
        return String::new();
    }
    let kept: String = text
        .iter()
        .filter(|c| {
            c.is_ascii_alphanumeric()
                || is_cyrillic(**c)
                || c.is_whitespace()
                || ".!?,-".contains(**c)
        })
        .collect();
    let collapse_spaces = |s: &str| {
        let mut out = String::with_capacity(s.len());
        let mut in_space = false;
        for c in s.chars() {
            if c.is_whitespace() {
                if !in_space {
                    out.push(' ');
                }
                in_space = true;
            } else {
                out.push(c);
                in_space = false;
            }
        }
        out
    };
    let dedup_punct = |s: &str| {
        // ([.!?])\1+ -> \1 ; ,{2,} -> ,
        let mut out = String::with_capacity(s.len());
        let mut last: Option<char> = None;
        for c in s.chars() {
            if last == Some(c) && ".!?,".contains(c) {
                continue;
            }
            out.push(c);
            last = Some(c);
        }
        out
    };
    let mut s = collapse_spaces(&kept);
    // -{2,} -> ' - '
    {
        let chars: Vec<char> = s.chars().collect();
        let mut out = String::with_capacity(s.len());
        let mut i = 0;
        while i < chars.len() {
            if chars[i] == '-' && chars.get(i + 1) == Some(&'-') {
                while i < chars.len() && chars[i] == '-' {
                    i += 1;
                }
                out.push_str(" - ");
            } else {
                out.push(chars[i]);
                i += 1;
            }
        }
        s = out;
    }
    s = dedup_punct(&s);
    // \s+([.,!?]) -> \1
    {
        let chars: Vec<char> = s.chars().collect();
        let mut out: Vec<char> = Vec::with_capacity(chars.len());
        let mut i = 0;
        while i < chars.len() {
            if chars[i].is_whitespace() {
                let mut j = i;
                while j < chars.len() && chars[j].is_whitespace() {
                    j += 1;
                }
                if j < chars.len() && ".,!?".contains(chars[j]) {
                    i = j;
                    continue;
                }
                out.extend(&chars[i..j]);
                i = j;
            } else {
                out.push(chars[i]);
                i += 1;
            }
        }
        s = out.into_iter().collect();
    }
    s = dedup_punct(&s);
    // ([.,!?])(?=\S) -> '\1 '
    {
        let chars: Vec<char> = s.chars().collect();
        let mut out = String::with_capacity(s.len() + 8);
        for (i, c) in chars.iter().enumerate() {
            out.push(*c);
            if ".,!?".contains(*c) && chars.get(i + 1).is_some_and(|n| !n.is_whitespace()) {
                out.push(' ');
            }
        }
        s = out;
    }
    let s = collapse_spaces(&s).trim().to_string();
    if is_start {
        let s = s.trim_start_matches(|c: char| " .,!?-".contains(c));
        let mut chars = s.chars();
        match chars.next() {
            Some(first) => {
                let mut out: String = first.to_uppercase().collect();
                out.push_str(&chars.as_str().to_lowercase());
                out
            }
            None => String::new(),
        }
    } else {
        let mut chars = s.chars();
        let Some(first) = chars.next() else {
            return String::new();
        };
        let mut out = first.to_string();
        out.push_str(&chars.as_str().to_lowercase());
        if !out.ends_with(['.', '!', '?']) {
            out.push('.');
        }
        out
    }
}

/// The phrase rules of one homograph: the variant of the leftmost phrase found in `text` (with
/// no Cyrillic letter or hyphen right before or after it), trying variants and phrases in order
/// at each position, as Python's regex alternation does.
fn match_phrases(rules: &[(String, Vec<Vec<char>>)], text: &str) -> Option<String> {
    let t = lower(&text.chars().collect::<Vec<_>>());
    let boundary = |c: Option<&char>| c.is_none_or(|c| !(is_cyrillic(*c) || *c == '-'));
    for pos in 0..t.len() {
        if !boundary(if pos == 0 { None } else { t.get(pos - 1) }) {
            continue;
        }
        for (variant, phrases) in rules {
            for p in phrases {
                if t.len() >= pos + p.len()
                    && t[pos..pos + p.len()] == p[..]
                    && boundary(t.get(pos + p.len()))
                {
                    return Some(variant.clone());
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_text_matches_python() {
        let c = |s: &str, start| clean_text(&s.chars().collect::<Vec<_>>(), start);
        assert_eq!(c("  хозяин  запер,,  его ", true), "Хозяин запер, его");
        assert_eq!(c("на ключ!!! и ушёл", false), "на ключ! и ушёл.");
        assert_eq!(c("«Тише», — сказал он...", true), "Тише, сказал он.");
        assert_eq!(c("a.,b", false), "a. , b.");
        assert_eq!(c("слово--слово", false), "слово - слово.");
    }

    #[test]
    fn tokenize_like_re_split() {
        let (t, c, m) = tokenize("Кто-то пришёл, а что-то нет.");
        assert_eq!(t.concat(), "Кто-то пришёл, а что-то нет.");
        let i = t.iter().position(|x| x == "то").unwrap();
        assert!(!m[i]);
        assert_eq!(c[0], "кто");
        assert!(t.iter().any(|x| x == ", "));
    }

    #[test]
    fn ngrams_of_a_word() {
        let g = word_ngrams("ёж");
        assert!(
            g.contains(&"<".to_string())
                && g.contains(&"<ёж>".to_string())
                && g.contains(&"ёж".to_string())
        );
        assert_eq!(g.len(), 4 + 3 + 2 + 1);
    }

    #[test]
    fn phrase_rules() {
        let rules = vec![
            (
                "з+амок".to_string(),
                vec![lower(
                    &"старинный [HOMO] замок [/HOMO]".chars().collect::<Vec<_>>(),
                )],
            ),
            (
                "зам+ок".to_string(),
                vec![lower(
                    &"на [HOMO] замок [/HOMO]".chars().collect::<Vec<_>>(),
                )],
            ),
        ];
        assert_eq!(
            match_phrases(&rules, "Закрыл на [HOMO] замок [/HOMO] дверь."),
            Some("зам+ок".into())
        );
        assert_eq!(
            match_phrases(&rules, "Старинный [HOMO] замок [/HOMO] стоял."),
            Some("з+амок".into())
        );
        assert_eq!(match_phrases(&rules, "Ина [HOMO] замок [/HOMO]."), None);
    }

    #[test]
    fn exceptions_follow_python() {
        let w: Vec<char> = "его".chars().collect();
        assert_eq!(accentuate_exception(&w, false, 2, -1), "ег+о");
    }
}
