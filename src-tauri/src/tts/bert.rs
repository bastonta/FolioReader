//! WordPiece tokenizer of the silero-stress homograph solver (a port of its
//! `SimpleBertTokenizer`: basic split on whitespace and punctuation, no lower-casing, greedy
//! longest-match word pieces).

use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::path::Path;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BertConfig {
    pub never_split: Vec<String>,
    pub cls: i64,
    pub sep: i64,
    pub pad: i64,
    pub unk: i64,
    pub homo_start: i64,
    pub homo_end: i64,
    pub window_size: usize,
    pub max_input_chars_per_word: usize,
    pub tokenize_chinese_chars: bool,
}

pub struct BertTokenizer {
    pub config: BertConfig,
    vocab: HashMap<String, i64>,
    never_split: HashSet<String>,
}

impl BertTokenizer {
    pub fn load(dir: &Path) -> Result<Self, String> {
        let config: BertConfig = serde_json::from_str(
            &std::fs::read_to_string(dir.join("bert.json"))
                .map_err(|e| format!("bert.json: {e}"))?,
        )
        .map_err(|e| format!("bert.json: {e}"))?;
        let text = std::fs::read_to_string(dir.join("bert_vocab.txt"))
            .map_err(|e| format!("bert_vocab.txt: {e}"))?;
        let vocab = text
            .lines()
            .enumerate()
            .map(|(i, t)| (t.to_string(), i as i64))
            .collect();
        let never_split = config.never_split.iter().cloned().collect();
        Ok(BertTokenizer {
            config,
            vocab,
            never_split,
        })
    }

    /// `[CLS] tokens [SEP]` as ids.
    pub fn encode(&self, text: &str) -> Vec<i64> {
        let mut ids = vec![self.config.cls];
        for word in self.basic_tokenize(text) {
            for piece in self.wordpiece(&word) {
                ids.push(*self.vocab.get(&piece).unwrap_or(&self.config.unk));
            }
        }
        ids.push(self.config.sep);
        ids
    }

    fn basic_tokenize(&self, text: &str) -> Vec<String> {
        let mut cleaned = String::with_capacity(text.len());
        for c in text.chars() {
            let cp = c as u32;
            if cp == 0 || cp == 0xfffd || is_control(c) {
                continue;
            }
            if is_whitespace(c) {
                cleaned.push(' ');
            } else if self.config.tokenize_chinese_chars && is_chinese(cp) {
                cleaned.push(' ');
                cleaned.push(c);
                cleaned.push(' ');
            } else {
                cleaned.push(c);
            }
        }
        let mut out = Vec::new();
        for token in cleaned.split_whitespace() {
            if self.never_split.contains(token) {
                out.push(token.to_string());
                continue;
            }
            let mut current = String::new();
            for c in token.chars() {
                if is_punctuation(c) {
                    if !current.is_empty() {
                        out.push(std::mem::take(&mut current));
                    }
                    out.push(c.to_string());
                } else {
                    current.push(c);
                }
            }
            if !current.is_empty() {
                out.push(current);
            }
        }
        out
    }

    fn wordpiece(&self, word: &str) -> Vec<String> {
        let chars: Vec<char> = word.chars().collect();
        if chars.len() > self.config.max_input_chars_per_word {
            return vec!["[UNK]".to_string()];
        }
        let mut pieces = Vec::new();
        let mut start = 0;
        while start < chars.len() {
            let mut end = chars.len();
            let mut found = None;
            while start < end {
                let mut sub: String = chars[start..end].iter().collect();
                if start > 0 {
                    sub = format!("##{sub}");
                }
                if self.vocab.contains_key(&sub) {
                    found = Some(sub);
                    break;
                }
                end -= 1;
            }
            match found {
                Some(piece) => {
                    pieces.push(piece);
                    start = end;
                }
                None => return vec!["[UNK]".to_string()],
            }
        }
        pieces
    }
}

/// Unicode category C* (control, format, unassigned, private use), except tab and newlines.
fn is_control(c: char) -> bool {
    if matches!(c, '\t' | '\n' | '\r') {
        return false;
    }
    c.is_control()
        || matches!(c as u32, 0x200B..=0x200F | 0x202A..=0x202E | 0x2060..=0x2064 | 0xFEFF | 0xE000..=0xF8FF)
}

/// Space, tab, newlines and category Zs.
fn is_whitespace(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\n' | '\r')
        || matches!(
            c as u32,
            0xA0 | 0x1680 | 0x2000..=0x200A | 0x202F | 0x205F | 0x3000
        )
}

/// ASCII symbols and Unicode punctuation (category P*), as the BERT tokenizer splits them.
fn is_punctuation(c: char) -> bool {
    let cp = c as u32;
    (33..=47).contains(&cp)
        || (58..=64).contains(&cp)
        || (91..=96).contains(&cp)
        || (123..=126).contains(&cp)
        || matches!(
            c,
            '¡' | '§' | '«' | '¶' | '·' | '»' | '¿' | '‐'..='‧' | '‰'..='⁞' | '、' | '。' | '〈'..='】'
        )
}

fn is_chinese(cp: u32) -> bool {
    matches!(cp, 0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x20000..=0x2A6DF | 0x2A700..=0x2B73F
        | 0x2B740..=0x2B81F | 0x2B820..=0x2CEAF | 0xF900..=0xFAFF | 0x2F800..=0x2FA1F)
}
